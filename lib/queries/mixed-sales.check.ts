import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import {eq,inArray,sql} from "drizzle-orm";
import {db} from "@/lib/db";
import {contacts,documents,documentTypes,ledgerEntries,documentSettlements,paymentAllocations,bankAccounts,cashAccounts,salesChannels} from "@/lib/db/schema";
import {storeSalePayments,reverseSalePayments} from "./sale-payments";
import {ledgerChannelSummary} from "./ledger-channels-summary";
import {documentEditorColumns} from "./document-editor";
import {resolveContactIds} from "@/lib/actions/resolve-refs";
import {adjustSettlementBalancesBatch} from "@/lib/actions/settlement";
import {commandContext} from "@/lib/db/command-context";

async function main(){const rollback=new Error("rollback mixed sales fixtures");try{await db.transaction(async tx=>{
 await tx.execute(sql`SET LOCAL lock_timeout='10s'`);
 const digest=()=>tx.execute(sql`SELECT
  (SELECT md5(string_agg((to_jsonb(d)-'sale_paid_mode')::text,'' ORDER BY id)) FROM documents d) AS documents,
  (SELECT md5(string_agg(to_jsonb(le)::text,'' ORDER BY id)) FROM ledger_entries le) AS ledger,
  (SELECT md5(string_agg(to_jsonb(it)::text,'' ORDER BY id)) FROM inventory_transactions it) AS stock,
  (SELECT md5(string_agg(to_jsonb(pa)::text,'' ORDER BY id)) FROM payment_allocations pa) AS allocations,
  (SELECT md5(string_agg((to_jsonb(c)-'company_id')::text,'' ORDER BY id)) FROM contacts c) AS contacts,
  (SELECT sum(current_balance)::text FROM bank_accounts) AS bank,(SELECT sum(current_balance)::text FROM cash_accounts) AS cash`);
 const before=await digest();
 const [applied]=await tx.execute<{applied:boolean}>(sql`SELECT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_name='sales_channels' AND column_name='default_paid_mode') AS applied`);
 if(!applied.applied)await tx.execute(sql.raw(readFileSync("drizzle/0079_mixed_sales_global_contacts.sql","utf8")));
 assert.deepEqual(await digest(),before,"migration preserves documents, contacts, ledger, stock, allocations and account balances");
 assert.equal((await tx.execute<{n:number}>(sql`SELECT count(*)::int AS n FROM contacts WHERE company_id IS NOT NULL`))[0].n,0);
 const [company]=await tx.execute<{id:string}>(sql`SELECT id FROM companies LIMIT 1`);
 const token=randomUUID(),a=`qa-mixed-a-${token}`,b=`qa-mixed-b-${token}`;
 await tx.insert(salesChannels).values([{id:a,name:`QA mixed A ${token}`,defaultPaidMode:"mixed"},{id:b,name:`QA mixed B ${token}`,defaultPaidMode:"partial"}]);
 const [contact]=await tx.insert(contacts).values({displayName:`QA mixed ${token}`,companyId:company.id}).returning();
 assert.equal(contact.companyId,null,"legacy scoped writes are normalised to a global contact");
 assert.deepEqual(await resolveContactIds(tx,[{companyId:company.id,contactId:contact.id,contactName:null},{companyId:randomUUID(),contactId:contact.id,contactName:null}]),[contact.id,contact.id]);
 const [cash]=await tx.insert(cashAccounts).values({companyId:company.id,name:`QA mixed ${token}`,currentBalance:"1000"}).returning();
 const [bank]=await tx.insert(bankAccounts).values({companyId:company.id,bankName:"QA",accountTitle:`QA mixed ${token}`,accountNumber:token,currentBalance:"2000"}).returning();
 const types=await tx.select().from(documentTypes),type=(code:string)=>{const row=types.find(row=>row.companyId===company.id&&row.code===code);assert.ok(row);return row.id;};
 const invoice=randomUUID(),receipt=randomUUID(),other=randomUUID();
 await tx.insert(documents).values([{id:invoice,companyId:company.id,contactId:contact.id,saleType:a,documentTypeId:type("SALES_INVOICE"),number:`QA-${invoice}`,documentDate:"2026-12-01",status:"posted",grandTotal:"500",paidAmount:"175",salePaidMode:"mixed"},{id:receipt,companyId:company.id,contactId:contact.id,saleType:a,documentTypeId:type("PAYMENT_RECEIVED"),number:`QA-${receipt}`,documentDate:"2026-12-01",status:"posted",grandTotal:"25",bankAccountId:bank.id},{id:other,companyId:company.id,contactId:contact.id,saleType:b,documentTypeId:type("OPENING_BALANCE"),number:`QA-${other}`,documentDate:"2026-12-01",status:"posted",grandTotal:"30"}]);
 await tx.insert(ledgerEntries).values([{companyId:company.id,documentId:invoice,debit:"500",credit:"0"},{companyId:company.id,documentId:invoice,debit:"0",credit:"150"},{companyId:company.id,documentId:receipt,debit:"0",credit:"25"},{companyId:company.id,documentId:other,debit:"0",credit:"30"}]);
 await tx.insert(paymentAllocations).values({companyId:company.id,invoiceDocumentId:invoice,paymentDocumentId:receipt,amount:"25"});
 await storeSalePayments(tx,invoice,company.id,[{type:"cash",accountId:cash.id,amount:"50"},{type:"account",accountId:bank.id,amount:"100"}]);
 await adjustSettlementBalancesBatch(tx,[{companyId:company.id,direction:"in",sign:1,amount:"25",bankAccountId:bank.id,cashAccountId:null,chequeId:null}]);
 const balances=async()=>({cash:Number((await tx.select().from(cashAccounts).where(eq(cashAccounts.id,cash.id)))[0].currentBalance),bank:Number((await tx.select().from(bankAccounts).where(eq(bankAccounts.id,bank.id)))[0].currentBalance)});
 assert.deepEqual(await balances(),{cash:1050,bank:2125});
 const [editor]=await tx.select({...documentEditorColumns}).from(documents).where(eq(documents.id,invoice));
 assert.deepEqual(editor.salePaymentParts,[{type:"cash",accountId:cash.id,amount:"50.00"},{type:"account",accountId:bank.id,amount:"100.00"}]);assert.equal(Number(editor.allocatedToDocument),25);
 const channelRows=await commandContext.run({database:tx,afterCommit:[]},()=>ledgerChannelSummary(inArray(ledgerEntries.companyId,[company.id]),sql`contact_ledgers.contact_id=${contact.id}::uuid`));
 const row=channelRows.find(row=>row.contactId===contact.id)!;assert.ok(row);assert.equal(row.channels.length,2);
 assert.equal(row.channels.find(channel=>channel.channelId===a)!.balance,325);assert.equal(row.channels.find(channel=>channel.channelId===b)!.balance,-30);assert.equal(row.receivable,325);assert.equal(row.payable,30);
 await reverseSalePayments(tx,invoice,company.id,{amount:"175",bankAccountId:null,cashAccountId:null,chequeId:null});
 assert.deepEqual(await balances(),{cash:1000,bank:2025},"reversing a mixed sale leaves the separate 25 receipt intact");
 await storeSalePayments(tx,invoice,company.id,[{type:"cash",accountId:cash.id,amount:"40"},{type:"account",accountId:bank.id,amount:"70"}]);
 assert.deepEqual(await balances(),{cash:1040,bank:2095});
 const stored=await tx.select().from(documentSettlements).where(eq(documentSettlements.documentId,invoice)).orderBy(documentSettlements.position);
 await assert.rejects(()=>tx.transaction(nested=>storeSalePayments(nested,invoice,company.id,[{type:"cash",accountId:cash.id,amount:"10"},{type:"account",accountId:randomUUID(),amount:"20"}])));
 assert.deepEqual(await balances(),{cash:1040,bank:2095});assert.deepEqual(await tx.select().from(documentSettlements).where(eq(documentSettlements.documentId,invoice)).orderBy(documentSettlements.position),stored,"a failed split edit restores all original accounts and amounts");
 await reverseSalePayments(tx,invoice,company.id,{amount:"999",bankAccountId:null,cashAccountId:null,chequeId:null});
 assert.deepEqual(await balances(),{cash:1000,bank:2025},"cancellation reverses each stored split exactly once");
 assert.equal((await tx.select().from(paymentAllocations).where(eq(paymentAllocations.invoiceDocumentId,invoice))).length,1);
 await assert.rejects(()=>tx.transaction(nested=>nested.update(salesChannels).set({defaultPaidMode:"invalid"}).where(eq(salesChannels.id,a))));
 throw rollback;
 });}catch(error){if(error!==rollback)throw error;}console.log("mixed-sale create/edit/cancel balances, separate receipts, channel ledgers, global contacts and migration conservation passed (rolled back)");}
main().finally(()=>db.$client.end()).catch(error=>{console.error(error);process.exitCode=1;});
