import "server-only";
import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { contacts, documents, documentTypes, salesChannels } from "@/lib/db/schema";

export type AssistantHistoryKind = "purchases" | "payments";
export function queryAssistantHistory(scope: SQL | undefined, kind: AssistantHistoryKind, contactId: string, options: { limit?: number; direction?: "made" | "received"; itemIds?: string[] } = {}) {
  const codes = kind === "purchases" ? ["PURCHASE_INVOICE" as const] : options.direction === "made" ? ["PAYMENT_MADE" as const] : options.direction === "received" ? ["PAYMENT_RECEIVED" as const] : ["PAYMENT_MADE" as const, "PAYMENT_RECEIVED" as const];
  return db.select({ id: documents.id, revision: sql<string>`${documents}.xmin::text`, number: documents.number, date: documents.documentDate, createdAt: documents.createdAt, contact: contacts.displayName, companyId: documents.companyId, channelId: documents.saleType, channel: salesChannels.name, code: documentTypes.code, amount: documents.grandTotal,
    lines: sql<{ name: string; quantity: number | string; rate: number | string; total: number | string; unit: string | null }[]>`coalesce((SELECT jsonb_agg(jsonb_build_object('name',i.name,'quantity',dl.quantity,'rate',dl.unit_price,'total',dl.line_total,'unit',u.symbol) ORDER BY dl.line_no) FROM document_lines dl LEFT JOIN items i ON i.id=dl.item_id LEFT JOIN units u ON u.id=dl.unit_id WHERE dl.document_id=${documents.id}),'[]'::jsonb)`,
  }).from(documents).innerJoin(documentTypes, eq(documentTypes.id, documents.documentTypeId)).leftJoin(contacts, eq(contacts.id, documents.contactId)).leftJoin(salesChannels, eq(salesChannels.id, documents.saleType)).where(and(scope, eq(documents.contactId, contactId), eq(documents.status, "posted"), inArray(documentTypes.code, codes), options.itemIds ? options.itemIds.length ? sql`EXISTS(SELECT 1 FROM document_lines dl WHERE dl.document_id=${documents.id} AND dl.item_id IN (${sql.join(options.itemIds.map(id => sql`${id}::uuid`), sql`, `)}))` : sql`false` : undefined)).orderBy(desc(documents.documentDate), desc(documents.createdAt), desc(documents.id)).limit(Math.max(1, Math.min(20, Math.floor(options.limit ?? 4))));
}
