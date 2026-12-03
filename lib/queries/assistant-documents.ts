import "server-only";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { contacts, documents, documentTypes, salesChannels } from "@/lib/db/schema";

export function queryAssistantDocuments(scope: SQL | undefined, number: string) {
  const normalized = number.replace(/[\s-]+/g, "").toUpperCase();
  return db.select({ id: documents.id, number: documents.number, code: documentTypes.code, date: documents.documentDate, contact: contacts.displayName, amount: documents.grandTotal, channel: salesChannels.name, status: documents.status })
    .from(documents).innerJoin(documentTypes, eq(documentTypes.id, documents.documentTypeId)).leftJoin(contacts, eq(contacts.id, documents.contactId)).leftJoin(salesChannels, eq(salesChannels.id, documents.saleType))
    .where(and(scope ?? sql`false`, sql`upper(replace(${documents.number},'-',''))=${normalized}`)).orderBy(documents.number, documents.id).limit(20);
}
