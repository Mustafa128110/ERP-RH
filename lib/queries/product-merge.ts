import "server-only";
import { eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { documentLines, itemImages, items, itemUnitConversionRules, marketPurchaseRequests, settings } from "@/lib/db/schema";
import { OperationError } from "@/lib/operation-errors";
import { assertConsistentRuleGraphs } from "./unit-conversion";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function mergeProductReferences(tx: Tx, survivorId: string, loserIds: string[], name: string, sku: string) {
  const ids = [...new Set([survivorId, ...loserIds])];
  const locked = await tx.select({ id: items.id, companyId: items.companyId, baseUnitId: items.baseUnitId }).from(items).where(inArray(items.id, ids)).orderBy(items.id).for("update");
  if (locked.length !== ids.length || new Set(locked.map(row => row.companyId)).size !== 1) throw new OperationError("These products changed. Refresh the selection before merging.");
  const bases = new Set(locked.map(row => row.baseUnitId));
  if (bases.size > 1) throw new OperationError("These products have different base stock units. Assign the same base unit before merging.");
  const baseUnitId = [...bases][0] ?? null;
  await tx.update(documentLines).set({ itemId: survivorId }).where(inArray(documentLines.itemId, loserIds));
  // Market purchases also reference the item directly, independently of their
  // sale line. Leaving this pointer behind made deleting the losers fail.
  await tx.update(marketPurchaseRequests).set({ itemId: survivorId }).where(inArray(marketPurchaseRequests.itemId, loserIds));
  await tx.execute(sql`INSERT INTO item_unit_conversion_rules (item_id, rule_id)
    SELECT ${survivorId}::uuid, rule_id FROM item_unit_conversion_rules
    WHERE item_id IN (${sql.join(loserIds.map(id => sql`${id}::uuid`), sql`, `)})
    ON CONFLICT (item_id, rule_id) DO NOTHING`);
  await tx.delete(itemUnitConversionRules).where(inArray(itemUnitConversionRules.itemId, loserIds));
  await assertConsistentRuleGraphs(tx, [survivorId]);
  await tx.update(itemImages).set({ itemId: survivorId, isPrimary: false }).where(inArray(itemImages.itemId, loserIds));
  // Keep explicit defaults: the survivor wins, otherwise the first configured
  // value wins deterministically. Historical document prices are untouched.
  const rateKeys = ids.map(id => `product_rates:${id}`);
  await tx.execute(sql`INSERT INTO settings(company_id,key,value)
    SELECT company_id, ${`product_rates:${survivorId}`}, jsonb_object_agg(field,value ORDER BY priority DESC, source DESC)::text
    FROM (SELECT s.company_id,s.key AS source,f.key AS field,f.value,
      CASE WHEN s.key=${`product_rates:${survivorId}`} THEN 0 ELSE 1 END AS priority
      FROM settings s CROSS JOIN LATERAL jsonb_each(s.value::jsonb) f
      WHERE s.company_id=${locked[0].companyId}::uuid AND s.key IN (${sql.join(rateKeys.map(key => sql`${key}`), sql`, `)})) configured
    GROUP BY company_id ON CONFLICT(company_id,key) DO UPDATE SET value=excluded.value`);
  await tx.delete(settings).where(inArray(settings.key, loserIds.map(id => `product_rates:${id}`)));
  await tx.delete(items).where(inArray(items.id, loserIds));
  await tx.update(items).set({ name, sku, baseUnitId }).where(eq(items.id, survivorId));
  // Keep recorded quantities and valuation unchanged. Assigning/rebuilding a
  // base stock unit is a separate, explicit operation in the web UI.
}
