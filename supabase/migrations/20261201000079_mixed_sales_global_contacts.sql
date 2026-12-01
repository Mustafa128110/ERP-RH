ALTER TABLE sales_channels ADD COLUMN default_paid_mode text NOT NULL DEFAULT 'yes';
ALTER TABLE sales_channels ADD CONSTRAINT sales_channels_paid_mode_check CHECK(default_paid_mode IN ('yes','no','partial','mixed'));
UPDATE sales_channels SET default_paid_mode='no' WHERE id='balochistan';
ALTER TABLE documents ADD COLUMN sale_paid_mode text;
ALTER TABLE documents ADD CONSTRAINT documents_sale_paid_mode_check CHECK(sale_paid_mode IS NULL OR sale_paid_mode IN ('yes','no','partial','mixed'));

CREATE TABLE document_settlements (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id uuid NOT NULL REFERENCES companies(id),
 document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
 position integer NOT NULL,
 bank_account_id uuid REFERENCES bank_accounts(id),
 cash_account_id uuid REFERENCES cash_accounts(id),
 amount numeric(18,2) NOT NULL,
 CONSTRAINT document_settlements_document_id_position_unique UNIQUE(document_id,position),
 CONSTRAINT document_settlements_company_document_fk FOREIGN KEY(company_id,document_id) REFERENCES documents(company_id,id),
 CONSTRAINT document_settlements_amount_check CHECK(amount>0),
 CONSTRAINT document_settlements_account_check CHECK(num_nonnulls(bank_account_id,cash_account_id)=1)
);
ALTER TABLE document_settlements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON document_settlements FROM PUBLIC,anon,authenticated;
-- Separate the money received on an invoice from receipts allocated later.
INSERT INTO document_settlements(company_id,document_id,position,bank_account_id,cash_account_id,amount)
SELECT d.company_id,d.id,0,d.bank_account_id,CASE WHEN d.bank_account_id IS NULL THEN d.cash_account_id END,
 greatest(0,d.paid_amount-coalesce(a.amount,0))
FROM documents d JOIN document_types dt ON dt.id=d.document_type_id
LEFT JOIN LATERAL(SELECT sum(amount) AS amount FROM payment_allocations WHERE invoice_document_id=d.id) a ON true
WHERE dt.code='SALES_INVOICE' AND d.status='posted' AND (d.bank_account_id IS NOT NULL OR d.cash_account_id IS NOT NULL)
 AND d.paid_amount>coalesce(a.amount,0);
WITH paid AS (
 SELECT d.id,d.grand_total,d.is_paid,greatest(0,d.paid_amount-coalesce(a.amount,0)) AS amount FROM documents d
 JOIN document_types dt ON dt.id=d.document_type_id
 LEFT JOIN LATERAL(SELECT sum(amount) AS amount FROM payment_allocations WHERE invoice_document_id=d.id) a ON true
 WHERE dt.code='SALES_INVOICE' AND d.status='posted' AND d.ledger_closed_at IS NULL
)
UPDATE documents d SET sale_paid_mode=CASE WHEN p.amount>=p.grand_total AND (p.grand_total>0 OR p.is_paid) THEN 'yes' WHEN p.amount>0 THEN 'partial' ELSE 'no' END
FROM paid p WHERE d.id=p.id;

-- Keep the legacy nullable column for queued forms and old application builds,
-- but remove scope as a capability: all existing and future contacts are global.
INSERT INTO consolidation_history(kind,source_id,target_id,original)
SELECT 'contact scope removal',id::text,id::text,to_jsonb(contacts) FROM contacts WHERE company_id IS NOT NULL;
UPDATE contacts SET company_id=NULL WHERE company_id IS NOT NULL;
ALTER TABLE contacts ADD CONSTRAINT contacts_global_check CHECK(company_id IS NULL);
CREATE FUNCTION erp_global_contact() RETURNS trigger LANGUAGE plpgsql SET search_path=public AS $$
BEGIN NEW.company_id=NULL; RETURN NEW; END $$;
REVOKE ALL ON FUNCTION erp_global_contact() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER erp_global_contact BEFORE INSERT OR UPDATE ON contacts FOR EACH ROW EXECUTE FUNCTION erp_global_contact();
INSERT INTO cache_revisions(name) VALUES('document_settlements') ON CONFLICT DO NOTHING;
CREATE TRIGGER erp_cache_revision AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON document_settlements FOR EACH STATEMENT EXECUTE FUNCTION erp_bump_cache_revision();
UPDATE cache_revisions SET version=version+1;
