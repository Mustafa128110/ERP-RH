"use server";
import { getSession } from "@/lib/auth/session";
import { requireAnyPermission, requirePermission } from "@/lib/auth/permissions";
import { companyInPermissionScope, getScopeCompanyIds } from "@/lib/auth/scope";
import { contactLedgers, documents, documentTypes, items, ledgerEntries } from "@/lib/db/schema";
import { queryAssistantDocuments } from "@/lib/queries/assistant-documents";
import { queryAssistantHistory, type AssistantHistoryKind } from "@/lib/queries/assistant-history";
import { ledgerChannelSummary } from "@/lib/queries/ledger-channels-summary";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { queryAssistantCatalogue, queryAssistantRates } from "@/lib/queries/assistant-catalogue";
import { cachedPageRead } from "@/lib/read-cache";
import { READ_DOMAIN } from "@/lib/cache-keys";

export async function readAssistantHistory(kind: AssistantHistoryKind, contactId: string, options: { limit?: number; direction?: "made" | "received"; itemIds?: string[] } = {}) {
  const session = await getSession();
  requirePermission(session, kind, "view");
  return queryAssistantHistory(await companyInPermissionScope(documents.companyId, session, kind), kind, contactId, options);
}

export async function readAssistantBalances(contactId: string) {
  const session = await getSession();
  requirePermission(session, "accounts", "view");
  const [entryScope, indexScope] = await Promise.all([companyInPermissionScope(ledgerEntries.companyId, session, "accounts"), companyInPermissionScope(contactLedgers.companyId, session, "accounts")]);
  return ledgerChannelSummary(and(entryScope, sql`d.contact_id=${contactId}::uuid`), and(indexScope, eq(contactLedgers.contactId, contactId)));
}

export async function listAssistantCatalogue() {
  const session = await getSession();
  requireAnyPermission(session, ["products", "stock"], "view");
  const scope = or(await companyInPermissionScope(items.companyId, session, "products"), await companyInPermissionScope(items.companyId, session, "stock"));
  const companyIds = (await getScopeCompanyIds()).filter(id => ["products.view", "stock.view"].some(key => session.globalPermissions.has(key) || session.permissionsByCompany.get(id)?.has(key)));
  return cachedPageRead(READ_DOMAIN.products, `${session.userId}:assistant-catalogue:${companyIds.sort().join(",")}`, () => queryAssistantCatalogue(scope));
}

export async function getAssistantProductRate(itemId: string) {
  const session = await getSession();
  requireAnyPermission(session, ["products", "stock"], "view");
  const scope = or(await companyInPermissionScope(items.companyId, session, "products"), await companyInPermissionScope(items.companyId, session, "stock"));
  return queryAssistantRates(scope, itemId);
}

export async function readAssistantDocuments(number: string) {
  const session = await getSession();
  requireAnyPermission(session, ["sales", "purchases", "payments"], "view");
  const [sales, purchases, payments] = await Promise.all(["sales", "purchases", "payments"].map(moduleName => companyInPermissionScope(documents.companyId, session, moduleName)));
  const scope = or(and(sales, eq(documentTypes.code, "SALES_INVOICE")), and(purchases, inArray(documentTypes.code, ["PURCHASE_INVOICE", "STOCK_OPENING", "MARKET_PURCHASE"])), and(payments, inArray(documentTypes.code, ["PAYMENT_MADE", "PAYMENT_RECEIVED"])));
  return queryAssistantDocuments(scope, number);
}
