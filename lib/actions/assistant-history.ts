"use server";
import { getSession } from "@/lib/auth/session";
import { requireAnyPermission, requirePermission } from "@/lib/auth/permissions";
import { companyInPermissionScope, getScopeCompanyIds } from "@/lib/auth/scope";
import { contactLedgers, documents, items, ledgerEntries } from "@/lib/db/schema";
import { queryAssistantHistory, type AssistantHistoryKind } from "@/lib/queries/assistant-history";
import { ledgerChannelSummary } from "@/lib/queries/ledger-channels-summary";
import { and, eq, or, sql } from "drizzle-orm";
import { queryAssistantCatalogue } from "@/lib/queries/assistant-catalogue";
import { queryProductRates } from "@/lib/queries/products";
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
  const companyIds = (await getScopeCompanyIds()).filter(id => ["products.view", "stock.view"].some(key => session.globalPermissions.has(key) || session.permissionsByCompany.get(id)?.has(key)));
  return (await queryProductRates(companyIds, itemId))[0] ?? null;
}
