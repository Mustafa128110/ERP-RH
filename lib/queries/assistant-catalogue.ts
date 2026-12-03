import "server-only";
import { eq, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { brands, categories, items } from "@/lib/db/schema";
export function queryAssistantCatalogue(scope: SQL | undefined) {
  return db.select({ id: items.id, name: items.name, sku: items.sku, category: categories.name, brand: brands.name }).from(items).leftJoin(categories, eq(categories.id, items.categoryId)).leftJoin(brands, eq(brands.id, items.brandId)).where(scope).orderBy(items.name, items.sku);
}

export async function queryAssistantRates(scope: SQL | undefined, itemId: string) {
  const [row] = await db.execute<{ id: string; name: string; sku: string; currentSellingRate: string | null; sellingUnit: string | null; lastPurchaseRate: string | null; purchaseUnit: string | null; purchaseDate: string | null }>(sql`
    SELECT items.id, items.name, items.sku,
      coalesce(nullif(pr.value::jsonb->>'salesRate','')::numeric,s.rate)::text AS "currentSellingRate",
      coalesce(nullif(bu.symbol,''),bu.name,s.unit) AS "sellingUnit",
      p.rate::text AS "lastPurchaseRate",p.unit AS "purchaseUnit",p.date::text AS "purchaseDate"
    FROM items
    LEFT JOIN units bu ON bu.id=items.base_unit_id
    LEFT JOIN settings pr ON pr.company_id=items.company_id AND pr.key='product_rates:'||items.id::text
    LEFT JOIN LATERAL (
      SELECT dl.unit_price AS rate,coalesce(nullif(u.symbol,''),u.name,nullif(bu.symbol,''),bu.name) AS unit,d.document_date AS date
      FROM document_lines dl JOIN documents d ON d.id=dl.document_id JOIN document_types dt ON dt.id=d.document_type_id
      LEFT JOIN units u ON u.id=dl.unit_id
      WHERE dl.item_id=items.id AND d.status='posted' AND dt.code IN ('PURCHASE_INVOICE','STOCK_OPENING','MARKET_PURCHASE')
      ORDER BY d.document_date DESC,d.created_at DESC,dl.line_no DESC LIMIT 1
    ) p ON true
    LEFT JOIN LATERAL (
      SELECT dl.unit_price*dl.quantity/nullif(dl.base_quantity,0) AS rate,coalesce(nullif(u.symbol,''),u.name) AS unit
      FROM document_lines dl JOIN documents d ON d.id=dl.document_id JOIN document_types dt ON dt.id=d.document_type_id
      LEFT JOIN units u ON u.id=dl.unit_id
      WHERE dl.item_id=items.id AND d.status='posted' AND dt.code='SALES_INVOICE'
      ORDER BY d.document_date DESC,d.created_at DESC,dl.line_no DESC LIMIT 1
    ) s ON true
    WHERE items.id=${itemId}::uuid AND ${scope ?? sql`false`}
  `);
  return row ?? null;
}
