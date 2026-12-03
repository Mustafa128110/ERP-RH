import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { commandContext } from "@/lib/db/command-context";
import { cashAccounts, contacts, documentLines, documents, documentTypes, items, ledgerEntries, salesChannels, settings, units } from "@/lib/db/schema";
import { queryAssistantHistory } from "./assistant-history";
import { ledgerChannelSummary } from "./ledger-channels-summary";
import { queryAssistantCatalogue, queryAssistantRates } from "./assistant-catalogue";
import { queryInvoiceLines } from "./invoice-lines";
import { queryAssistantDocuments } from "./assistant-documents";
import { queryProductRates } from "./products";

async function main() {
  const rollback = new Error("rollback assistant history fixtures");
  try { await db.transaction(tx => commandContext.run({ database: tx, afterCommit: [] }, async () => {
    const [company] = await tx.execute<{ id: string }>(sql`SELECT id FROM companies LIMIT 1`);
    const token = randomUUID(), contactId = randomUUID(), otherContactId = randomUUID(), itemId = randomUUID();
    const channel1 = `qa-a-${token}`, channel2 = `qa-b-${token}`;
    await tx.insert(salesChannels).values([{ id: channel1, name: `QA counter ${token}` }, { id: channel2, name: `QA second ${token}` }]);
    await tx.insert(contacts).values([{ id: contactId, companyId: company.id, displayName: `QA target ${token}` }, { id: otherContactId, companyId: company.id, displayName: `QA other ${token}` }]);
    const [unit] = await tx.insert(units).values({ name: `QA Kg ${token}`, symbol: null }).returning();
    await tx.insert(items).values({ id: itemId, companyId: company.id, name: `QA shovel ${token}`, sku: token, baseUnitId: unit.id });
    await tx.insert(settings).values({ companyId: company.id, key: `product_rates:${itemId}`, value: '{"rate1":"999","salesRate":"72"}' });
    const [cash] = await tx.insert(cashAccounts).values({ companyId: company.id, name: `QA cash ${token}` }).returning();
    const types = await tx.insert(documentTypes).values([{ companyId: company.id, code: "PURCHASE_INVOICE", name: "Purchase", series: "PI" }, { companyId: company.id, code: "PAYMENT_MADE", name: "Payment made", series: "PM" }, { companyId: company.id, code: "SALES_INVOICE", name: "Sale", series: "SI" }]).onConflictDoUpdate({ target: [documentTypes.companyId, documentTypes.code], set: { code: sql`excluded.code` } }).returning();
    const purchaseType = types.find(type => type.code === "PURCHASE_INVOICE")!, paymentType = types.find(type => type.code === "PAYMENT_MADE")!, saleType = types.find(type => type.code === "SALES_INVOICE")!;
    const inserted = await tx.insert(documents).values([
      { companyId: company.id, documentTypeId: paymentType.id, number: `QA1-${token}`, documentDate: "2026-12-01", status: "posted" as const, contactId, saleType: channel1, cashAccountId: cash.id, grandTotal: "40" },
      { companyId: company.id, documentTypeId: paymentType.id, number: `QA2-${token}`, documentDate: "2026-12-02", status: "posted" as const, contactId, saleType: channel2, cashAccountId: cash.id, grandTotal: "60" },
      { companyId: company.id, documentTypeId: purchaseType.id, number: `QA3-${token}`, documentDate: "2026-12-03", status: "posted" as const, contactId, saleType: channel1, grandTotal: "100" },
      { companyId: company.id, documentTypeId: paymentType.id, number: `QA4-${token}`, documentDate: "2026-12-03", status: "posted" as const, contactId: otherContactId, saleType: channel1, cashAccountId: cash.id, grandTotal: "999" },
      { companyId: company.id, documentTypeId: saleType.id, number: `QA1-${token}`, documentDate: "2026-12-03", status: "posted" as const, contactId, saleType: channel1, grandTotal: "120" },
    ]).returning();
    await tx.insert(documentLines).values({ companyId: company.id, documentId: inserted[2].id, lineNo: 1, itemId, unitId: unit.id, quantity: "2", baseQuantity: "2", unitPrice: "50", lineTotal: "100" });
    await tx.insert(ledgerEntries).values([{ companyId: company.id, documentId: inserted[0].id, debit: "40", credit: "0" }, { companyId: company.id, documentId: inserted[1].id, debit: "60", credit: "0" }, { companyId: company.id, documentId: inserted[2].id, debit: "0", credit: "100" }]);
    const scope = sql`documents.company_id=${company.id}::uuid`;
    const payments = await queryAssistantHistory(scope, "payments", contactId, { limit: 1, direction: "made" });
    assert.equal(payments.length, 1); assert.equal(payments[0].number, `QA2-${token}`); assert.equal(payments[0].channelId, channel2);
    const purchases = await queryAssistantHistory(scope, "purchases", contactId, { limit: 1, itemIds: [itemId] });
    assert.equal(Number(purchases[0].lines[0].quantity), 2); assert.equal(purchases[0].lines[0].name, `QA shovel ${token}`);
    assert.deepEqual(await queryAssistantHistory(sql`false`, "payments", contactId), []);
    const balances = await ledgerChannelSummary(sql`ledger_entries.company_id=${company.id}::uuid AND d.contact_id=${contactId}::uuid`, sql`contact_ledgers.company_id=${company.id}::uuid AND contact_ledgers.contact_id=${contactId}::uuid`);
    assert.equal(balances.length, 1); assert.equal(balances[0].channels.length, 2);
    assert.equal(balances[0].channels.find(channel => channel.channelId === channel1)?.balance, -60);
    assert.equal(balances[0].channels.find(channel => channel.channelId === channel2)?.balance, 60);
    assert.deepEqual(await queryAssistantCatalogue(sql`false`), []);
    const rate = await queryProductRates([company.id], itemId);
    assert.equal(rate.length, 1); assert.equal(rate[0].id, itemId);
    const assistantRate = await queryAssistantRates(sql`items.company_id=${company.id}::uuid`, itemId);
    assert.equal(Number(assistantRate?.lastPurchaseRate), 50, "last purchase is the recorded transaction price, not the manually configured buy default");
    assert.equal(Number(assistantRate?.currentSellingRate), 72, "selling rate uses the current configured default");
    assert.equal(assistantRate?.purchaseUnit, unit.name);
    assert.equal(assistantRate?.sellingUnit, unit.name);
    assert.equal(await queryAssistantRates(sql`false`, itemId), null);
    const invoiceLines = await queryInvoiceLines(inserted[2].id);
    assert.equal(invoiceLines[0].unitSymbol, unit.name, "the actual invoice query must print a saved unit's name when its symbol is empty");
    const matched = await queryAssistantDocuments(scope, `qa1${token.replaceAll("-", "")}`);
    assert.equal(matched.length, 2, "duplicate numbers across document types require a choice, never an arbitrary first record");
    assert.deepEqual(new Set(matched.map(row => row.code)), new Set(["SALES_INVOICE", "PAYMENT_MADE"]));
    assert.equal((await queryAssistantDocuments(scope, `QA3-${token}`))[0].id, inserted[2].id);
    assert.deepEqual(await queryAssistantDocuments(sql`false`, `QA1-${token}`), [], "unauthorised documents must never get a picture");
    assert.deepEqual(await queryAssistantDocuments(undefined, `QA1-${token}`), []);
    assert.deepEqual(await queryAssistantDocuments(scope, `missing-${token}`), []);
    throw rollback;
  })); } catch (error) { if (error !== rollback) throw error; }
  console.log("Assistant scoped history, newest payments, purchase item details, separate channel balances and targeted rates passed (rolled back)");
}
main().finally(() => db.$client.end()).catch(error => { console.error(error); process.exitCode = 1; });
