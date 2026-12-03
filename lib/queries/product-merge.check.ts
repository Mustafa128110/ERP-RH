import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { documentLines, documents, documentTypes, inventoryTransactions, items, marketPurchaseRequests, settings } from "@/lib/db/schema";
import { mergeProductReferences } from "./product-merge";
import { recordReferences } from "./record-references";

async function main() {
  const rollback = new Error("rollback product merge fixtures");
  try {
    await db.transaction(async tx => {
      const [company] = await tx.execute<{ id: string }>(sql`SELECT id FROM companies LIMIT 1`);
      assert.ok(company, "A company is required for the merge check");
      const survivor = randomUUID(), loser = randomUUID(), token = randomUUID();
      await tx.insert(items).values([{ id: survivor, companyId: company.id, name: "QA survivor", sku: `QA-S-${token}` }, { id: loser, companyId: company.id, name: "QA loser", sku: `QA-L-${token}` }]);
      const [type] = await tx.select({ id: documentTypes.id }).from(documentTypes).where(eq(documentTypes.companyId, company.id)).limit(1);
      assert.ok(type);
      const [doc] = await tx.insert(documents).values({ companyId: company.id, documentTypeId: type.id, number: `QA-${token}`, documentDate: "2026-12-03", status: "posted" }).returning({ id: documents.id });
      const [line] = await tx.insert(documentLines).values({ companyId: company.id, documentId: doc.id, lineNo: 1, itemId: loser, quantity: "3", baseQuantity: "3", unitPrice: "20", lineTotal: "60" }).returning({ id: documentLines.id });
      await tx.insert(inventoryTransactions).values({ companyId: company.id, documentLineId: line.id, movement: -1, quantity: "3", baseQuantity: "3", unitCost: "10", totalCost: "30" });
      await tx.insert(marketPurchaseRequests).values({ companyId: company.id, saleDocumentId: doc.id, saleLineId: line.id, itemId: loser, quantity: "3", baseQuantity: "3" });
      await tx.insert(settings).values([{ companyId: company.id, key: `product_rates:${survivor}`, value: '{"salesRate":"40"}' }, { companyId: company.id, key: `product_rates:${loser}`, value: '{"salesRate":"99","rate1":"10"}' }]);
      const before = await tx.select().from(inventoryTransactions).where(eq(inventoryTransactions.documentLineId, line.id));
      await assert.rejects(() => tx.transaction(nested => mergeProductReferences(nested, survivor, [randomUUID()], "Missing", "Missing")), /changed/);
      await mergeProductReferences(tx, survivor, [loser], "QA merged", `QA-L-${token}`);
      assert.deepEqual(await recordReferences(tx, "items", [loser]), [], "all references, including market purchases, move before deletion");
      assert.equal((await tx.select().from(items).where(inArray(items.id, [survivor, loser]))).length, 1);
      assert.equal((await tx.select().from(marketPurchaseRequests).where(eq(marketPurchaseRequests.saleLineId, line.id)))[0].itemId, survivor);
      const moved = (await tx.select().from(documentLines).where(eq(documentLines.id, line.id)))[0];
      assert.equal(moved.unitPrice, "20.0000"); assert.equal(moved.lineTotal, "60.00");
      assert.deepEqual(await tx.select().from(inventoryTransactions).where(eq(inventoryTransactions.documentLineId, line.id)), before, "quantities and valuation are conserved");
      const [rates] = await tx.select().from(settings).where(eq(settings.key, `product_rates:${survivor}`));
      assert.deepEqual(JSON.parse(rates.value!), { salesRate: "40", rate1: "10" });
      throw rollback;
    });
  } catch (error) { if (error !== rollback) throw error; }
  console.log("Product merge: market references, retained prices, default rates, stock and valuation passed (rolled back)");
}
main().finally(() => db.$client.end()).catch(error => { console.error(error); process.exitCode = 1; });
