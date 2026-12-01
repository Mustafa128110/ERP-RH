import "server-only";
import {and,eq,inArray,sql,type SQL} from "drizzle-orm";
import {db} from "@/lib/db";
import {contacts,documents,ledgerEntries,chequeRegister,whatsappMessages,contactLedgers,contactOpeningBalances} from "@/lib/db/schema";
import {isCounterContact} from "@/lib/contact-scope";
import {money} from "@/lib/format";
import {OperationError} from "@/lib/operation-errors";
type Tx=Parameters<Parameters<typeof db.transaction>[0]>[0];
type Reader=Pick<Tx,"select"|"execute">;
const members=(ids:string[])=>sql.join(ids.map(id=>sql`${id}::uuid`),sql`, `);

export async function previewContactDeletion(runner:Reader,ids:string[],scope:SQL|undefined,lock=false){
 if(!ids.length)return {error:"Select a contact to delete."};
 const query=runner.select({id:contacts.id,displayName:contacts.displayName,companyId:contacts.companyId,_revision:sql<string>`${contacts}.xmin::text`}).from(contacts).where(and(inArray(contacts.id,ids),scope??sql`false`)).orderBy(contacts.id);
 const selected=await (lock?query.for("update"):query);
 if(selected.length!==ids.length)return {error:"Some contacts no longer exist or are outside your access."};
 if(selected.some(contact=>isCounterContact(contact.displayName)))return {error:"Counter is the replacement contact and cannot be deleted."};
 // Lock documents before reading their entries: inserting another ledger row
 // must acquire a foreign-key lock on one of these same documents.
 if(lock){
  await runner.select({id:documents.id}).from(documents).where(inArray(documents.contactId,ids)).orderBy(documents.id).for("update");
  await runner.execute(sql`SELECT le.id FROM ledger_entries le JOIN documents d ON d.id=le.document_id WHERE d.contact_id IN (${members(ids)}) ORDER BY le.id FOR UPDATE OF le`);
 }
 const balances=await runner.execute<{name:string;channel:string;balance:string}>(sql`
  SELECT c.display_name AS name,coalesce(sc.name,d.sale_type) AS channel,sum(coalesce(le.debit,0)-coalesce(le.credit,0))::text AS balance
  FROM documents d JOIN contacts c ON c.id=d.contact_id JOIN ledger_entries le ON le.document_id=d.id
  LEFT JOIN sales_channels sc ON sc.id=d.sale_type
  WHERE d.contact_id IN (${members(ids)})
  GROUP BY d.contact_id,c.display_name,d.company_id,d.sale_type,sc.name
  HAVING sum(coalesce(le.debit,0)-coalesce(le.credit,0))<>0
  ORDER BY c.display_name,sc.name`);
 if(balances.length)return {error:`Every ledger must be 0 before deleting a contact. ${balances.slice(0,5).map(row=>`${row.name} (${row.channel}): ${money(row.balance)}`).join("; ")}${balances.length>5?"; and more non-zero ledgers":""}.`};
 return {contacts:selected};
}

export async function deleteSettledContacts(tx:Tx,ids:string[],scope:SQL|undefined,confirmed:boolean){
 const preview=await previewContactDeletion(tx,ids,scope,true);
 if(preview.error||!preview.contacts)return {error:preview.error??"Could not check these contacts."};
 if(confirmed!==true)return {needsConfirmation:true,error:`All selected contact ledgers are 0. Confirm deletion of ${preview.contacts.map(row=>row.displayName).join(", ")}: references will move to Counter and their personal ledgers will be removed.`};
 // Serialise Counter discovery/creation, including two simultaneous first
 // deletions, without requiring one query per selected contact.
 await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('erp:contact-deletion-counter'))`);
 let [counter]=await tx.select({id:contacts.id,companyId:contacts.companyId}).from(contacts).where(sql`lower(btrim(${contacts.displayName}))='counter' AND (${contacts.companyId} IS NULL OR ${contacts.companyId}=(SELECT id FROM companies LIMIT 1))`).orderBy(sql`${contacts.companyId} IS NULL DESC`,contacts.id).limit(1).for("update");
 if(!counter)[counter]=await tx.insert(contacts).values({displayName:"Counter",companyId:null,isActive:true}).returning({id:contacts.id,companyId:contacts.companyId});
 const previousCounterLedgers=await tx.select({companyId:contactLedgers.companyId,channelId:contactLedgers.channelId}).from(contactLedgers).where(eq(contactLedgers.contactId,counter.id));
 const oldIds=members(ids);
 // Preserve the original identity, exact journal rows and opening pointers in
 // the private archive before detaching the personal account from documents.
 await tx.execute(sql`INSERT INTO consolidation_history(kind,source_id,target_id,original)
  SELECT 'contact deletion',c.id::text,${counter.id},to_jsonb(c) FROM contacts c WHERE c.id IN (${oldIds})
  UNION ALL SELECT 'contact deletion ledger',le.id::text,${counter.id},jsonb_build_object('entry',to_jsonb(le),'contactId',d.contact_id)
   FROM ledger_entries le JOIN documents d ON d.id=le.document_id WHERE d.contact_id IN (${oldIds})
  UNION ALL SELECT 'contact deletion opening index',b.document_id::text,${counter.id},to_jsonb(b) FROM contact_opening_balances b WHERE b.contact_id IN (${oldIds})
  UNION ALL SELECT 'contact deletion ledger index',concat_ws(':',cl.company_id,cl.contact_id,cl.channel_id),${counter.id},to_jsonb(cl) FROM contact_ledgers cl WHERE cl.contact_id IN (${oldIds})`);
 const documentIds=(await tx.select({id:documents.id}).from(documents).where(inArray(documents.contactId,ids))).map(row=>row.id);
 await tx.update(documents).set({contactId:counter.id}).where(inArray(documents.contactId,ids));
 await tx.update(chequeRegister).set({contactId:counter.id}).where(inArray(chequeRegister.contactId,ids));
 await tx.update(whatsappMessages).set({contactId:counter.id}).where(inArray(whatsappMessages.contactId,ids));
 if(documentIds.length)await tx.delete(ledgerEntries).where(inArray(ledgerEntries.documentId,documentIds));
 await tx.delete(contactOpeningBalances).where(inArray(contactOpeningBalances.contactId,ids));
 await tx.delete(contactLedgers).where(inArray(contactLedgers.contactId,ids));
 // Document reassignment can create a Counter index via its trigger. Remove
 // only empty indexes, keeping any unrelated existing Counter account intact.
 await tx.delete(contactLedgers).where(and(eq(contactLedgers.contactId,counter.id),previousCounterLedgers.length?sql`(${contactLedgers.companyId},${contactLedgers.channelId}) NOT IN (${sql.join(previousCounterLedgers.map(row=>sql`(${row.companyId}::uuid,${row.channelId}::text)`),sql`, `)})`:undefined,sql`NOT EXISTS(SELECT 1 FROM documents d JOIN ledger_entries le ON le.document_id=d.id WHERE d.contact_id=${contactLedgers.contactId} AND d.company_id=${contactLedgers.companyId} AND d.sale_type=${contactLedgers.channelId})`));
 const remaining=await tx.execute(sql`SELECT 1 FROM documents WHERE contact_id IN (${oldIds}) LIMIT 1`);
 if(remaining.length)throw new OperationError("The contact acquired another reference during deletion. Nothing was changed; retry after reviewing it.");
 await tx.delete(contacts).where(inArray(contacts.id,ids));
 return {success:true,names:preview.contacts.map(row=>row.displayName),counterId:counter.id};
}
