import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import {eq,inArray,sql} from "drizzle-orm";
import {db} from "@/lib/db";
import {contacts,documents,documentTypes,ledgerEntries,contactOpeningBalances,contactLedgers,paymentAllocations,chequeRegister,whatsappMessages,salesChannels,units,items,documentLines,inventoryTransactions} from "@/lib/db/schema";
import {previewContactDeletion,deleteSettledContacts} from "./contact-deletion";
import {recordReferences} from "./record-references";

async function main(){
 const rollback=new Error("rollback contact deletion fixtures");
 try{await db.transaction(async tx=>{
  await tx.execute(sql.raw(readFileSync("drizzle/0078_zero_balance_contact_deletion.sql","utf8")));
  const [company]=await tx.execute<{id:string}>(sql`SELECT id FROM companies LIMIT 1`),[cash]=await tx.execute<{id:string}>(sql`SELECT id FROM cash_accounts LIMIT 1`);
  const token=randomUUID(),settled=randomUUID(),closed=randomUUID(),unused=randomUUID(),debtor=randomUUID(),creditor=randomUUID(),cross=randomUUID(),late=randomUUID();
  const ids=[settled,closed,unused,debtor,creditor,cross,late];
  await tx.insert(contacts).values(ids.map((id,index)=>({id,companyId:index===2?null:company.id,displayName:`QA delete ${index} ${token}`})));
  const scope=inArray(contacts.id,ids);
  let [counter]=await tx.select().from(contacts).where(sql`lower(btrim(${contacts.displayName}))='counter'`).orderBy(sql`${contacts.companyId} IS NULL DESC`,contacts.id).limit(1);
  if(!counter)[counter]=await tx.insert(contacts).values({displayName:"Counter",companyId:null}).returning();
  const secondChannel=`qa-delete-${token}`;
  await tx.insert(salesChannels).values({id:secondChannel,name:`QA deletion ${token}`});
  const types=await tx.select().from(documentTypes),type=(code:string)=>{const row=types.find(row=>row.companyId===company.id&&row.code===code);assert.ok(row,`Missing ${code} type`);return row.id;};
  const d={sale:randomUUID(),payment:randomUUID(),opening:randomUUID(),offset:randomUUID(),closedDebit:randomUUID(),closedCredit:randomUUID(),debt:randomUUID(),credit:randomUUID(),crossDebit:randomUUID(),crossCredit:randomUUID(),late:randomUUID(),counter:randomUUID()};
  const doc=(id:string,contactId:string,code:string,amount:string,channel="counter")=>({id,contactId,companyId:company.id,documentTypeId:type(code),number:`QA-${id}`,documentDate:"2026-12-01",status:"posted" as const,grandTotal:amount,saleType:channel});
  await tx.insert(documents).values([
   doc(d.sale,settled,"SALES_INVOICE","100"),{...doc(d.payment,settled,"PAYMENT_RECEIVED","100"),cashAccountId:cash.id},doc(d.opening,settled,"OPENING_BALANCE","25"),doc(d.offset,settled,"OPENING_BALANCE","25"),
   doc(d.closedDebit,closed,"OPENING_BALANCE","20",secondChannel),doc(d.closedCredit,closed,"OPENING_BALANCE","20",secondChannel),
   doc(d.debt,debtor,"OPENING_BALANCE","0.01"),doc(d.credit,creditor,"OPENING_BALANCE","0.01"),doc(d.crossDebit,cross,"OPENING_BALANCE","50"),doc(d.crossCredit,cross,"OPENING_BALANCE","50",secondChannel),doc(d.late,late,"OPENING_BALANCE","0.01"),doc(d.counter,counter.id,"OPENING_BALANCE","7"),
  ]);
  const entries=[{documentId:d.sale,debit:"100",credit:"0"},{documentId:d.payment,debit:"0",credit:"100"},{documentId:d.opening,debit:"25",credit:"0"},{documentId:d.offset,debit:"0",credit:"25"},{documentId:d.closedDebit,debit:"20",credit:"0"},{documentId:d.closedCredit,debit:"0",credit:"20"},{documentId:d.debt,debit:"0.01",credit:"0"},{documentId:d.credit,debit:"0",credit:"0.01"},{documentId:d.crossDebit,debit:"50",credit:"0"},{documentId:d.crossCredit,debit:"0",credit:"50"},{documentId:d.counter,debit:"7",credit:"0"}].map(row=>({...row,id:randomUUID(),companyId:company.id}));
  await tx.insert(ledgerEntries).values(entries);
  await tx.update(documents).set({ledgerClosedAt:new Date()}).where(inArray(documents.id,[d.closedDebit,d.closedCredit]));
  await tx.insert(contactOpeningBalances).values([{companyId:company.id,contactId:settled,channelId:"counter",documentId:d.opening},{companyId:company.id,contactId:closed,channelId:secondChannel,documentId:d.closedDebit}]);
  await tx.insert(paymentAllocations).values({companyId:company.id,paymentDocumentId:d.payment,invoiceDocumentId:d.sale,amount:"100"});
  await tx.insert(chequeRegister).values({companyId:company.id,contactId:settled,documentId:d.payment,chequeNumber:token,chequeDate:"2026-12-01",amount:"100",chequeType:"BEARER"});
  await tx.insert(whatsappMessages).values({companyId:company.id,contactId:closed,documentId:d.closedDebit,recipientName:"Original recipient",phone:"03000000000",template:"qa",body:"Original message",status:"handoff"});
  const [unit]=await tx.insert(units).values({name:`QA delete ${token}`,symbol:`QD${token.slice(0,6)}`}).returning();
  const [item]=await tx.insert(items).values({companyId:company.id,name:`QA delete stock ${token}`,sku:`QAD-${token}`,baseUnitId:unit.id}).returning();
  const [line]=await tx.insert(documentLines).values({companyId:company.id,documentId:d.sale,lineNo:1,itemId:item.id,unitId:unit.id,quantity:"1",baseQuantity:"1",unitPrice:"100",lineTotal:"100",stockMovement:-1}).returning();
  await tx.insert(inventoryTransactions).values({companyId:company.id,documentLineId:line.id,movement:-1,quantity:"1",baseQuantity:"1"});
  const originalDocs=await tx.select().from(documents).where(inArray(documents.id,[d.sale,d.payment,d.opening,d.offset,d.closedDebit,d.closedCredit])).orderBy(documents.id);
  const allocations=await tx.select().from(paymentAllocations).where(eq(paymentAllocations.invoiceDocumentId,d.sale));
  const stock=await tx.select().from(inventoryTransactions).where(eq(inventoryTransactions.documentLineId,line.id));
  const before=await tx.execute(sql`SELECT (SELECT count(*) FROM contacts) AS contacts,(SELECT count(*) FROM consolidation_history) AS archive,(SELECT count(*) FROM ledger_entries) AS ledger`);
  assert.ok((await previewContactDeletion(tx,[settled,closed,unused],scope)).contacts);
  assert.ok((await previewContactDeletion(tx,[debtor],scope)).error);
  assert.ok((await previewContactDeletion(tx,[creditor],scope)).error,"credit balances also block deletion");
  assert.ok((await previewContactDeletion(tx,[debtor,creditor],scope)).error,"two contacts cannot offset each other's balances");
  assert.ok((await previewContactDeletion(tx,[cross],scope)).error,"channels cannot offset each other's balances");
  assert.ok((await previewContactDeletion(tx,[settled],sql`false`)).error,"scope is checked before exposing or deleting a contact");
  assert.ok((await previewContactDeletion(tx,[counter.id],sql`true`)).error,"Counter itself is protected");
  assert.ok((await deleteSettledContacts(tx,[settled,unused],scope,false)).needsConfirmation);
  assert.ok((await deleteSettledContacts(tx,[settled],scope,"yes" as unknown as boolean)).needsConfirmation,"confirmation must be an explicit boolean");
  assert.deepEqual(await tx.execute(sql`SELECT (SELECT count(*) FROM contacts) AS contacts,(SELECT count(*) FROM consolidation_history) AS archive,(SELECT count(*) FROM ledger_entries) AS ledger`),before,"preview and refused confirmation cannot mutate records");
  assert.ok((await deleteSettledContacts(tx,[settled,debtor,unused],scope,true)).error);
  assert.equal((await tx.select().from(contacts).where(inArray(contacts.id,[settled,unused]))).length,2,"a blocked batch cannot partially delete settled contacts");
  assert.ok((await previewContactDeletion(tx,[late],scope)).contacts);
  await tx.insert(ledgerEntries).values({companyId:company.id,documentId:d.late,debit:"0.01"});
  assert.ok((await deleteSettledContacts(tx,[late],scope,true)).error,"a balance changed after preview is checked again before the write");
  await assert.rejects(()=>tx.transaction(nested=>nested.delete(ledgerEntries).where(eq(ledgerEntries.documentId,d.closedDebit))),"ordinary deletion of closed entries remains blocked");
  const result=await deleteSettledContacts(tx,[settled,closed,unused],scope,true);
  assert.ok(result.success);assert.equal(result.counterId,counter.id);
  assert.equal((await tx.select().from(contacts).where(inArray(contacts.id,[settled,closed,unused]))).length,0);
  assert.deepEqual(await recordReferences(tx,"contacts",[settled,closed,unused]),[],"every inbound foreign key, including message and opening links, is handled");
  const moved=await tx.select().from(documents).where(inArray(documents.id,originalDocs.map(row=>row.id))).orderBy(documents.id);
  assert.deepEqual(moved,originalDocs.map(row=>({...row,contactId:counter.id})),"only document contact ownership changes, including closed documents");
  assert.equal((await tx.select().from(ledgerEntries).where(inArray(ledgerEntries.documentId,originalDocs.map(row=>row.id)))).length,0,"the personal ledger is removed rather than added to Counter's ledger");
  const archived=await tx.execute<{entry:{id:string;document_id:string;debit:number;credit:number}}>(sql`SELECT original->'entry' AS entry FROM consolidation_history WHERE kind='contact deletion ledger' AND original->>'contactId' IN (${settled},${closed}) ORDER BY source_id`);
  const originalEntries=entries.filter(row=>originalDocs.some(doc=>doc.id===row.documentId));
  assert.equal(archived.length,originalEntries.length);
  for(const saved of archived){const original=originalEntries.find(row=>row.id===saved.entry.id)!;assert.ok(original);assert.equal(Number(saved.entry.debit),Number(original.debit));assert.equal(Number(saved.entry.credit),Number(original.credit));assert.equal(saved.entry.document_id,original.documentId);}
  assert.deepEqual(await tx.select().from(paymentAllocations).where(eq(paymentAllocations.invoiceDocumentId,d.sale)),allocations,"settlement allocations remain unchanged");
  assert.deepEqual(await tx.select().from(inventoryTransactions).where(eq(inventoryTransactions.documentLineId,line.id)),stock,"stock movements remain unchanged");
  assert.equal((await tx.select().from(ledgerEntries).where(eq(ledgerEntries.documentId,d.counter))).length,1,"unrelated Counter ledger entries remain unchanged");
  assert.equal((await tx.select().from(contactLedgers).where(inArray(contactLedgers.contactId,[settled,closed,unused]))).length,0);
  assert.equal((await tx.select().from(whatsappMessages).where(eq(whatsappMessages.documentId,d.closedDebit)))[0].contactId,counter.id);
  assert.equal((await tx.select().from(chequeRegister).where(eq(chequeRegister.documentId,d.payment)))[0].contactId,counter.id);
  await assert.rejects(()=>tx.transaction(nested=>nested.update(documents).set({grandTotal:"999"}).where(eq(documents.id,d.closedDebit))),"closed document figures remain protected after deletion of the personal ledger");
  throw rollback;
 });}catch(error){if(error!==rollback)throw error;}
 console.log("zero-balance contact deletion, per-channel checks, confirmation, Counter reassignment, closed-ledger archival and financial/stock preservation passed (rolled back)");
}
main().finally(()=>db.$client.end()).catch(error=>{console.error(error);process.exitCode=1;});
