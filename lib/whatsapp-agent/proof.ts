import "server-only";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { bankAccounts, cashAccounts, commandReceipts, contacts, documentLines, documents, documentTypes, expenseCategories, expenses, items, units } from "@/lib/db/schema";
import { getSession } from "@/lib/auth/session";
import { requirePermission } from "@/lib/auth/permissions";
import { companyInPermissionScope } from "@/lib/auth/scope";
import { getPartyLedger } from "@/lib/actions/ledger";
import { money, qty } from "@/lib/format";
import type { OutboundReply } from "./state";
import { renderReceipt, type ReceiptContent } from "./receipt-image";
import { sql } from "drizzle-orm";

const MODULE_FOR_CODE: Record<string, string> = { SALES_INVOICE: "sales", SALES_RETURN: "sales", PURCHASE_INVOICE: "purchases", STOCK_OPENING: "purchases", PAYMENT_RECEIVED: "payments", PAYMENT_MADE: "payments", QUOTATION: "quotations", STOCK_TRANSFER: "stock_transfers", STOCK_ADJUSTMENT: "stock_adjustments", STOCK_CONVERSION: "stock_conversions", OPENING_BALANCE: "accounts", JOURNAL_ENTRY: "accounts" };

export async function proofContent(proof: NonNullable<OutboundReply["proof"]>): Promise<ReceiptContent | null> {
  if (proof.kind === "ledger") {
    const ledger = await getPartyLedger(proof.id, proof.companyId);
    if (!ledger) return null;
    return { title: `Ledger: ${ledger.displayName}`, subtitle: ledger.companyName ?? "", lines: [`Opening balance: ${money(ledger.openingBalance)}`, ...ledger.entries.flatMap(row => [`${row.date} · ${row.reference ?? row.type}`, `Debit ${money(row.debit)} · Credit ${money(row.credit)}${row.balance !== undefined ? ` · Balance ${money(row.balance)}` : ""}`]), `Advance received: ${money(ledger.advanceReceived)}`, `Advance paid: ${money(ledger.advancePaid)}`] };
  }
  const session = await getSession();
  if (!session) return null;
  if (proof.kind === "operation") {
    const [receipt] = await db.select({ action: commandReceipts.action, result: commandReceipts.result, createdAt: commandReceipts.createdAt }).from(commandReceipts).where(and(eq(commandReceipts.id, proof.id), eq(commandReceipts.userId, session.userId)));
    return receipt ? { title: "Operation receipt", subtitle: receipt.action, lines: [`Recorded: ${receipt.createdAt.toISOString()}`, `Operation: ${proof.id}`, ...JSON.stringify(receipt.result, null, 2).split("\n")] } : null;
  }
  if (proof.kind === "expense") {
    requirePermission(session, "expenses", "view");
    const [row] = await db.select({ date: expenses.expenseDate, amount: expenses.amount, notes: expenses.notes, category: expenseCategories.name, bank: sql<string>`coalesce(${bankAccounts.bankName},'') || ' · ' || ${bankAccounts.accountTitle}`, cash: cashAccounts.name }).from(expenses).innerJoin(expenseCategories, eq(expenseCategories.id, expenses.expenseCategoryId)).leftJoin(bankAccounts, eq(bankAccounts.id, expenses.bankAccountId)).leftJoin(cashAccounts, eq(cashAccounts.id, expenses.cashAccountId)).where(and(eq(expenses.id, proof.id), await companyInPermissionScope(expenses.companyId, session, "expenses")));
    return row ? { title: "Expense receipt", subtitle: row.date, lines: [row.category, `Amount: ${money(row.amount)}`, `Paid from: ${row.cash ?? row.bank ?? "Cheque"}`, row.notes ?? "", `Record: ${proof.id}`] } : null;
  }
  const [type] = await db.select({ code: documentTypes.code }).from(documents).innerJoin(documentTypes, eq(documentTypes.id, documents.documentTypeId)).where(eq(documents.id, proof.id));
  const moduleName = type && MODULE_FOR_CODE[type.code];
  if (!moduleName) return null;
  requirePermission(session, moduleName, "view");
  const [row] = await db.select({ number: documents.number, date: documents.documentDate, status: documents.status, total: documents.grandTotal, paid: documents.paidAmount, subtotal: documents.subtotal, tax: documents.taxTotal, discount: documents.discountTotal, shipping: documents.shippingTotal, name: contacts.displayName, bank: sql<string>`coalesce(${bankAccounts.bankName},'') || ' · ' || ${bankAccounts.accountTitle}`, cash: cashAccounts.name }).from(documents).leftJoin(contacts, eq(contacts.id, documents.contactId)).leftJoin(bankAccounts, eq(bankAccounts.id, documents.bankAccountId)).leftJoin(cashAccounts, eq(cashAccounts.id, documents.cashAccountId)).where(and(eq(documents.id, proof.id), await companyInPermissionScope(documents.companyId, session, moduleName)));
  if (!row) return null;
  const lines = await db.select({ name: items.name, sku: items.sku, quantity: documentLines.quantity, rate: documentLines.unitPrice, total: documentLines.lineTotal, unit: units.symbol }).from(documentLines).leftJoin(items, eq(items.id, documentLines.itemId)).leftJoin(units, eq(units.id, documentLines.unitId)).where(eq(documentLines.documentId, proof.id)).orderBy(documentLines.lineNo);
  return { title: `${type.code.replaceAll("_", " ")} · ${row.number}`, subtitle: `${row.date} · ${row.status}`, lines: [row.name ?? "", ...(row.cash || row.bank ? [`Account: ${row.cash ?? row.bank}`] : []), ...lines.flatMap(line => [`${line.name ?? "—"}${line.sku ? ` [${line.sku}]` : ""}`, `  ${qty(line.quantity)} ${line.unit ?? ""} × ${money(line.rate)} = ${money(line.total)}`]), "", `Subtotal: ${money(row.subtotal)}`, `Discount: ${money(row.discount)}`, `Tax: ${money(row.tax)}`, `Shipping: ${money(row.shipping)}`, `Total: ${money(row.total)}`, `Paid: ${money(row.paid)}`, `Record: ${proof.id}`] };
}

export async function proofImages(proof: NonNullable<OutboundReply["proof"]>): Promise<Buffer[]> {
  const content = await proofContent(proof);
  return content ? renderReceipt(content) : [];
}
