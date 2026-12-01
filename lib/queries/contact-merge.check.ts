import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {randomUUID} from "node:crypto";
import {eq,inArray,sql} from "drizzle-orm";
import {db} from "@/lib/db";
import {contacts,documents,documentTypes,ledgerEntries,contactOpeningBalances,contactLedgers,whatsappMessages,chequeRegister} from "@/lib/db/schema";
import {mergeContactReferences} from "./contact-merge";
import {recordReferences} from "./record-references";
import {commandRevisionsMatch} from "@/lib/command-revisions";
import {contactMergeRevisions} from "@/lib/contact-merge";

async function main(){
 const rollback=new Error("rollback contact merge fixtures");
 try{await db.transaction(async tx=>{
  const [column]=await tx.execute<{exists:boolean}>(sql`SELECT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='document_lines' AND column_name='conversion_cost_share')`);
  if(!column.exists)await tx.execute(sql.raw(readFileSync("drizzle/0077_contact_merge_conversion_edits.sql","utf8")));
  const [company]=await tx.execute<{id:string}>(sql`SELECT id FROM companies LIMIT 1`);
  const token=randomUUID(),survivor=randomUUID(),loser=randomUUID(),extra=randomUUID();
  await tx.insert(contacts).values([{id:survivor,companyId:company.id,displayName:`QA survivor ${token}`},{id:loser,companyId:company.id,displayName:`QA loser ${token}`},{id:extra,companyId:company.id,displayName:`QA extra ${token}`}]);
  const ids=[survivor,loser,extra];
  const original=await tx.select({id:contacts.id,_revision:sql<string>`${contacts}.xmin::text`}).from(contacts).where(inArray(contacts.id,ids));
  const snapshot=contactMergeRevisions(ids,original)!;
  // A savepoint gives the changed row its own xmin while keeping all fixtures
  // inside the outer rollback. A losing contact's change must also be checked.
  await tx.transaction(nested=>nested.update(contacts).set({phone:"03001112222"}).where(eq(contacts.id,loser)));
  assert.equal(await commandRevisionsMatch(tx,"contacts",[[`contacts:${survivor}`,snapshot[`contacts:${survivor}`]]]),true,"the old survivor-only snapshot missed changes to a losing contact");
  assert.equal(await commandRevisionsMatch(tx,"contacts",Object.entries(snapshot)),false,"a complete stale snapshot rejects concurrent changes");
  const latest=await tx.select({id:contacts.id,_revision:sql<string>`${contacts}.xmin::text`}).from(contacts).where(inArray(contacts.id,ids));
  assert.equal(await commandRevisionsMatch(tx,"contacts",Object.entries(contactMergeRevisions(ids,latest)!)),true,"reviewing fresh versions of all selected contacts permits the merge");
  const [type]=await tx.insert(documentTypes).values({companyId:company.id,code:"OPENING_BALANCE",name:"Opening Balance",series:"OB",affectsAccounting:true}).onConflictDoUpdate({target:[documentTypes.companyId,documentTypes.code],set:{code:sql`excluded.code`}}).returning();
  const doc1=randomUUID(),doc2=randomUUID(),doc3=randomUUID();
  await tx.insert(documents).values([{id:doc1,companyId:company.id,documentTypeId:type.id,number:`QA1-${token}`,documentDate:"2026-01-01",contactId:survivor,status:"posted"},{id:doc2,companyId:company.id,documentTypeId:type.id,number:`QA2-${token}`,documentDate:"2026-01-01",contactId:loser,status:"posted"},{id:doc3,companyId:company.id,documentTypeId:type.id,number:`QA3-${token}`,documentDate:"2026-01-01",contactId:extra,status:"posted"}]);
  await tx.insert(ledgerEntries).values([{companyId:company.id,documentId:doc1,debit:"100",credit:"0"},{companyId:company.id,documentId:doc2,debit:"0",credit:"40"},{companyId:company.id,documentId:doc3,debit:"20",credit:"0"}]);
  await tx.insert(contactOpeningBalances).values([{companyId:company.id,contactId:survivor,channelId:"counter",documentId:doc1},{companyId:company.id,contactId:loser,channelId:"counter",documentId:doc2},{companyId:company.id,contactId:extra,channelId:"counter",documentId:doc3}]);
  await tx.update(documents).set({ledgerClosedAt:new Date()}).where(eq(documents.id,doc2));
  await tx.insert(whatsappMessages).values({companyId:company.id,contactId:loser,recipientName:"Historical recipient",phone:"03000000000",template:"qa",body:"Historical message",status:"handoff"});
  await tx.insert(chequeRegister).values({companyId:company.id,contactId:extra,chequeNumber:token,chequeDate:"2026-01-01",amount:"10",chequeType:"BEARER"});
  const before=await tx.select({id:ledgerEntries.id,documentId:ledgerEntries.documentId,debit:ledgerEntries.debit,credit:ledgerEntries.credit}).from(ledgerEntries).where(inArray(ledgerEntries.documentId,[doc1,doc2,doc3])).orderBy(ledgerEntries.id);
  await assert.rejects(()=>tx.transaction(nested=>mergeContactReferences(nested,survivor,[loser,extra],"Wrong scope",null)),/same scope/);
  await mergeContactReferences(tx,survivor,[loser,extra],"QA merged",company.id);
  assert.deepEqual(await recordReferences(tx,"contacts",[loser,extra]),[],"every foreign-key reference, including SET NULL links, must move");
  assert.deepEqual(await tx.select({id:ledgerEntries.id,documentId:ledgerEntries.documentId,debit:ledgerEntries.debit,credit:ledgerEntries.credit}).from(ledgerEntries).where(inArray(ledgerEntries.documentId,[doc1,doc2,doc3])).orderBy(ledgerEntries.id),before,"financial entries are retained verbatim");
  const moved=await tx.select().from(documents).where(inArray(documents.id,[doc1,doc2,doc3]));
  assert.ok(moved.every(doc=>doc.contactId===survivor));assert.ok(moved.find(doc=>doc.id===doc2)!.ledgerClosedAt);
  assert.equal((await tx.select().from(contactOpeningBalances).where(eq(contactOpeningBalances.contactId,survivor))).length,1,"conflicting opening pointers are deduplicated");
  assert.equal((await tx.select().from(contactLedgers).where(eq(contactLedgers.contactId,survivor))).length,1);
  assert.equal((await tx.select().from(whatsappMessages).where(eq(whatsappMessages.contactId,survivor)))[0].recipientName,"Historical recipient");
  assert.equal((await tx.select().from(contacts).where(inArray(contacts.id,[loser,extra]))).length,0);
  await assert.rejects(()=>tx.transaction(nested=>nested.update(documents).set({grandTotal:"999"}).where(eq(documents.id,doc2))),"closed financial fields must remain protected after reassignment");
  throw rollback;
 });}catch(error){if(error!==rollback)throw error;}
 console.log("contact merge references, conflicting pointers, closed history and financial conservation checks passed (rolled back)");
}
main().finally(()=>db.$client.end()).catch(error=>{console.error(error);process.exitCode=1;});
