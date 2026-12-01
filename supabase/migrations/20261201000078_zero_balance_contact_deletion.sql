-- A settled personal account may be removed after its exact entries and
-- original contact have been archived and its documents reassigned to Counter.
-- All other changes to closed ledger history remain prohibited.
CREATE OR REPLACE FUNCTION erp_protect_closed_entry() RETURNS trigger LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
 IF TG_OP='DELETE' AND EXISTS(
  SELECT 1 FROM documents d JOIN contacts c ON c.id=d.contact_id
  JOIN consolidation_history h ON h.kind='contact deletion ledger' AND h.source_id=OLD.id::text AND h.target_id=d.contact_id::text
  JOIN consolidation_history identity ON identity.kind='contact deletion' AND identity.source_id=h.original->>'contactId' AND identity.target_id=d.contact_id::text
  WHERE d.id=OLD.document_id AND lower(btrim(c.display_name))='counter'
   AND h.original->'entry'=to_jsonb(OLD) AND h.original->>'contactId'<>d.contact_id::text
 ) THEN RETURN OLD; END IF;
 IF EXISTS(SELECT 1 FROM documents d WHERE d.id=OLD.document_id AND d.ledger_closed_at IS NOT NULL)
 OR (TG_OP<>'DELETE' AND EXISTS(SELECT 1 FROM documents d WHERE d.id=NEW.document_id AND d.ledger_closed_at IS NOT NULL)) THEN
  RAISE EXCEPTION USING ERRCODE='P0076',MESSAGE='Closed ledger history is retained';
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION erp_protect_closed_entry() FROM PUBLIC,anon,authenticated;
