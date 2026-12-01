-- Retain the exact recipe even when the transferred cost is zero.
ALTER TABLE document_lines ADD COLUMN conversion_cost_share numeric;
ALTER TABLE document_lines ADD CONSTRAINT document_lines_conversion_share_check
 CHECK(conversion_cost_share IS NULL OR (conversion_cost_share>0 AND conversion_cost_share<=100));

-- Merging party identities may reassign closed documents; all financial
-- fields and the closed checkpoint itself remain protected.
CREATE OR REPLACE FUNCTION erp_protect_closed_document() RETURNS trigger LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
 IF OLD.ledger_closed_at IS NOT NULL THEN
  IF TG_OP='DELETE' THEN
   RAISE EXCEPTION USING ERRCODE='P0076',MESSAGE='Closed ledger history is retained';
  END IF;
  IF (to_jsonb(NEW)-ARRAY['contact_id','sale_type','updated_at','reason']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['contact_id','sale_type','updated_at','reason']) THEN
   RAISE EXCEPTION USING ERRCODE='P0076',MESSAGE='Closed ledger history is retained';
  END IF;
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION erp_protect_closed_document() FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION erp_touch_contact_ledger() RETURNS trigger LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
 -- Identity reassignment of retained history must not reopen a closed ledger.
 IF NEW.ledger_closed_at IS NOT NULL THEN RETURN NEW; END IF;
 IF NEW.contact_id IS NOT NULL AND EXISTS(SELECT 1 FROM document_types dt WHERE dt.id=NEW.document_type_id AND dt.code::text IN ('SALES_INVOICE','PURCHASE_INVOICE','SALES_RETURN','PURCHASE_RETURN','PAYMENT_RECEIVED','PAYMENT_MADE','OPENING_BALANCE','JOURNAL_ENTRY','MARKET_PURCHASE')) THEN
  INSERT INTO contact_ledgers(company_id,contact_id,channel_id) VALUES(NEW.company_id,NEW.contact_id,coalesce(NEW.sale_type,'counter'))
  ON CONFLICT(company_id,contact_id,channel_id) DO UPDATE SET is_active=true;
 END IF;
 RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION erp_touch_contact_ledger() FROM PUBLIC,anon,authenticated;
