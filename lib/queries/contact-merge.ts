import "server-only";
import {eq,inArray,sql} from "drizzle-orm";
import {db} from "@/lib/db";
import {contacts,documents,chequeRegister,whatsappMessages,contactLedgers} from "@/lib/db/schema";
import {OperationError} from "@/lib/operation-errors";
type Tx=Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function mergeContactReferences(tx:Tx,survivorId:string,loserIds:string[],displayName:string,expectedCompanyId:string|null){
 const ids=[survivorId,...loserIds];
 const locked=await tx.select({id:contacts.id,companyId:contacts.companyId}).from(contacts).where(inArray(contacts.id,ids)).orderBy(contacts.id).for("update");
 if(locked.length!==ids.length||locked.some(row=>row.companyId!==expectedCompanyId))throw new OperationError("These contacts changed. Refresh and select contacts in the same scope.");
 const members=sql.join(ids.map(id=>sql`${id}::uuid`),sql`, `);
 // Deduplicate only editable pointers, preserving every opening document and
 // ledger entry so all positive and negative balances still contribute.
 const candidates=sql`SELECT b.*,row_number() OVER(PARTITION BY company_id,channel_id ORDER BY (contact_id=${survivorId}::uuid) DESC,document_id) AS rank FROM contact_opening_balances b WHERE contact_id IN (${members})`;
 await tx.execute(sql`WITH candidates AS (${candidates}) INSERT INTO consolidation_history(kind,source_id,target_id,original)
  SELECT 'contact opening index merge',document_id::text,${survivorId},to_jsonb(candidates)-'rank' FROM candidates WHERE rank>1`);
 await tx.execute(sql`WITH candidates AS (${candidates}) DELETE FROM contact_opening_balances b USING candidates c WHERE c.rank>1 AND b.document_id=c.document_id`);
 await tx.execute(sql`UPDATE contact_opening_balances SET contact_id=${survivorId}::uuid WHERE contact_id IN (${sql.join(loserIds.map(id=>sql`${id}::uuid`),sql`, `)})`);
 await tx.execute(sql`INSERT INTO contact_ledgers(company_id,contact_id,channel_id,is_active,closed_at,created_at)
  SELECT company_id,${survivorId}::uuid,channel_id,bool_or(is_active),CASE WHEN bool_or(is_active) THEN NULL ELSE max(closed_at) END,min(created_at)
  FROM contact_ledgers WHERE contact_id IN (${members}) GROUP BY company_id,channel_id
  ON CONFLICT(company_id,contact_id,channel_id) DO UPDATE SET is_active=excluded.is_active,closed_at=excluded.closed_at,created_at=excluded.created_at`);
 await tx.update(documents).set({contactId:survivorId}).where(inArray(documents.contactId,loserIds));
 await tx.update(chequeRegister).set({contactId:survivorId}).where(inArray(chequeRegister.contactId,loserIds));
 await tx.update(whatsappMessages).set({contactId:survivorId}).where(inArray(whatsappMessages.contactId,loserIds));
 await tx.delete(contactLedgers).where(inArray(contactLedgers.contactId,loserIds));
 await tx.delete(contacts).where(inArray(contacts.id,loserIds));
 await tx.update(contacts).set({displayName}).where(eq(contacts.id,survivorId));
}
