import "server-only";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { documentLines, items, units } from "@/lib/db/schema";

// The caller authorizes the owning invoice. A name-only unit is still a real
// unit and must print even when its optional abbreviation was never filled in.
export function queryInvoiceLines(documentId: string) {
  return db.select({ itemName: items.name, sku: items.sku, quantity: documentLines.quantity, unitPrice: documentLines.unitPrice, lineTotal: documentLines.lineTotal, unitSymbol: sql<string>`coalesce(nullif(${units.symbol},''),${units.name})` }).from(documentLines).leftJoin(items, eq(items.id, documentLines.itemId)).leftJoin(units, eq(units.id, documentLines.unitId)).where(eq(documentLines.documentId, documentId)).orderBy(documentLines.lineNo);
}
