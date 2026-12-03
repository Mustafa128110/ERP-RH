"use server";
import { withReadSnapshot } from "@/lib/db/read-snapshot";
import { documentHistoryWindow } from "@/lib/queries/history-window";
import type { HistoryRequest } from "@/lib/history-window";

import { channelInScope, getSelectedChannel, resolveChannel } from "@/lib/queries/channels";
import { and, desc, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { documentEditorColumns } from "@/lib/queries/document-editor";
import { commandContext } from "@/lib/db/command-context";
import {
  bankAccounts,
  cashAccounts,
  companies,
  documents,
  documentTypes,
  documentLines,
  documentNumberLedger,
  contacts,
  items,
  locations,
  units,
  ledgerEntries,
  chequeRegister,
  inventoryTransactions,
  expenses,
  paymentAllocations,
  taxes,
} from "@/lib/db/schema";
import { getLiveSession, getSession } from "@/lib/auth/session";
import { requireGlobalPermission, requirePermission } from "@/lib/auth/permissions";
import { companyInPermissionScope, companyInScope, getScopeCompanyIds } from "@/lib/auth/scope";
import { ensureDocumentType, nextDocumentNumber } from "@/lib/actions/document-numbering";
import { adjustSettlementBalance, adjustSettlementBalancesBatch, SettlementScopeError, type SettlementType } from "@/lib/actions/settlement";
import {
  CACHE,
  getAvailableCheques,
  getBankAccountOptions,
  getCashAccountOptions,
  getCompanies,
  getItemOptions,
  getLocations,
  getContactOptions,
  getTaxes,
  getUnits,
  invalidateLookups,
  invalidateReads,
  READ_DOMAIN,
} from "@/lib/queries/lookups";
import { resolveContactId, resolveExpenseCategoryId, resolveItemIds, resolveLocationId, resolveUnitIds } from "@/lib/actions/resolve-refs";
import { recomputeParty, releaseInvoiceAllocations } from "@/lib/actions/payment-allocation";
import { changeSummary } from "@/lib/audit-constants";
import { csvBool, csvErrorText } from "@/lib/csv";
import { inCompany } from "@/lib/contact-scope";
import {
  hasRecordedPurchaseSettlement,
  purchasePaidMode,
  purchaseSettlementAmount,
  requestedPurchaseSettlement,
  type PurchasePaidMode,
} from "@/lib/purchase-edit-rules";
import { formatDate, landedUnitCost, perUnitShare, resolveAdjustment, round1, toISODate } from "@/lib/format";
import { BANK_ACCOUNT_LABEL_SQL } from "@/lib/account-label";
import { isCounterContact } from "@/lib/contact-scope";
import { guard, describeDbError, type ActionResult } from "@/lib/actions/guard";
import { financialDocumentError, itemBearingLines } from "@/lib/financial-input";
import { resolveBaseQuantities, MissingUnitConversionError } from "@/lib/queries/unit-conversion";
import { resolveDocumentTax, TaxConfigurationError } from "@/lib/queries/document-tax";
import { recordAudit } from "@/lib/actions/audit";
import { claimOperation, readOperationId, DuplicateOperationError } from "@/lib/actions/operation-id";
import { ChequeUnavailableError, linkCheque } from "@/lib/actions/cheque-link";
import { UNSPENT_CHEQUE_STATUS } from "@/lib/cheque-constants";
import { cachedPageRead, stableReadKey } from "@/lib/read-cache";
import { settingsForCompanies } from "@/lib/queries/settings";

// The buying-side mirror of sales.ts. `payments` is in the set because
// listPayments takes PURCHASE_INVOICE rows too — a delivery ticked "paid" is
// money out — and `sales` is absent because nothing here names SALES_INVOICE.
const READS = [
  READ_DOMAIN.purchases,
  READ_DOMAIN.payments,
  READ_DOMAIN.ledger,
  READ_DOMAIN.products,
  READ_DOMAIN.stock,
  READ_DOMAIN.expenses,
  READ_DOMAIN.accounts,
] as const;

export interface StockPurchaseItemRow {
  itemName: string;
  quantity: string;
  unitPrice: string;
  // What the piece cost landed — the price plus its share of the delivery's
  // shipping, discount and tax, worked out when the purchase was saved. Null on
  // lines written before drizzle/0049, which the list shows as the price alone.
  unitCost: string | null;
  lineTotal: string;
  unitName: string | null;
  unitSymbol: string | null;
}

// `companyId` narrows to one company on top of the scope, driven by the list's
// company filter — companyInScope() still gates every row, so it can only ever
// show less than the scope, never more.
export async function listStockPurchases(companyId?: string, documentIds?: string[]) {
  const session = await getSession();
  requirePermission(session, "purchases", "view");
  const scope = and(
    await channelInScope(documents.saleType), documentIds ? (documentIds.length ? inArray(documents.id, documentIds) : sql`false`) : undefined,await companyInPermissionScope(documents.companyId, session, "purchases"), companyId ? eq(documents.companyId, companyId) : undefined);
  const cacheScope = (await getScopeCompanyIds()).sort().join(",") + ":channel:" + await getSelectedChannel();

  return cachedPageRead(READ_DOMAIN.purchases, `${session.userId}:purchases:${cacheScope}:${stableReadKey({ filters: companyId, documentIds })}`, async () => {

  // Same shape as listSales: selecting lines by document type rather than by a
  // list of ids drops the dependency between the two queries, so they overlap
  // instead of costing a round trip each.
  const [docs, lineRows] = await Promise.all([
    db
      .select({
        id: documents.id,
        saleType: documents.saleType,
        number: documents.number,
        documentDate: documents.documentDate,
        status: documents.status,
        subtotal: documents.subtotal,
        grandTotal: documents.grandTotal,
        isPaid: documents.isPaid,
        ledgerClosedAt: documents.ledgerClosedAt,
        // What's actually been paid, not just the flag: a purchase whose only
        // payment is its freight shows "Partial Paid" rather than "Paid"
        // (createStockPurchase records the shipping as a paid expense).
        paidAmount: documents.paidAmount,
        discountTotal: documents.discountTotal,
        taxTotal: documents.taxTotal,
        shippingTotal: documents.shippingTotal,
        supplier: contacts.displayName,
        // The short name, not the full one: on this list the company is a tag
        // saying which set of books a row belongs to, and "Royal Hardware
        // (Private) Limited" spends a column saying it. Falls back to the full
        // name for a company that hasn't got a short one.
        company: sql<string>`coalesce(${companies.shortName}, ${companies.name})`,
      })
      .from(documents)
      .innerJoin(documentTypes, eq(documentTypes.id, documents.documentTypeId))
      .innerJoin(companies, eq(companies.id, documents.companyId))
      .leftJoin(contacts, eq(contacts.id, documents.contactId))
      .where(and(eq(documentTypes.code, "PURCHASE_INVOICE"), scope))
      .orderBy(desc(documents.documentDate)),
    db
      .select({
        documentId: documentLines.documentId,
        itemName: items.name,
        quantity: documentLines.quantity,
        unitPrice: documentLines.unitPrice,
        unitCost: documentLines.unitCost,
        lineTotal: documentLines.lineTotal,
        unitName: units.name,
        unitSymbol: units.symbol,
      })
      .from(documentLines)
      .innerJoin(documents, eq(documents.id, documentLines.documentId))
      .innerJoin(documentTypes, eq(documentTypes.id, documents.documentTypeId))
      .innerJoin(items, eq(items.id, documentLines.itemId))
      .leftJoin(units, eq(units.id, documentLines.unitId))
      .where(and(eq(documentTypes.code, "PURCHASE_INVOICE"), scope))
      .orderBy(documentLines.lineNo),
  ]);

  const linesByDoc = new Map<string, StockPurchaseItemRow[]>();
  for (const l of lineRows) {
    const arr = linesByDoc.get(l.documentId) ?? [];
    arr.push({
      itemName: l.itemName,
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      unitCost: l.unitCost,
      lineTotal: l.lineTotal,
      unitName: l.unitName,
      unitSymbol: l.unitSymbol,
    });
    linesByDoc.set(l.documentId, arr);
  }

  return docs.map((d) => ({ ...d, items: linesByDoc.get(d.id) ?? [] }));
  });
}

export async function listStockPurchasesPage(companyId?: string, request: HistoryRequest = {}) {
  const session = await getSession();
  requirePermission(session, "purchases", "view");
  const scope = and(await channelInScope(documents.saleType), await companyInPermissionScope(documents.companyId, session, "purchases"), companyId ? eq(documents.companyId, companyId) : undefined);
  return withReadSnapshot(async () => {
    const selected = await documentHistoryWindow(scope, "PURCHASE_INVOICE", request);
    const records = await listStockPurchases(companyId, selected.ids);
    const order = new Map(selected.ids.map((id, index) => [id, index]));
    records.sort((a,b) => order.get(a.id)! - order.get(b.id)!);
    return { records, info: selected.info, outstanding: Number(selected.outstanding) };
  });
}


export async function getStockPurchase(documentId: string) {
  const session = await getSession();
  requirePermission(session, "purchases", "view");

  const [doc] = await db
      .select({
        ...getTableColumns(documents),
        ...documentEditorColumns,
        allocatedAmount: sql<string>`coalesce((select sum(pa.amount) from payment_allocations pa where pa.invoice_document_id = ${documents.id}), 0)`,
        shippingExpenseAmount: sql<string>`coalesce((select sum(e.amount) from expenses e where e.document_id = ${documents.id} and e.status = 'posted'), 0)`,
      })
      .from(documents)
      .innerJoin(documentTypes, eq(documentTypes.id, documents.documentTypeId))
      .where(and(eq(documents.id, documentId), eq(documents.status, "posted"), eq(documentTypes.code, "PURCHASE_INVOICE"), await companyInPermissionScope(documents.companyId, session, "purchases")))
      .limit(1);
  if (!doc) return null;

  const settlementType: SettlementType | null = doc.bankAccountId ? "account" : doc.cashAccountId ? "cash" : doc.linkedChequeId ? "cheque" : null;
  const goodsTotal = round1(Number(doc.grandTotal) - Number(doc.shippingTotal));
  const ownSettlementAmount = purchaseSettlementAmount(
    Number(doc.paidAmount),
    Number(doc.shippingExpenseAmount),
    Number(doc.allocatedAmount),
  );
  const ownPaidMode = purchasePaidMode(ownSettlementAmount, goodsTotal);

  return {
    id: doc.id,
    _revision: doc._revision,
    companyId: doc.companyId,
    contactId: doc.contactId,
    documentDate: doc.documentDate,
    discountTotal: doc.discountTotal,
    taxTotal: doc.taxTotal,
    taxId: doc.taxId,
    shippingTotal: doc.shippingTotal,
    isPaid: doc.isPaid,
    paidAmount: doc.paidAmount,
    purchasePaidMode: ownPaidMode,
    purchaseSettlementAmount: String(ownSettlementAmount),
    allocatedAmount: doc.allocatedAmount,
    shippingExpenseAmount: doc.shippingExpenseAmount,
    legacyUntrackedSettlement: ownSettlementAmount > 0 && !settlementType,
    bankAccountId: doc.bankAccountId,
    cashAccountId: doc.cashAccountId,
    chequeId: doc.linkedChequeId,
    settlementType,
    // Every line of a purchase carries the same location — it's a header field on
    // the form — so the first line speaks for the document.
    locationId: doc.editorLines[0]?.locationId ?? "",
    lines: doc.editorLines.map((l) => ({
      itemId: l.itemId ?? "",
      unitId: l.unitId ?? "",
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      unitCost: l.unitCost ?? "",
    })),
  };
}

// Cheques available to settle a purchase: unlinked everywhere, plus (when
// editing) the one already linked to this purchase. Kept as an action because
// StockPurchaseManager re-fetches it from the browser.
export async function listChequesForPurchases(currentDocumentId?: string) {
  return getAvailableCheques(currentDocumentId);
}

interface PurchaseLineInput {
  itemId: string;
  itemName: string;
  unitId: string;
  unitName: string;
  quantity: string;
  unitPrice: string;
  unitCost: string;
}

type PurchaseTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Resolve each line's item and unit inside the transaction — a typed-but-unpicked
// name creates the record on the fly (see resolve-refs.ts).
async function resolvePurchaseLineRows(
  tx: PurchaseTx,
  companyId: string,
  lines: PurchaseLineInput[],
  location: { locationId: string; locationName: string },
  tax: { taxable: boolean[]; lineTaxAmounts: number[]; taxTotal: number; taxInclusive: boolean },
  adjustment: { discountTotal: number; shippingTotal: number },
) {
  // One delivery arrives in one place, so the location is a header field and is
  // resolved once rather than per line — a typed name that did not match creates
  // the location, the same as the item and unit on each line.
  const locationId = await resolveLocationId(tx, location.locationId || null, location.locationName || null);
  const itemIds = await resolveItemIds(tx, lines.map((line) => ({ companyId, itemId: line.itemId || null, itemName: line.itemName || null })));
  const unitIds = await resolveUnitIds(tx, lines.map((line) => ({ unitId: line.unitId || null, unitName: line.unitName || null })));
  const baseQuantities = await resolveBaseQuantities(
    tx,
    lines.map((line, index) => ({
      itemId: itemIds[index] ?? null,
      unitId: unitIds[index] ?? null,
      quantity: Number(line.quantity),
    })),
    // Purchases record what physically arrived even when product setup is not
    // finished. A disconnected or not-yet-configured unit is provisionally 1:1;
    // assigning the base unit/rule later rebuilds every historical quantity.
    "assume-base",
  );
  const totalQuantity = lines.reduce((sum, line) => sum + Number(line.quantity), 0);
  const adjustmentPerUnit = perUnitShare(
    adjustment.shippingTotal - adjustment.discountTotal + (tax.taxInclusive ? 0 : tax.taxTotal),
    totalQuantity,
  );
  return lines.map((l, i) => {
    const quantity = Number(l.quantity);
    const unitPrice = Number(l.unitPrice) || 0;
    return {
      lineNo: i + 1,
      sortOrder: i,
      itemId: itemIds[i] ?? null,
      locationId,
      unitId: unitIds[i] ?? null,
      quantity: String(quantity),
      baseQuantity: String(baseQuantities[i]),
      unitPrice: String(unitPrice),
      unitCost: String(landedUnitCost(unitPrice, adjustmentPerUnit)),
      lineTotal: String(quantity * unitPrice),
      taxable: tax.taxable[i] ?? false,
      taxAmount: String(tax.lineTaxAmounts[i] ?? 0),
      stockMovement: 1,
    };
  });
}

function num(formData: FormData, key: string, fallback: string) {
  const v = String(formData.get(key) ?? "").trim();
  return v === "" ? fallback : v;
}

function opt(formData: FormData, key: string) {
  const v = String(formData.get(key) ?? "").trim();
  return v === "" ? null : v;
}

// The cash account a purchase's shipping is paid from: the company's
// marked-default cash account, or the first active one when none is marked.
// Null when the company has no cash account at all, which the caller reports
// as a clear error rather than recording an expense that was never paid.
async function shippingCashAccountId(companyId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: cashAccounts.id })
    .from(cashAccounts)
    .where(and(eq(cashAccounts.companyId, companyId), eq(cashAccounts.isActive, true)))
    .orderBy(desc(cashAccounts.isDefault))
    .limit(1);
  return row?.id ?? null;
}

// Freight is paid the moment the goods arrive, not added to what's owed to the
// supplier. This files it under the company's "Shipping" expense category,
// draws it from the default cash account, and links the expense back to the
// purchase (expenses.document_id) so an edit or delete of the purchase reverses
// it in the same transaction — without that link, changing the shipping on a
// saved purchase would leave two expenses for one delivery.
type ShippingExpenseArgs = {
  companyId: string;
  documentId: string;
  number: string;
  documentDate: string;
  shipping: string;
  cashAccountId: string;
  userId: string;
};

async function recordShippingExpense(tx: PurchaseTx, args: ShippingExpenseArgs) {
  const categoryId = (await resolveExpenseCategoryId(tx, args.companyId, null, "Shipping"))!;
  await tx.insert(expenses).values({
    companyId: args.companyId,
    expenseCategoryId: categoryId,
    saleType: sql`coalesce((SELECT sale_type FROM documents WHERE id=${args.documentId}::uuid),'counter')`,
    cashAccountId: args.cashAccountId,
    amount: args.shipping,
    expenseDate: args.documentDate,
    documentId: args.documentId,
    notes: `Shipping on ${args.number}`,
    createdBy: args.userId,
  });
  await adjustSettlementBalance(tx, "out", args.shipping, null, args.cashAccountId, null, 1, args.companyId);
}

export async function createStockPurchase(_prevState: ActionResult | undefined, formData: FormData): Promise<ActionResult & { id?: string }> {
  return guard("Couldn't create the purchase.", async () => {
  const session = await getLiveSession();

  const operationId = readOperationId(formData);
  const companyId = String(formData.get("companyId") ?? "");
  const documentDate = String(formData.get("documentDate") ?? "");
  const saleType = await resolveChannel(formData.get("saleType"));
  if (!companyId) return { error: "Company is required." };
  if (!documentDate) return { error: "Document date is required." };
  // Scoped to the submitted company: membership + purchases.create there, so a
  // permission held in another company, or a company access revoked since the
  // form was filled, is refused rather than written into.
  requirePermission(session, "purchases", "create", { companyId });

  let lines: PurchaseLineInput[];
  try {
    lines = JSON.parse(String(formData.get("linesJson") ?? "[]"));
  } catch (e) {
    return { error: describeDbError(e, "Invalid line items.") };
  }
  const locationId = String(formData.get("locationId") ?? "");
  const locationName = String(formData.get("locationName") ?? "").trim();

  // --- document_types: use an existing row, or create a new one from the
  // form's Document Type fields ---
  const documentTypeMode = String(formData.get("documentTypeMode") ?? "existing");
  let documentType: typeof documentTypes.$inferSelect;

  if (documentTypeMode === "new") {
    const code = String(formData.get("dtCode") ?? "");
    const name = String(formData.get("dtName") ?? "").trim();
    const series = String(formData.get("dtSeries") ?? "");
    if (!code) return { error: "Document type code is required." };
    if (!name) return { error: "Document type name is required." };
    if (!series) return { error: "Document type series is required." };

    const positiveStockRaw = String(formData.get("dtPositiveStock") ?? "");
    try {
      [documentType] = await db
        .insert(documentTypes)
        .values({
          companyId,
          code: code as (typeof documentTypes.$inferInsert)["code"],
          name,
          series: series as (typeof documentTypes.$inferInsert)["series"],
          affectsInventory: formData.get("dtAffectsInventory") === "on",
          affectsAccounting: formData.get("dtAffectsAccounting") === "on",
          affectsReceivable: formData.get("dtAffectsReceivable") === "on",
          affectsPayable: formData.get("dtAffectsPayable") === "on",
          positiveStock: positiveStockRaw === "" ? null : positiveStockRaw === "true",
          active: formData.get("dtActive") === "on",
        })
        .returning();
    } catch (e) {
      return { error: describeDbError(e, "Can't create document type — code or series already in use.") };
    }
  } else {
    const documentTypeId = Number(formData.get("documentTypeId") ?? "");
    if (!documentTypeId) return { error: "Document type is required." };
    const [existing] = await db.select().from(documentTypes).where(eq(documentTypes.id, documentTypeId)).limit(1);
    if (!existing) return { error: "Selected document type not found." };
    documentType = existing;
  }

  // A purchase invoice is goods arriving, so a line means nothing without a
  // quantity. A document type that books no payable is the rate-recording kind
  // (product edit's stock receipt), where "this is what it costs now" is a
  // complete statement on its own — those keep priced lines with no quantity,
  // which is what puts the price in rate_list without moving stock.
  const ratesOnly = !documentType.affectsPayable;
  const enteredLines = itemBearingLines(lines);
  const validLines = enteredLines.filter(
    (l) => (l.itemId || l.itemName?.trim()) && (Number(l.quantity) > 0 || (ratesOnly && Number(l.unitPrice) > 0)),
  );
  if (validLines.length === 0) return { error: "Add at least one item." };
  // Goods arrive somewhere. Left blank the line books stock that is on hand but
  // nowhere, which the Stock page can only show as Unassigned and nobody can go
  // and count. A document with no quantity on any line moves nothing, so it
  // needs no location.
  const movesStock = validLines.some((l) => Number(l.quantity) > 0);
  if (movesStock && !locationId && !locationName) return { error: "Pick the location the goods arrived at." };
  if (movesStock && locationId) requirePermission(session, "purchases", "create", { companyId, warehouseId: locationId });

  // --- documents: every user-facing header field ---
  const contactId = opt(formData, "contactId");
  const contactName = opt(formData, "contactName");
  if (!contactId && !contactName) return { error: "Supplier is required." };
  const discountTotal = num(formData, "discountTotal", "0");
  const shippingTotal = num(formData, "shippingTotal", "0");
  const financialError = financialDocumentError(
    enteredLines,
    [
      { label: "Discount", value: discountTotal },
      { label: "Shipping", value: shippingTotal },
    ],
    { allowZeroQuantity: ratesOnly },
  );
  if (financialError) return { error: financialError };
  const manualNumber = opt(formData, "number");
  // A document type that doesn't touch the payable ledger has no paid/unpaid
  // state to be in: nothing is owed either way, so there is nothing to settle.
  // That's what separates a stock receipt (goods and a rate, no money) from a
  // purchase invoice, and it's read off the type rather than asked for again.
  const paidMode = (documentType.affectsPayable ? String(formData.get("isPaid") ?? "no") : "no") as PurchasePaidMode;
  const settlementType = String(formData.get("settlementType") ?? "") as SettlementType;

  const subtotal = round1(validLines.reduce((sum, l) => sum + Number(l.quantity) * (Number(l.unitPrice) || 0), 0));
  let tax;
  try {
    tax = await resolveDocumentTax(
      companyId,
      opt(formData, "taxId"),
      validLines.map((line) => ({ itemId: line.itemId || null, lineTotal: Number(line.quantity) * (Number(line.unitPrice) || 0) })),
      Number(discountTotal),
      Number(shippingTotal),
    );
  } catch (error) {
    if (error instanceof TaxConfigurationError) return { error: error.message };
    throw error;
  }
  const taxTotal = String(tax.taxTotal);
  const grandTotal = tax.grandTotal;

  // Freight is paid the moment the goods arrive (recordShippingExpense below),
  // so what the supplier is owed is the total minus the shipping.
  const shippingAmount = round1(Number(shippingTotal) || 0);
  const goodsTotal = round1(grandTotal - shippingAmount);
  const enteredPaidAmount = Number(formData.get("paidAmount") ?? 0);
  if (!Number.isFinite(enteredPaidAmount) || enteredPaidAmount < 0) return { error: "Amount paid must be zero or more." };
  const purchasePaidAmount = requestedPurchaseSettlement(paidMode, enteredPaidAmount, goodsTotal);
  if (paidMode === "partial" && (purchasePaidAmount <= 0 || purchasePaidAmount >= goodsTotal)) {
    return { error: "A partial payment must be above zero and below the amount owed to the supplier." };
  }
  const hasPurchasePayment = purchasePaidAmount > 0;
  const bankAccountId = hasPurchasePayment && settlementType === "account" ? opt(formData, "bankAccountId") : null;
  const cashAccountId = hasPurchasePayment && settlementType === "cash" ? opt(formData, "cashAccountId") : null;
  const chequeId = hasPurchasePayment && settlementType === "cheque" ? opt(formData, "chequeId") : null;
  if (hasPurchasePayment && !bankAccountId && !cashAccountId && !chequeId) return { error: "Select an account, cash account, or cheque." };
  const basePaidAmount = round1(shippingAmount + purchasePaidAmount);
  const isPaid = basePaidAmount >= grandTotal;
  // Read before the transaction: shippingCashAccountId uses the connection, not
  // the tx handle.
  const shippingCashId = shippingAmount > 0 ? await shippingCashAccountId(companyId) : null;
  if (shippingAmount > 0 && !shippingCashId) {
    return { error: "Shipping needs a cash account — add one for this company first." };
  }

  let createdNumber = "";
  let createdId = "";
  try {
    await db.transaction(async (tx) => {
      // First statement: claim the operation id, or abort as a duplicate.
      if (!(await claimOperation(tx, operationId))) throw new DuplicateOperationError();
      // Allocated inside the transaction so a failure gives the number back. A
      // manually entered number bypasses the counter entirely — the unique
      // constraint on (company, type, number) is what stops it colliding.
      const number = manualNumber ?? (await nextDocumentNumber(documentType.series, tx));
      createdNumber = number;
      const resolvedContactId = await resolveContactId(tx, companyId, contactId, contactName);
      const [doc] = await tx
        .insert(documents)
        .values({
          companyId,
          documentTypeId: documentType.id,
          number,
          status: "posted",
          documentDate,
          saleType,
          contactId: resolvedContactId,
          subtotal: String(subtotal),
          discountTotal,
          taxTotal,
          taxId: tax.taxId,
          taxRate: String(tax.taxRate),
          taxInclusive: tax.taxInclusive,
          shippingTotal,
          grandTotal: String(grandTotal),
          isPaid,
          // paid_amount combines the two sources created in this transaction:
          // freight paid as an expense and any amount paid at the purchase.
          // Later PAYMENT_MADE allocations add their own amount independently.
          paidAmount: String(basePaidAmount),
          bankAccountId,
          cashAccountId,
          createdBy: session.userId,
        })
        .returning();
      createdId = doc.id;

      const lineRows = await resolvePurchaseLineRows(tx, companyId, validLines, { locationId, locationName }, tax, {
        discountTotal: Number(discountTotal),
        shippingTotal: Number(shippingTotal),
      });
      const insertedLines = await tx
        .insert(documentLines)
        .values(
          lineRows.map((l) => ({
            ...l,
            companyId,
            documentId: doc.id,
          })),
        )
        .returning({ id: documentLines.id });

      // Purchases add stock — one +1 inventory movement per line, valued at
      // its own unit price. Not at documentLines.unitCost, which since
      // drizzle/0049 is the landed cost: moving stock in at a freight-inclusive
      // value would restate every stock figure the day this shipped, which is a
      // decision about the books, not a display change. A rate-only line
      // carries no quantity and gets no movement: a row of zero would be a
      // stock event that never happened.
      const stockRows = lineRows
        .map((l, i) => ({ l, lineId: insertedLines[i].id }))
        .filter(({ l }) => Number(l.quantity) > 0);
      if (documentType.affectsInventory && stockRows.length > 0) {
        await tx.insert(inventoryTransactions).values(
          stockRows.map(({ l, lineId }) => ({
            companyId,
            documentLineId: lineId,
            movement: 1,
            quantity: l.quantity,
            baseQuantity: l.baseQuantity,
            unitCost: String(Number(l.unitPrice) * Number(l.quantity) / Number(l.baseQuantity)),
            totalCost: l.lineTotal,
          })),
        );
      }

      await tx.insert(documentNumberLedger).values({
        companyId,
        documentTypeId: documentType.id,
        number,
        documentId: doc.id,
      });

      // The supplier ledger contains only what remains after money paid at this
      // purchase. Freight never enters it: freight is the linked expense below.
      // Later PAYMENT_MADE documents carry their own debit and allocate against
      // this credit, so their money is not folded into the purchase settlement.
      //
      // Either way the credit/settlement is the goods portion only: the
      // shipping has already left the building, as the expense below.
      let isCounter = isCounterContact(contactName);
      if (!isCounter && resolvedContactId) {
        const [c] = await tx.select({ displayName: contacts.displayName }).from(contacts).where(eq(contacts.id, resolvedContactId)).limit(1);
        if (isCounterContact(c?.displayName)) isCounter = true;
      }
      if (!isCounter && documentType.affectsPayable) {
        const goodsAmount = Math.max(0, Number(grandTotal) - Number(shippingAmount));
        if (goodsAmount > 0) {
          await tx.insert(ledgerEntries).values({ companyId, documentId: doc.id, credit: String(goodsAmount) });
        }
        if (purchasePaidAmount > 0) {
          await tx.insert(ledgerEntries).values({ companyId, documentId: doc.id, debit: String(purchasePaidAmount) });
        }
      }
      if (hasPurchasePayment) {
        if (chequeId) {
          await linkCheque(tx, chequeId, doc.id, "out", companyId);
        }
        await adjustSettlementBalance(tx, "out", String(purchasePaidAmount), bankAccountId, cashAccountId, chequeId, 1, companyId);
      }

      // The freight expense, linked back to this purchase so a later edit or
      // delete reverses it in the same transaction. Written after the document
      // exists (it needs the id) but inside the transaction, so a rollback
      // undoes the expense with the purchase.
      if (shippingAmount > 0) {
        await recordShippingExpense(tx, {
          companyId,
          documentId: doc.id,
          number,
          documentDate,
          shipping: String(shippingAmount),
          cashAccountId: shippingCashId!,
          userId: session.userId,
        });
      }

      // A supplier we have paid ahead of has an advance standing on the account.
      // This bill is something for it to settle against, so the queue is walked
      // again now rather than leaving a new bill reading "outstanding" beside a
      // payment with nowhere to go.
      await recomputeParty(tx, companyId, resolvedContactId);
    });
  } catch (e) {
    if (e instanceof DuplicateOperationError) return { error: e.message };
    if (e instanceof ChequeUnavailableError) return { error: e.message };
    if (e instanceof SettlementScopeError) return { error: e.message };
    if (e instanceof MissingUnitConversionError) return { error: e.message };
    return { error: describeDbError(e, "Can't create — document number already in use for this company/type.") };
  }

  // A purchase can create items and contacts on the fly (resolve-refs.ts), and it
  // always moves stock and touches the payable ledger — so the cached option lists
  // and every page reading them are stale, not just the purchase list. Without the
  // stock/products lines, deleting a purchase reversed the movement in the
  // database while the Stock page kept showing the old quantity.
  await invalidateLookups(CACHE.documentTypes, CACHE.cheques, CACHE.items, CACHE.contacts, CACHE.expenseCategories);
  await invalidateReads(...READS);
  revalidatePath("/purchases/stock");
  revalidatePath("/inventory/stock");
  revalidatePath("/inventory/products");
  revalidatePath("/ledger");
  revalidatePath("/expenses");
  revalidatePath("/dashboard");
  await recordAudit({ action: "create", entity: "purchase", entityId: createdId, summary: createdNumber, companyId, detail: `Total ${grandTotal}` });
  return { success: true, id: createdId };
  });
}

export async function updateStockPurchase(
  documentId: string,
  _prevState: ActionResult | undefined,
  formData: FormData,
): Promise<ActionResult> {
  return guard("Couldn't save the purchase.", async () => {
  const session = await getLiveSession();

  const companyId = String(formData.get("companyId") ?? "");
  const documentDate = String(formData.get("documentDate") ?? "");
  const saleType = await resolveChannel(formData.get("saleType"), documentId);
  if (!companyId) return { error: "Company is required." };
  if (!documentDate) return { error: "Document date is required." };
  // Scoped to the submitted company; the record itself is also read scoped below.
  requirePermission(session, "purchases", "edit", { companyId });

  let lines: PurchaseLineInput[];
  try {
    lines = JSON.parse(String(formData.get("linesJson") ?? "[]"));
  } catch (e) {
    return { error: describeDbError(e, "Invalid line items.") };
  }
  const validLines = itemBearingLines(lines);
  if (validLines.length === 0) return { error: "Add at least one item." };
  // Purchased goods arrive somewhere. Left blank the line books stock that is
  // on hand but nowhere, which the Stock page can only show as Unassigned and
  // nobody can go and count.
  // Purchased goods arrive somewhere. Left blank the purchase books stock that is
  // on hand but nowhere, which the Stock page can only show as Unassigned and
  // nobody can go and count.
  const locationId = String(formData.get("locationId") ?? "");
  const locationName = String(formData.get("locationName") ?? "").trim();
  if (!locationId && !locationName) return { error: "Pick the location the goods arrived at." };
  if (locationId) requirePermission(session, "purchases", "edit", { companyId, warehouseId: locationId });

  const contactId = opt(formData, "contactId");
  const contactName = opt(formData, "contactName");
  if (!contactId && !contactName) return { error: "Supplier is required." };
  const discountTotal = num(formData, "discountTotal", "0");
  const shippingTotal = num(formData, "shippingTotal", "0");
  const financialError = financialDocumentError(
    validLines,
    [
      { label: "Discount", value: discountTotal },
      { label: "Shipping", value: shippingTotal },
    ],
  );
  if (financialError) return { error: financialError };

  const subtotal = round1(validLines.reduce((sum, l) => sum + Number(l.quantity) * (Number(l.unitPrice) || 0), 0));
  let tax;
  try {
    tax = await resolveDocumentTax(
      companyId,
      opt(formData, "taxId"),
      validLines.map((line) => ({ itemId: line.itemId || null, lineTotal: Number(line.quantity) * (Number(line.unitPrice) || 0) })),
      Number(discountTotal),
      Number(shippingTotal),
    );
  } catch (error) {
    if (error instanceof TaxConfigurationError) return { error: error.message };
    throw error;
  }
  const taxTotal = String(tax.taxTotal);
  const grandTotal = tax.grandTotal;

  // Freight is paid on arrival (recordShippingExpense below), so the supplier's
  // payable is the total minus the shipping — the same split as create.
  const shippingAmount = round1(Number(shippingTotal) || 0);
  const goodsTotal = round1(grandTotal - shippingAmount);
  // Read before the transaction: shippingCashAccountId uses the connection, not
  // the tx handle.
  const shippingCashId = shippingAmount > 0 ? await shippingCashAccountId(companyId) : null;
  if (shippingAmount > 0 && !shippingCashId) {
    return { error: "Shipping needs a cash account — add one for this company first." };
  }

  // Read scoped: a guessed id must never resolve to a document in a company
  // the user can't act on — outside the scope it simply doesn't exist.
  const [existingDoc] = await db
    .select({
      number: documents.number,
      companyId: documents.companyId,
      documentTypeId: documents.documentTypeId,
      contactId: documents.contactId,
      documentDate: documents.documentDate,
      isPaid: documents.isPaid,
      grandTotal: documents.grandTotal,
      bankAccountId: documents.bankAccountId,
      cashAccountId: documents.cashAccountId,
    })
    .from(documents)
    .innerJoin(documentTypes, eq(documentTypes.id, documents.documentTypeId))
    .where(and(eq(documents.id, documentId), eq(documents.status, "posted"), eq(documentTypes.code, "PURCHASE_INVOICE"), await companyInScope(documents.companyId)))
    .limit(1);
  if (!existingDoc) return { error: "Purchase not found." };
  // Allocated payments no longer block the edit. They are released inside the
  // transaction and FIFO is rebuilt for the supplier afterwards, so an edit moves
  // the allocations rather than requiring them to be unpicked by hand first.
  //
  // The one case that needs a decision is an edit that leaves less room than is
  // already settled: the excess has to go somewhere, and where it goes is the
  // supplier's next outstanding bill. The caller lists the affected payments
  // (previewLedgerRowEdit) and sends `confirmAllocations` back.
  const [allocated] = await db
    .select({ amount: sql<string>`coalesce(sum(${paymentAllocations.amount}), 0)` })
    .from(paymentAllocations)
    .where(eq(paymentAllocations.invoiceDocumentId, documentId));
  const allocatedAmount = Number(allocated?.amount ?? 0);
  if (existingDoc.companyId !== companyId) return { error: "A posted purchase can't be moved to another company. Delete it and enter it in the correct company." };
  const [documentType] = await db.select().from(documentTypes).where(eq(documentTypes.id, existingDoc.documentTypeId)).limit(1);

  // This control describes only money paid from inside the purchase form.
  // Standalone PAYMENT_MADE allocations are released and rebuilt below, never
  // converted into (or reversed as) purchase-owned money.
  const settlementTypeRaw = String(formData.get("settlementType") ?? "");
  const settlementType = settlementTypeRaw as SettlementType;
  const submittedPaidMode = (documentType?.affectsPayable ? String(formData.get("isPaid") ?? "no") : "no") as PurchasePaidMode;
  // A form opened on the previous UI called externally-paid purchases "legacy".
  // Interpret that stale sentinel from the actual allocation source, not as a
  // new purchase-owned payment, so an open dialog cannot move the Payment away.
  const paidMode: PurchasePaidMode = settlementTypeRaw === "legacy" && allocatedAmount > 0 ? "no" : submittedPaidMode;
  const enteredPaidAmount = Number(formData.get("paidAmount") ?? 0);
  if (!Number.isFinite(enteredPaidAmount) || enteredPaidAmount < 0) return { error: "Amount paid must be zero or more." };
  const purchasePaidAmount = requestedPurchaseSettlement(paidMode, enteredPaidAmount, goodsTotal);
  if (paidMode === "partial" && (purchasePaidAmount <= 0 || purchasePaidAmount >= goodsTotal)) {
    return { error: "A partial payment must be above zero and below the amount owed to the supplier." };
  }
  // A historical purchase-owned payment with no target can remain untouched.
  // Externally allocated Payments are not legacy settlement; their amount is
  // represented by allocatedAmount and the UI initializes this control to No.
  const preserveLegacySettlement = purchasePaidAmount > 0 && settlementTypeRaw === "legacy" && allocatedAmount === 0;
  const hasPurchasePayment = purchasePaidAmount > 0;
  const bankAccountId = hasPurchasePayment && settlementType === "account" ? opt(formData, "bankAccountId") : null;
  const cashAccountId = hasPurchasePayment && settlementType === "cash" ? opt(formData, "cashAccountId") : null;
  const chequeId = hasPurchasePayment && settlementType === "cheque" ? opt(formData, "chequeId") : null;
  if (hasPurchasePayment && !preserveLegacySettlement && !bankAccountId && !cashAccountId && !chequeId) return { error: "Select an account, cash account, or cheque." };
  const basePaidAmount = round1(shippingAmount + purchasePaidAmount);
  const isPaid = basePaidAmount >= grandTotal;
  // How much room the payables queue will have for this bill after the save: a
  // purchase marked paid settles at its own counter and leaves the queue
  // altogether, an unpaid one offers the goods portion (the freight has already
  // gone out as an expense). Anything settled beyond that has to be released.
  const settleableAfterSave = Math.max(0, round1(grandTotal - basePaidAmount));
  const releasedByEdit = Number((allocatedAmount - settleableAfterSave).toFixed(2));
  if (releasedByEdit > 0 && String(formData.get("confirmAllocations") ?? "") !== "1") {
    return {
      needsConfirmation: true,
      error: `This purchase already has ${allocatedAmount.toFixed(2)} settled against it, and the new total leaves room for less. Confirm the change to release ${releasedByEdit.toFixed(2)} to the supplier's next outstanding bill.`,
    };
  }
  let vanishedDuringSave = false;
  let invalidLegacySettlement = false;
  let previousPurchasePaidAmount = 0;

  try {
    await db.transaction(async (tx) => {
    const [lockedDoc] = await tx
      .select({
        isPaid: documents.isPaid,
        grandTotal: documents.grandTotal,
        paidAmount: documents.paidAmount,
        bankAccountId: documents.bankAccountId,
        cashAccountId: documents.cashAccountId,
      })
      .from(documents)
      .where(and(eq(documents.id, documentId), eq(documents.companyId, companyId), eq(documents.status, "posted")))
      .limit(1)
      .for("update");
    if (!lockedDoc) {
      vanishedDuringSave = true;
      return;
    }
    const [existingCheque] = await tx
      .select({ id: chequeRegister.id })
      .from(chequeRegister)
      .where(eq(chequeRegister.documentId, documentId))
      .limit(1)
      .for("update");
    const hadRecordedSettlement = hasRecordedPurchaseSettlement({
      bankAccountId: lockedDoc.bankAccountId,
      cashAccountId: lockedDoc.cashAccountId,
      chequeId: existingCheque?.id ?? null,
    });
    // Accept the sentinel only for a genuinely old paid purchase with no target.
    // A forged request cannot erase a real movement without reversing it.
    if (preserveLegacySettlement && (!lockedDoc.isPaid || hadRecordedSettlement)) {
      invalidLegacySettlement = true;
      return;
    }
    // Hand back the allocated payments before paid_amount is rewritten below.
    // Unlike the sales side this update *sets* paid_amount rather than adding to
    // it, so leaving the allocations in place would leave payment_allocations rows
    // pointing at money the new paid_amount no longer accounts for. The recompute
    // at the end of the transaction puts back whatever still fits.
    const releasedAllocations = await releaseInvoiceAllocations(tx, [documentId]);
    // The freight expense from this purchase's last save, if any. A merge can
    // leave several (the losers' expenses travel to the survivor), so every
    // linked row is reversed and dropped, and one new expense is written for
    // the current shipping figure below.
    const linkedExpenses = await tx
      .select({ amount: expenses.amount, cashAccountId: expenses.cashAccountId })
      .from(expenses)
      .where(eq(expenses.documentId, documentId));
    const oldShippingPaid = round1(linkedExpenses.reduce((sum, e) => sum + Number(e.amount), 0));
    // paid_amount also included the allocations just released and the freight
    // expense. The remainder alone came from this purchase's own settlement
    // account and is the only amount this edit may reverse.
    const oldPurchasePaid = purchaseSettlementAmount(
      Number(lockedDoc.paidAmount),
      oldShippingPaid,
      releasedAllocations.released,
    );
    previousPurchasePaidAmount = oldPurchasePaid;

    // Reverse the old settlement (if it was paid) before applying the new
    // one — handles amount changes and paid/unpaid flips in one pass.
    if (oldPurchasePaid > 0 && hadRecordedSettlement) {
      await adjustSettlementBalance(
        tx,
        "out",
        String(oldPurchasePaid),
        lockedDoc.bankAccountId,
        lockedDoc.cashAccountId,
        existingCheque?.id ?? null,
        -1,
        companyId,
      );
      if (existingCheque) {
        await tx.update(chequeRegister).set({ documentId: null, status: UNSPENT_CHEQUE_STATUS }).where(eq(chequeRegister.id, existingCheque.id));
      }
    }
    // And the freight payments themselves, before the new state is written.
    await adjustSettlementBalancesBatch(
      tx,
      linkedExpenses.map((expense) => ({
        direction: "out",
        amount: expense.amount,
        bankAccountId: null,
        cashAccountId: expense.cashAccountId,
        chequeId: null,
        sign: -1,
        companyId,
      })),
    );
    await tx.delete(expenses).where(eq(expenses.documentId, documentId));

    const resolvedContactId = await resolveContactId(tx, companyId, contactId, contactName);
    await tx
      .update(documents)
      .set({
        saleType,
        companyId,
        status: "posted",
        documentDate,
        contactId: resolvedContactId,
        subtotal: String(subtotal),
        discountTotal,
        taxTotal,
        taxId: tax.taxId,
        taxRate: String(tax.taxRate),
        taxInclusive: tax.taxInclusive,
        shippingTotal,
        grandTotal: String(grandTotal),
        isPaid,
        // Unpaid with freight: the shipping has already left as the expense, so
        // that's what the purchase shows as paid — the partial-paid state.
        paidAmount: String(basePaidAmount),
        bankAccountId,
        cashAccountId,
        updatedAt: new Date(),
      })
      .where(eq(documents.id, documentId));

    if (hasPurchasePayment && !preserveLegacySettlement) {
      if (chequeId) {
        await linkCheque(tx, chequeId, documentId, "out", companyId);
      }
      // The goods portion only — the shipping is covered by the expense below.
      await adjustSettlementBalance(tx, "out", String(purchasePaidAmount), bankAccountId, cashAccountId, chequeId, 1, companyId);
    }

    // inventory_transactions.document_line_id is ON DELETE RESTRICT, so old
    // movements must go before the lines they point at can be replaced.
    const oldLines = await tx
      .select({ id: documentLines.id, itemId: documentLines.itemId, unitId: documentLines.unitId })
      .from(documentLines)
      .where(eq(documentLines.documentId, documentId));
    if (oldLines.length > 0) {
      await tx.delete(inventoryTransactions).where(
        inArray(inventoryTransactions.documentLineId, oldLines.map((l) => l.id)),
      );
    }
    await tx.delete(documentLines).where(eq(documentLines.documentId, documentId));
    const lineRows = await resolvePurchaseLineRows(tx, companyId, validLines, { locationId, locationName }, tax, {
      discountTotal: Number(discountTotal),
      shippingTotal: Number(shippingTotal),
    });
    const insertedLines = await tx
      .insert(documentLines)
      .values(
        lineRows.map((l) => ({
          ...l,
          companyId,
          documentId,
        })),
      )
      .returning({ id: documentLines.id });

    if (documentType?.affectsInventory) {
      await tx.insert(inventoryTransactions).values(
        lineRows.map((l, i) => ({
          companyId,
          documentLineId: insertedLines[i].id,
          movement: 1,
          quantity: l.quantity,
          baseQuantity: l.baseQuantity,
          unitCost: String(Number(l.unitPrice) * Number(l.quantity) / Number(l.baseQuantity)),
          totalCost: l.lineTotal,
        })),
      );
    }

    // Re-sync only the supplier amount left after the purchase's own payment.
    // Freight is never in this ledger row, and later PAYMENT_MADE documents keep
    // their own debit rows and allocations.
    await tx.delete(ledgerEntries).where(eq(ledgerEntries.documentId, documentId));
    let isCounter = isCounterContact(contactName);
    if (!isCounter && resolvedContactId) {
      const [c] = await tx.select({ displayName: contacts.displayName }).from(contacts).where(eq(contacts.id, resolvedContactId)).limit(1);
      if (isCounterContact(c?.displayName)) isCounter = true;
    }
    if (!isCounter && documentType?.affectsPayable) {
      const goodsAmount = Math.max(0, Number(grandTotal) - Number(shippingAmount));
      if (goodsAmount > 0) {
        await tx.insert(ledgerEntries).values({ companyId, documentId, credit: String(goodsAmount) });
      }
      if (purchasePaidAmount > 0) {
        await tx.insert(ledgerEntries).values({ companyId, documentId, debit: String(purchasePaidAmount) });
      }
    }

    // Re-write the freight expense for the current shipping figure — the old
    // one was reversed and dropped above. Skipped when shipping is now zero.
    if (shippingAmount > 0) {
      await recordShippingExpense(tx, {
        companyId,
        documentId,
        number: existingDoc.number,
        documentDate,
        shipping: String(shippingAmount),
        cashAccountId: shippingCashId!,
        userId: session.userId,
      });
    }

    // Rebuild the payables queue for this supplier from the oldest bill forward.
    // The edit may have changed this bill's amount or its date, either of which
    // moves its position, so the payments are walked again rather than patched.
    await recomputeParty(tx, companyId, resolvedContactId);
    // Moved to a different supplier: the one it left has a bill fewer, so its
    // payments need re-walking too.
    if (existingDoc.contactId && existingDoc.contactId !== resolvedContactId) {
      await recomputeParty(tx, existingDoc.companyId, existingDoc.contactId);
    }
    });
  } catch (error) {
    if (error instanceof MissingUnitConversionError) return { error: error.message };
    throw error;
  }
  if (invalidLegacySettlement) return { error: "Select the account, cash account, or cheque that paid this purchase." };
  if (vanishedDuringSave) return { error: "Purchase not found — it may already have been deleted." };

  // A purchase can create items and contacts on the fly (resolve-refs.ts), and it
  // always moves stock and touches the payable ledger — so the cached option lists
  // and every page reading them are stale, not just the purchase list. Without the
  // stock/products lines, deleting a purchase reversed the movement in the
  // database while the Stock page kept showing the old quantity.
  await invalidateLookups(CACHE.documentTypes, CACHE.cheques, CACHE.items, CACHE.contacts, CACHE.expenseCategories);
  await invalidateReads(...READS);
  revalidatePath("/purchases/stock");
  revalidatePath("/inventory/stock");
  revalidatePath("/inventory/products");
  revalidatePath("/ledger");
  revalidatePath("/expenses");
  await recordAudit({
    action: "update",
    entity: "purchase",
    entityId: documentId,
    summary: existingDoc.number,
    companyId,
    detail: changeSummary([
      ["Total", existingDoc.grandTotal, grandTotal.toFixed(2)],
      ["Date", existingDoc.documentDate, documentDate],
      ["Paid in purchase", previousPurchasePaidAmount.toFixed(2), purchasePaidAmount.toFixed(2)],
      ["Supplier", existingDoc.contactId, contactId || contactName],
    ]) || `Total ${grandTotal}`,
  });
  return { success: true };
  });
}

export async function deleteStockPurchase(_prevState: ActionResult | undefined, formData: FormData): Promise<ActionResult> {
  return guard("Couldn't permanently delete the purchase.", async () => {
  const session = await getLiveSession();
  // Permanent deletion is system administration, not a company-scoped role
  // operation. A company Admin assignment must not be enough to erase history.
  requireGlobalPermission(session, "purchases", "delete");

  const documentId = String(formData.get("documentId") ?? "");

  // Read scoped: even a system administrator cannot use a guessed id to reach a
  // company outside their current access scope.
  const [existingDoc] = await db
    .select({
      number: documents.number,
      companyId: documents.companyId,
      contactId: documents.contactId,
      isPaid: documents.isPaid,
      grandTotal: documents.grandTotal,
      bankAccountId: documents.bankAccountId,
      cashAccountId: documents.cashAccountId,
    })
    .from(documents)
    .innerJoin(documentTypes, eq(documentTypes.id, documents.documentTypeId))
    .where(and(eq(documents.id, documentId), eq(documents.status, "posted"), eq(documentTypes.code, "PURCHASE_INVOICE"), await companyInScope(documents.companyId)))
    .limit(1);
  if (!existingDoc) return { error: "Purchase not found." };
  // Allocated payments are released and re-walked rather than blocking the
  // deletion — see the same change in updateStockPurchase. The confirmation is
  // required because the payments move to other bills, which is not something to
  // do behind the user's back.
  const [allocated] = await db
    .select({ amount: sql<string>`coalesce(sum(${paymentAllocations.amount}), 0)` })
    .from(paymentAllocations)
    .where(eq(paymentAllocations.invoiceDocumentId, documentId));
  const allocatedAmount = Number(allocated?.amount ?? 0);
  if (allocatedAmount > 0 && String(formData.get("confirmAllocations") ?? "") !== "1") {
    return { needsConfirmation: true, error: `This purchase has ${allocatedAmount.toFixed(2)} of payments settled against it. Confirm permanent deletion to release them to the supplier's other outstanding bills.` };
  }
  let vanishedDuringDelete = false;

  try {
    await db.transaction(async (tx) => {
      const [lockedDoc] = await tx
        .select({
          paidAmount: documents.paidAmount,
          bankAccountId: documents.bankAccountId,
          cashAccountId: documents.cashAccountId,
        })
        .from(documents)
        .where(and(eq(documents.id, documentId), eq(documents.companyId, existingDoc.companyId), eq(documents.status, "posted")))
        .limit(1)
        .for("update");
      if (!lockedDoc) {
        vanishedDuringDelete = true;
        return;
      }
      const [existingCheque] = await tx
        .select({ id: chequeRegister.id })
        .from(chequeRegister)
        .where(eq(chequeRegister.documentId, documentId))
        .limit(1)
        .for("update");
      const hadRecordedSettlement = hasRecordedPurchaseSettlement({
        bankAccountId: lockedDoc.bankAccountId,
        cashAccountId: lockedDoc.cashAccountId,
        chequeId: existingCheque?.id ?? null,
      });
      // The freight expense was paid from the cash account, so its settlement
      // has to be reversed before the document goes. The cascade on
      // expenses.document_id would delete the rows by itself, but a paid expense
      // silently vanishing is exactly what this reversal is for — the account
      // balance must move back with it.
      const linkedExpenses = await tx
        .select({ amount: expenses.amount, cashAccountId: expenses.cashAccountId })
        .from(expenses)
        .where(eq(expenses.documentId, documentId));
      const oldShippingPaid = round1(linkedExpenses.reduce((sum, e) => sum + Number(e.amount), 0));
      // Give the allocated payments back before the settlement reversal below.
      // payment_allocations.invoice_document_id is ON DELETE RESTRICT. The
      // payment documents are independent records: release and reallocate them,
      // then erase only this purchase.
      const releasedAllocations = await releaseInvoiceAllocations(tx, [documentId]);
      const oldPurchasePaid = purchaseSettlementAmount(
        Number(lockedDoc.paidAmount),
        oldShippingPaid,
        releasedAllocations.released,
      );
      // Reverse only money paid inside the purchase. Standalone PAYMENT_MADE
      // documents survive this deletion and are reallocated below.
      if (oldPurchasePaid > 0 && hadRecordedSettlement) {
        await adjustSettlementBalance(
          tx,
          "out",
          String(oldPurchasePaid),
          lockedDoc.bankAccountId,
          lockedDoc.cashAccountId,
          existingCheque?.id ?? null,
          -1,
          existingDoc.companyId,
        );
      }
      await adjustSettlementBalancesBatch(
        tx,
        linkedExpenses.map((expense) => ({
          direction: "out",
          amount: expense.amount,
          bankAccountId: null,
          cashAccountId: expense.cashAccountId,
          chequeId: null,
          sign: -1,
          companyId: existingDoc.companyId,
        })),
      );
      await tx.delete(expenses).where(eq(expenses.documentId, documentId));
      // Unlinked regardless of the paid flag: cheque_register.document_id is ON
      // DELETE NO ACTION, so a cheque still pointing here fails the delete.
      if (existingCheque) {
        await tx.update(chequeRegister).set({ documentId: null, status: UNSPENT_CHEQUE_STATUS }).where(eq(chequeRegister.id, existingCheque.id));
      }
      // Hard deletion removes the original effects instead of appending reversal
      // rows. Inventory must go before document lines (their FK is RESTRICT), and
      // ledger rows before the document. Lines then cascade with the document.
      await tx.execute(sql`
        DELETE FROM inventory_transactions it
        USING document_lines dl
        WHERE it.document_line_id = dl.id
          AND dl.document_id = ${documentId}::uuid
      `);
      await tx.delete(ledgerEntries).where(eq(ledgerEntries.documentId, documentId));
      await tx.delete(documents).where(and(eq(documents.id, documentId), eq(documents.status, "posted")));
      // The bill has left the payables queue, so every payment made to this
      // supplier is walked again: what was sitting on this bill moves onto the
      // next outstanding one, and any surplus stands as an advance.
      await recomputeParty(tx, existingDoc.companyId, existingDoc.contactId);
    });
  } catch (e) {
    return { error: describeDbError(e, "Can't permanently delete — this purchase is still referenced elsewhere.") };
  }
  if (vanishedDuringDelete) return { error: "Purchase not found — it may already have been deleted." };

  // A purchase can create items and contacts on the fly (resolve-refs.ts), and it
  // always moves stock and touches the payable ledger — so the cached option lists
  // and every page reading them are stale, not just the purchase list.
  await invalidateLookups(CACHE.documentTypes, CACHE.cheques, CACHE.items, CACHE.contacts, CACHE.expenseCategories);
  await invalidateReads(...READS);
  revalidatePath("/purchases/stock");
  revalidatePath("/inventory/stock");
  revalidatePath("/inventory/products");
  revalidatePath("/ledger");
  revalidatePath("/expenses");
  await recordAudit({
    action: "delete",
    entity: "purchase",
    entityId: documentId,
    summary: existingDoc.number,
    companyId: existingDoc.companyId,
    detail: allocatedAmount > 0
      ? `Permanently deleted by system administrator; total ${existingDoc.grandTotal}; released ${allocatedAmount.toFixed(2)} of settled payments`
      : `Permanently deleted by system administrator; total ${existingDoc.grandTotal}`,
  });
  return { success: true };
  });
}

// --- Merge ---------------------------------------------------------------

// One delivery often gets entered as several purchases — a few items now, the
// rest when the remaining paperwork turns up, or the same note keyed twice.
// Merging gathers every line onto one invoice and drops the others, so the
// supplier ledger shows one payable for one delivery instead of four.

export interface PurchaseMergeCandidate {
  id: string;
  number: string;
  documentDate: string;
  companyId: string;
  company: string;
  // NULL when the purchase was entered with no supplier; two of those merge with
  // each other but not with a named one.
  contactId: string | null;
  supplier: string | null;
  grandTotal: string;
  shippingTotal: string;
  // How much of the shipping was actually paid — freight expense rows linked to
  // this purchase. Before the shipping-expense change, shipping sat inside the
  // payable with no expense, so this is what the merge dialog trusts over the
  // shippingTotal header.
  shippingPaid: number;
  isPaid: boolean;
  paidAmount: string;
  lines: number;
}

export async function listPurchaseMergeCandidates(): Promise<PurchaseMergeCandidate[]> {
  const session = await getSession();
  requirePermission(session, "purchases", "view");

  const rows = await db
    .select({
      id: documents.id,
      number: documents.number,
      documentDate: documents.documentDate,
      companyId: documents.companyId,
      company: companies.name,
      contactId: documents.contactId,
      supplier: contacts.displayName,
      grandTotal: documents.grandTotal,
      shippingTotal: documents.shippingTotal,
      shippingPaid: sql<number>`coalesce((select sum(${expenses.amount}) from ${expenses} where ${expenses.documentId} = ${documents.id}), 0)`,
      isPaid: documents.isPaid,
      paidAmount: documents.paidAmount,
      lines: sql<number>`(select count(*) from ${documentLines} dl where dl.document_id = ${documents.id})`,
    })
    .from(documents)
    .innerJoin(documentTypes, eq(documentTypes.id, documents.documentTypeId))
    .innerJoin(companies, eq(companies.id, documents.companyId))
    .leftJoin(contacts, eq(contacts.id, documents.contactId))
    .where(and(eq(documentTypes.code, "PURCHASE_INVOICE"), await companyInPermissionScope(documents.companyId, session, "purchases")))
    .orderBy(desc(documents.documentDate));

  return rows.map((r) => ({ ...r, lines: Number(r.lines), shippingPaid: Number(r.shippingPaid) }));
}

export async function mergeStockPurchases(
  _prevState: ActionResult | undefined,
  formData: FormData,
): Promise<{ error?: string; success?: boolean }> {
  return guard("Couldn't merge the purchases.", async () => {
  const session = await getLiveSession();
  // Rewrites one purchase and destroys the others, so it needs both. The read
  // below is scoped, so the merged set can only come from companies the user
  // can act on; the permission is then re-checked against the merged company.
  requirePermission(session, "purchases", "edit");
  requirePermission(session, "purchases", "delete");

  const survivorId = String(formData.get("survivorId") ?? "");
  let documentIds: string[];
  try {
    documentIds = JSON.parse(String(formData.get("documentIds") ?? "[]"));
  } catch (e) {
    return { error: describeDbError(e, "Nothing to merge.") };
  }

  if (documentIds.length < 2) return { error: "Pick at least two purchases to merge." };
  if (!survivorId || !documentIds.includes(survivorId)) return { error: "Pick which purchase number survives the merge." };

  const docs = await db
    .select({
      id: documents.id,
      number: documents.number,
      companyId: documents.companyId,
      contactId: documents.contactId,
      saleType: documents.saleType,
      discountTotal: documents.discountTotal,
      taxTotal: documents.taxTotal,
      shippingTotal: documents.shippingTotal,
      paidAmount: documents.paidAmount,
      isPaid: documents.isPaid,
    })
    .from(documents)
    .where(and(inArray(documents.id, documentIds), await companyInScope(documents.companyId)));
  if (docs.length !== documentIds.length) return { error: "One of these purchases no longer exists, or isn't in your company scope." };

  if (new Set(docs.map((document) => document.saleType ?? "counter")).size > 1) return { error: "Merge purchases from the same sales channel." };

  // How much of each purchase's shipping was actually paid: the freight expense
  // rows linked to it. A purchase saved before the shipping-expense change has
  // its shipping folded into the payable with no expense row, so that shipping
  // is still owed — the paid figure, not the shippingTotal header, is what
  // decides mergeability and what the survivor reports as paid.
  const expenseRows = await db
    .select({ documentId: expenses.documentId, total: sql<string>`coalesce(sum(${expenses.amount}), 0)` })
    .from(expenses)
    .where(inArray(expenses.documentId, documentIds))
    .groupBy(expenses.documentId);
  const shippingPaidByDoc = new Map(expenseRows.map((r) => [r.documentId, Number(r.total)]));

  // Books are per company and so is stock — the same rule mergeProducts follows.
  if (new Set(docs.map((d) => d.companyId)).size > 1) return { error: "These purchases belong to different companies — merge within one company." };
  // An invoice has one supplier, and an unpaid one is a payable against that
  // contact. Folding two suppliers together would move money owed from one to the
  // other with nothing recording that it happened.
  if (new Set(docs.map((d) => d.contactId ?? "")).size > 1) {
    return { error: "These purchases have different suppliers — merge one supplier at a time." };
  }
  // A settled purchase has already moved money out of an account, or is holding
  // a cheque. Unpicking that correctly is a different job from gathering lines,
  // so this refuses rather than guessing at it. Freight is the one exception:
  // the shipping expense is paid on arrival by design, so a purchase whose only
  // payment is its shipping can still merge — the expenses travel to the
  // survivor with the lines.
  if (docs.some((d) => d.isPaid || Number(d.paidAmount) > (shippingPaidByDoc.get(d.id) ?? 0))) {
    return { error: "One of these is paid beyond its shipping — merge purchases whose only payment is freight, or unsettle them first." };
  }

  const loserIds = documentIds.filter((id) => id !== survivorId);
  const companyId = docs[0].companyId;
  requirePermission(session, "purchases", "edit", { companyId });
  requirePermission(session, "purchases", "delete", { companyId });
  // The charges are per document, so the merged invoice carries their sum — the
  // shipping on two deliveries really was paid twice.
  const discountTotal = docs.reduce((sum, d) => sum + Number(d.discountTotal), 0);
  const taxTotal = docs.reduce((sum, d) => sum + Number(d.taxTotal), 0);
  const shippingTotal = docs.reduce((sum, d) => sum + Number(d.shippingTotal), 0);

  try {
    await db.transaction(async (tx) => {
      // inventory_transactions hang off document_lines, so repointing the lines
      // carries the stock movements with them untouched — on-hand and valuation
      // come out identical, just under one document.
      //
      // Renumbered on the way over: document_lines is UNIQUE(document_id, line_no)
      // and every invoice starts at 1.
      // One statement, not one per line. Renumbering used to loop an UPDATE per
      // moved line inside the transaction, and every statement in a transaction
      // is its own round trip to a database ~170ms away — merging four invoices
      // of thirty lines each was a hundred and twenty of them, twenty seconds of
      // pure waiting. row_number() does the numbering in the database instead.
      const [{ taken }] = await tx
        .select({ taken: sql<number>`count(*)::int` })
        .from(documentLines)
        .where(eq(documentLines.documentId, survivorId));

      await tx.execute(sql`
        UPDATE document_lines AS dl
        SET document_id = ${survivorId}::uuid,
            line_no     = ${taken} + renumbered.n,
            sort_order  = ${taken} + renumbered.n - 1
        FROM (
          SELECT id, row_number() OVER (ORDER BY document_id, line_no) AS n
          FROM document_lines
          WHERE document_id IN (${sql.join(loserIds.map((id) => sql`${id}::uuid`), sql`, `)})
        ) AS renumbered
        WHERE dl.id = renumbered.id
      `);

      // Totals come from what the survivor now holds rather than from adding up
      // the old headers, so they agree with the lines even if a header had drifted
      // away from them.
      const [totals] = await tx
        .select({ subtotal: sql<string>`coalesce(sum(${documentLines.lineTotal}), 0)` })
        .from(documentLines)
        .where(eq(documentLines.documentId, survivorId));
      const subtotal = Number(totals?.subtotal ?? 0);
      const grandTotal = round1(subtotal - discountTotal + taxTotal + shippingTotal);

      // The merged purchase stays unpaid, so what it shows as paid is the
      // freight actually paid — the sum of the expenses about to travel over.
      // Shipping that was never expensed (a pre-change purchase) stays owed with
      // the goods.
      const paidShipping = round1([...shippingPaidByDoc.values()].reduce((sum, v) => sum + v, 0));
      const goodsTotal = round1(grandTotal - paidShipping);
      await tx
        .update(documents)
        .set({
          subtotal: String(subtotal),
          discountTotal: String(discountTotal),
          taxTotal: String(taxTotal),
          shippingTotal: String(shippingTotal),
          grandTotal: String(grandTotal),
          paidAmount: String(paidShipping),
          updatedAt: new Date(),
        })
        .where(eq(documents.id, survivorId));

      // ledger_entries.document_id is ON DELETE NO ACTION, so the losers' payable
      // rows have to go before their documents can. The survivor's is rewritten
      // to the combined goods total — one delivery, one amount owed, freight
      // already paid separately.
      await tx.delete(ledgerEntries).where(inArray(ledgerEntries.documentId, documentIds));
      await tx.insert(ledgerEntries).values({ companyId, documentId: survivorId, credit: String(goodsTotal) });

      // The losers' freight expenses were paid the moment their goods arrived;
      // they now belong to the merged purchase. Done before the delete — the FK
      // is ON DELETE CASCADE, which would otherwise silently drop paid expenses.
      await tx.update(expenses).set({ documentId: survivorId }).where(inArray(expenses.documentId, loserIds));

      // The dropped numbers are never reissued: document_number_ledger.document_id
      // is ON DELETE SET NULL, so each row stays behind as a tombstone recording
      // that PI-0007 was once handed out.
      await tx.delete(documents).where(inArray(documents.id, loserIds));
    });
  } catch (e) {
    return { error: describeDbError(e, "Can't merge — one of these purchases is still referenced elsewhere.") };
  }

  // Same set of views a create or delete invalidates: the merge moves stock
  // between documents, rewrites a payable and re-points freight expenses.
  await invalidateLookups(CACHE.documentTypes, CACHE.cheques, CACHE.items, CACHE.contacts, CACHE.expenseCategories);
  await invalidateReads(...READS);
  revalidatePath("/purchases/stock");
  revalidatePath("/inventory/stock");
  revalidatePath("/inventory/products");
  revalidatePath("/ledger");
  revalidatePath("/expenses");
  await recordAudit({
    action: "merge",
    entity: "purchase",
    entityId: survivorId,
    summary: docs.find((d) => d.id === survivorId)?.number ?? "",
    companyId: docs[0]?.companyId,
    detail: `${loserIds.length} other purchase(s) folded in`,
  });
  return { success: true };
  });
}

// --- CSV import / export ---------------------------------------------------

// Columns and headings: lib/csv-columns.ts (PURCHASE_CSV_COLUMNS). A purchase is
// a header plus lines and a spreadsheet is flat, so the file carries one row per
// line item and rows sharing a Purchase Ref become one document — its header
// fields read from the first row of the group.
//
// Names, never ids. An unmatched supplier, item, unit or location is created on
// save, exactly as typing one into the purchase form does; a company or an
// account is not, since those can't be invented from a typo.

export async function exportStockPurchasesCsv(companyId?: string): Promise<Record<string, string>[]> {
  const session = await getSession();
  requirePermission(session, "purchases", "view");
  const scope = and(await channelInScope(documents.saleType), await companyInPermissionScope(documents.companyId, session, "purchases"), companyId ? eq(documents.companyId, companyId) : undefined);

  const [rows, cheques] = await Promise.all([
    db
      .select({
        documentId: documents.id,
        number: documents.number,
        documentDate: documents.documentDate,
        discountTotal: documents.discountTotal,
        taxName: taxes.name,
        shippingTotal: documents.shippingTotal,
        isPaid: documents.isPaid,
        bankAccountId: documents.bankAccountId,
        cashAccountId: documents.cashAccountId,
        company: companies.name,
        supplier: contacts.displayName,
        location: locations.name,
        item: items.name,
        unit: units.name,
        quantity: documentLines.quantity,
        unitPrice: documentLines.unitPrice,
        bankAccountName: sql<string>`${sql.raw(BANK_ACCOUNT_LABEL_SQL())}`,
        cashName: cashAccounts.name,
      })
      .from(documentLines)
      .innerJoin(documents, eq(documents.id, documentLines.documentId))
      .innerJoin(documentTypes, eq(documentTypes.id, documents.documentTypeId))
      .innerJoin(companies, eq(companies.id, documents.companyId))
      .leftJoin(contacts, eq(contacts.id, documents.contactId))
      .leftJoin(locations, eq(locations.id, documentLines.locationId))
      .leftJoin(items, eq(items.id, documentLines.itemId))
      .leftJoin(units, eq(units.id, documentLines.unitId))
      .leftJoin(bankAccounts, eq(bankAccounts.id, documents.bankAccountId))
      .leftJoin(cashAccounts, eq(cashAccounts.id, documents.cashAccountId))
      .leftJoin(taxes, eq(taxes.id, documents.taxId))
      .where(and(eq(documentTypes.code, "PURCHASE_INVOICE"), eq(documents.status, "posted"), scope))
      .orderBy(desc(documents.documentDate), documents.number, documentLines.lineNo),
    // A cheque points at the document, not the other way round, so it can't be
    // joined off documents — one pass over the register instead.
    db
      .select({ documentId: chequeRegister.documentId, chequeNumber: chequeRegister.chequeNumber })
      .from(chequeRegister)
      .where(await companyInPermissionScope(chequeRegister.companyId, session, "purchases")),
  ]);

  const chequeByDoc = new Map(cheques.filter((c) => c.documentId).map((c) => [c.documentId as string, c.chequeNumber]));

  return rows.map((r) => {
    const cheque = chequeByDoc.get(r.documentId);
    const settlementType = r.bankAccountId ? "account" : r.cashAccountId ? "cash" : cheque ? "cheque" : "";
    const settlementAccount = r.bankAccountId
      ? (r.bankAccountName ?? "")
      : r.cashAccountId
        ? (r.cashName ?? "")
        : (cheque ?? "");
    return {
      company: r.company,
      documentDate: formatDate(r.documentDate),
      supplier: r.supplier ?? "",
      location: r.location ?? "",
      item: r.item ?? "",
      unit: r.unit ?? "",
      quantity: r.quantity,
      unitPrice: r.unitPrice,
      // Header figures, repeated on every line of the document — the import reads
      // them off the first row of the group and ignores the rest.
      discountTotal: r.discountTotal,
      tax: r.taxName ?? "",
      shippingTotal: r.shippingTotal,
      paid: r.isPaid ? "yes" : "no",
      settlementType,
      settlementAccount,
    };
  });
}

// DD-MM-YYYY, which is what the template asks for and what everything in the app
// displays — but written with slashes or dots as readily as dashes, because a
// spreadsheet reformats a date column without being asked. Year-first (the ISO a
// spreadsheet may also hand back) is accepted for the same reason.
//
// "" for anything else, which the caller reports as a bad date rather than
// guessing at it. Note what is *not* accepted: 12/25/2026. Day-first is the
// house format, and silently reading an American file the other way round would
// file a delivery seven months out with nothing on screen to show for it.
function csvDate(value: string): string {
  const v = value.trim().replace(/[/.]/g, "-");
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(v);
  if (iso) return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`;
  return toISODate(v);
}

export async function importStockPurchasesCsv(
  rows: Record<string, string>[],
): Promise<{ error?: string; created?: number }> {
  return guard("Couldn't import the purchases.", async () => {
    const session = await getLiveSession();
    requirePermission(session, "purchases", "create");
    if (rows.length === 0) return { error: "That file has no rows." };

    // Everything the file's names resolve against, fetched once for the whole
    // import rather than per row.
    //
    // This is where the time went. resolve-refs.ts looks a name up inside the
    // document's transaction — fine for a form, where it's two lookups for a line
    // someone typed by hand, but a 300-line file was 600 round trips to a database
    // ~170ms away, each waiting on the one before. These lists are the cached
    // lookups the pickers already use, so a name that matches arrives as an id and
    // the transaction does no lookup at all. A name that matches nothing still
    // goes down as text and is created inside the transaction, exactly as before.
    const [companyRows, bankOptions, cashOptions, chequeOptions, itemRows, unitRows, locationRows, supplierRows, taxOptions] = await Promise.all([
      getCompanies(),
      getBankAccountOptions(),
      getCashAccountOptions(),
      getAvailableCheques(),
      getItemOptions(),
      getUnits(),
      getLocations(),
      getContactOptions(),
      getTaxes(),
    ]);
    const taxSettings = await settingsForCompanies(companyRows.map((company) => company.id), ["default_purchase_tax_id"]);
    const companyByName = new Map(companyRows.map((c) => [c.name.trim().toLowerCase(), c.id]));
    const byName = (list: { id: string; name: string }[], name: string) =>
      list.find((o) => o.name.trim().toLowerCase() === name.trim().toLowerCase());

    const key = (s: string) => s.trim().toLowerCase();
    // Items and contacts are per company (a contact with no company is global and
    // serves every one of them); units and locations are shared.
    const itemByName = new Map(itemRows.map((i) => [`${i.companyId}|${key(i.name)}`, i.id]));
    const unitByName = new Map(unitRows.map((u) => [key(u.name), u.id]));
    const locationByName = new Map(locationRows.map((l) => [key(l.name), l.id]));
    const taxByName = new Map(taxOptions.map((tax) => [key(tax.name), tax.id]));
    const supplierId = (companyId: string, name: string) => {
      const matches = supplierRows.filter((s) => key(s.displayName) === key(name) && inCompany(companyId)(s));
      return (matches.find((s) => s.companyId === companyId) ?? matches[0])?.id ?? "";
    };

    // What makes several rows one purchase: same supplier, same date. Everything
    // bought from Lucky Cement on the 25th is one document with all its items on
    // it, however many rows the file spends on them; the same day's delivery from
    // another supplier is its own. Company is in the key because a document belongs
    // to one set of books — the same supplier on the same day in Royal Hardware and
    // in M52 is two purchases, not one.
    //
    // Location is not: it's a header field, so the group's first row says where the
    // goods arrived and the rest follow. Case and spacing are normalised so "lucky
    // cement" and "Lucky Cement" don't split into two.
    const groupKey = (row: Record<string, string>) =>
      [row.company, row.supplier, csvDate(row.documentDate ?? "")].map((v) => (v ?? "").trim().toLowerCase()).join("|");

    const groups = new Map<string, { row: Record<string, string>; index: number }[]>();
    rows.forEach((row, index) => {
      const key = groupKey(row);
      groups.set(key, [...(groups.get(key) ?? []), { row, index }]);
    });

    const errors: string[] = [];
    // +2, not +1: row 1 of the file is the heading.
    const label = (index: number) => `Row ${index + 2}`;
    const forms: { name: string; form: FormData }[] = [];

    for (const group of groups.values()) {
      const { row: head, index } = group[0];
      const at = label(index);

      const company = (head.company ?? "").trim();
      const companyId = companyByName.get(company.toLowerCase());
      if (!company) errors.push(`${at}: Company is required.`);
      else if (!companyId) errors.push(`${at}: no company named "${company}" — check the spelling.`);

      const rawDate = (head.documentDate ?? "").trim();
      const documentDate = csvDate(rawDate);
      if (!rawDate) errors.push(`${at}: Document Date is required.`);
      else if (!documentDate) errors.push(`${at}: "${rawDate}" is not a date — use DD-MM-YYYY.`);

      if (!(head.supplier ?? "").trim()) errors.push(`${at}: Supplier is required.`);
      if (!(head.location ?? "").trim()) errors.push(`${at}: Location is required — goods have to arrive somewhere.`);
      const taxName = (head.tax ?? "").trim();
      const taxId = taxName ? (taxByName.get(key(taxName)) ?? "") : (companyId ? (taxSettings[companyId]?.default_purchase_tax_id ?? "") : "");
      if (taxName && !taxId) errors.push(`${at}: no active tax rule named "${taxName}".`);

      // Settlement is only read when the purchase says it was paid — the same rule
      // the form follows, where the account picker only appears for a paid one.
      const paid = csvBool(head.paid ?? "", false);
      const settlementType = (head.settlementType ?? "").trim().toLowerCase() as SettlementType | "";
      const settlementAccount = (head.settlementAccount ?? "").trim();
      let settlementId = "";
      if (paid) {
        if (!settlementType) {
          errors.push(`${at}: Paid is yes, so Settlement Type must be account, cash or cheque.`);
        } else if (!["account", "cash", "cheque"].includes(settlementType)) {
          errors.push(`${at}: "${head.settlementType}" is not a settlement type — use account, cash or cheque.`);
        } else if (!settlementAccount) {
          errors.push(`${at}: Paid is yes, so name the ${settlementType === "cheque" ? "cheque" : "account"} that settled it.`);
        } else if (settlementType === "cheque") {
          // Cheque options are labelled "0001234 (50000)"; the file carries the
          // number on its own.
          const hit = chequeOptions.find((c) => c.name === settlementAccount || c.name.startsWith(`${settlementAccount} (`));
          if (!hit) errors.push(`${at}: cheque "${settlementAccount}" is not in the register, or is already settling something else.`);
          else settlementId = hit.id;
        } else {
          const hit = byName(settlementType === "account" ? bankOptions : cashOptions, settlementAccount);
          if (!hit) errors.push(`${at}: no ${settlementType === "account" ? "bank" : "cash"} account named "${settlementAccount}".`);
          else settlementId = hit.id;
        }
      }

      const lines = [];
      for (const { row, index: lineIndex } of group) {
        const lineAt = label(lineIndex);
        const item = (row.item ?? "").trim();
        const quantity = (row.quantity ?? "").trim();
        const unitPrice = (row.unitPrice ?? "").trim();
        if (!item) errors.push(`${lineAt}: Item is required.`);
        if (!quantity) errors.push(`${lineAt}: Quantity is required.`);
        else if (!(Number(quantity) > 0)) errors.push(`${lineAt}: Quantity has to be a number above zero.`);
        if (!unitPrice) errors.push(`${lineAt}: Unit Price is required.`);
        else if (Number.isNaN(Number(unitPrice))) errors.push(`${lineAt}: Unit Price has to be a number.`);
        const unit = (row.unit ?? "").trim();
        lines.push({
          // Id when the name is one we already have, text when it isn't — a name
          // that matches nothing is created on save, the same as typing a new one
          // into the popup (lib/actions/resolve-refs.ts). The id is what saves the
          // round trip; the text is what makes the create possible.
          itemId: companyId ? (itemByName.get(`${companyId}|${key(item)}`) ?? "") : "",
          itemName: item,
          unitId: unitByName.get(key(unit)) ?? "",
          unitName: unit,
          quantity,
          unitPrice,
          // Filled in below: it needs the shipping and every line of this
          // purchase, and neither is in hand yet.
          unitCost: "",
        });
      }

      if (!companyId || errors.length > 0) continue;

      // Discount takes rupees or a percentage of the subtotal ("250" or "5%").
      // Tax is a named master rule, exactly as it is in the purchase form.
      const subtotal = round1(lines.reduce((sum, l) => sum + (Number(l.quantity) || 0) * (Number(l.unitPrice) || 0), 0));
      const discount = resolveAdjustment(head.discountTotal ?? "", subtotal);

      const form = new FormData();
      form.set("companyId", companyId);
      form.set("documentDate", documentDate);
      form.set("documentTypeMode", "existing");
      // Filled in below: always Purchase Invoice, exactly as the popup hard-wires
      // it, and created for the company if it hasn't got one yet.
      form.set("documentTypeId", "");
      const supplier = (head.supplier ?? "").trim();
      const location = (head.location ?? "").trim();
      form.set("contactId", supplierId(companyId, supplier));
      form.set("contactName", supplier);
      form.set("locationId", locationByName.get(key(location)) ?? "");
      form.set("locationName", location);
      form.set("discountTotal", String(discount));
      form.set("taxId", taxId);
      form.set("shippingTotal", (head.shippingTotal ?? "").trim());
      form.set("isPaid", paid ? "yes" : "no");
      if (paid) {
        form.set("settlementType", settlementType);
        form.set(
          settlementType === "account" ? "bankAccountId" : settlementType === "cash" ? "cashAccountId" : "chequeId",
          settlementId,
        );
      }
      form.set("linesJson", JSON.stringify(lines));
      // Names the purchase in any error message — there is no ref column to quote,
      // so it's the delivery itself: who it came from and when.
      forms.push({ name: `${(head.supplier ?? "").trim()} on ${(head.documentDate ?? "").trim()}`, form });
    }

    if (errors.length > 0) return { error: csvErrorText(errors) };

    // Each document is its own transaction: createStockPurchase is what allocates
    // the number, writes the lines and posts the stock movements, and reusing it is
    // the only way an imported purchase and a typed one stay the same thing.
    //
    // Four at a time, not one: a document is ~8 round trips of its own and they
    // don't depend on each other, so waiting for one before starting the next made
    // a 40-purchase file a minute of pure latency. Four is what the connection pool
    // has room for (max 6, and the page the user is looking at still needs one).
    // The number sequence is a single atomic statement, so concurrent documents
    // can't collide over it.
    //
    // A failure stops the run rather than ploughing on, and the message says how
    // many were already committed — the ones in flight beside it may commit too,
    // which is why it counts rather than promising a number.
    const CONCURRENCY = 4;
    let created = 0;
    let failure: string | null = null;
    const queue = [...forms];

    async function worker() {
      while (!failure) {
        const next = queue.shift();
        if (!next) return;
        const { name, form } = next;
        if (!form.get("documentTypeId")) {
          const documentType = await ensureDocumentType({
            companyId: String(form.get("companyId")),
            code: "PURCHASE_INVOICE",
            name: "Purchase Invoice",
            series: "PI",
            affectsInventory: true,
            affectsPayable: true,
            active: true,
          });
          form.set("documentTypeId", String(documentType.id));
        }
        const result = await createStockPurchase(undefined, form);
        if (result.error) {
          failure ??= `The purchase from ${name} failed: ${result.error}`;
          return;
        }
        created++;
      }
    }

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));

    if (failure) return { error: `${failure}${created > 0 && !commandContext.getStore() ? ` ${created} purchase(s) were saved before it.` : ""}` };
    return { created };
  });
}

