import "server-only";
import { eq, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { brands, categories, items } from "@/lib/db/schema";
export function queryAssistantCatalogue(scope: SQL | undefined) {
  return db.select({ id: items.id, name: items.name, sku: items.sku, category: categories.name, brand: brands.name }).from(items).leftJoin(categories, eq(categories.id, items.categoryId)).leftJoin(brands, eq(brands.id, items.brandId)).where(scope).orderBy(items.name, items.sku);
}
