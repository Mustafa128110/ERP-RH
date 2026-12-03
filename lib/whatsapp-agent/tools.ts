import { getChannels } from "@/lib/queries/channels";
import { entryChannel } from "@/lib/sale-constants";
import "server-only";
import { getSession } from "@/lib/auth/session";
import { getPartyLedgerPage, listLedgerBalances } from "@/lib/actions/ledger";
import { getAssistantProductRate, listAssistantCatalogue, readAssistantBalances, readAssistantDocuments, readAssistantHistory } from "@/lib/actions/assistant-history";
import { runReport } from "@/lib/actions/reports";
import { listSales } from "@/lib/actions/sales";
import { listStockLevels } from "@/lib/actions/stock";
import { money, qty, todayISO } from "@/lib/format";
import { isReportSlug, REPORT_TYPES, type ReportSlug } from "@/lib/report-constants";
import { resolveDocumentTax } from "@/lib/queries/document-tax";
import { getBankAccountOptions, getCashAccountOptions, getCompanies, getContactOptions, getDocumentTypes, getExpenseCategories, getItemOptions, getLocations, getUnits } from "@/lib/queries/lookups";
import { bestMatches, chooseFrom, rankedMatches } from "./match";
import type { PendingDraft, OutboundReply } from "./state";
import type { ItemChoice, Clarification } from "./conversation";
import { settlementName, validDate } from "./conversation";
import type { CommandValue } from "@/lib/command-protocol";
import { OPERATION_ID_FIELD } from "@/lib/operation-constants";
import { DUPLICATE_OPERATION_MESSAGE } from "@/lib/operation-constants";
import { createHash } from "node:crypto";
import { encodeArgument } from "@/lib/command-protocol";
import { decodeArgument } from "@/lib/command-protocol";
import { CONTRACTS, contractArguments } from "./contracts";
import { confirmedArguments } from "@/lib/command-protocol";
import { statementPeriod } from "./period";
import { sendsProof } from "./outcome";
import { subjectMenu } from "./subject-menu";

export type ToolResult = { reply: string; choice?: ItemChoice; awaiting?: Clarification; readDraft?: { tool: string; args: ToolArgs }; proof?: OutboundReply["proof"] } | { draft: { tool: string; fields: Record<string, string>; confirmation: string; action?: string; args?: CommandValue[]; revisions?: Record<string, string> } };
export type ToolArgs = Record<string, unknown>;

export type ToolDeclaration = {
  name: string;
  description: string;
  parameters: { type: "object"; properties: Record<string, unknown>; required?: string[] };
};

type Tool = { name: string; run: (args: ToolArgs) => Promise<ToolResult> };
const LIST_LIMIT = 8;
const dateOf = (value: string) => validDate(value) ? value : ask("What date should I use? Send YYYY-MM-DD, or say today.", { field: "date" });
const text = (args: ToolArgs, name: string) => typeof args[name] === "string" ? args[name].trim() : "";
const form = (fields: Record<string, string>) => {
  const output = new FormData();
  for (const [key, value] of Object.entries(fields)) output.set(key, value);
  return output;
};

class Ask extends Error { constructor(message: string, readonly awaiting?: Clarification, readonly choice?: ItemChoice, readonly readDraft?: { tool: string; args: ToolArgs }) { super(message); } }
function ask(message: string, awaiting?: Clarification): never { throw new Ask(message, awaiting); }

async function readContact(query: string, tool: string, args: ToolArgs, argument = "contact") {
  const rows = await getContactOptions();
  const hits = rows.some(row => row.id === query) ? rows.filter(row => row.id === query) : bestMatches(query, rows, row => row.displayName);
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new Ask(chooseFrom("contact", hits.map(row => row.displayName)), undefined, { tool, argument, args, resolveToName: true, query, offset: 0, options: hits.map(row => ({ id: row.id, name: row.id, label: row.displayName })) });
  ask(`No existing contact matches "${query}".`);
}

async function resolveCompany() {
  const rows = await getCompanies();
  if (rows.length === 1) return rows[0];
  ask("Royal Hardware is not available as the single company for this account. Ask an administrator to check access.");
}

async function resolveSalesChannel(name: string) {
  const rows = (await getChannels()).filter((channel) => channel.isActive);
  const id = entryChannel(rows, "all");
  const hits = name ? bestMatches(name, rows, (channel) => channel.name) : rows.filter((channel) => channel.id === id);
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) ask(chooseFrom("channel", hits.map((channel) => channel.name)), { field: "channel", options: hits.map(row => row.name) });
  ask(name ? `No available channel matches "${name}".` : "No channel is available for new entries. Ask an administrator to check Settings.");
}

async function resolveContact(companyId: string, name: string, field = "contact") {
  if (!name) ask("Which customer or supplier?", { field });
  const rows = (await getContactOptions()).filter((row) => !row.companyId || row.companyId === companyId);
  const hits = bestMatches(name, rows, (row) => row.displayName);
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) ask(chooseFrom("contact", hits.map((row) => row.displayName)), { field, options: hits.map(row => row.displayName) });
  ask(`No existing contact matches "${name}". Add it in the ERP first.`);
}

type AgentLine = { item: string; quantity: number; unitPrice?: number; unit?: string };
function readLines(args: ToolArgs): AgentLine[] {
  const value = args.lines;
  if (!Array.isArray(value) || value.length === 0) ask("Items? Send: quantity, item, price.");
  return value.map((row, lineIndex) => {
    if (!row || typeof row !== "object") ask("Items? Send: quantity, item, price.");
    const candidate = row as Record<string, unknown>;
    const item = typeof candidate.item === "string" ? candidate.item.trim() : "";
    const quantity = Number(candidate.quantity);
    const unitPrice = candidate.unitPrice === undefined || candidate.unitPrice === null || candidate.unitPrice === "" ? undefined : Number(candidate.unitPrice);
    if (!item) ask("Which item?");
    if (!Number.isFinite(quantity) || quantity <= 0) ask(`Quantity for ${item}?`, { field: "quantity", lineIndex });
    if (unitPrice !== undefined && (!Number.isFinite(unitPrice) || unitPrice < 0)) ask(`Price for ${item}?`, { field: "unitPrice", lineIndex });
    return { item, quantity, unitPrice, unit: typeof candidate.unit === "string" ? candidate.unit : undefined };
  });
}

async function resolveLines(companyId: string, lines: AgentLine[], purchase = false) {
  const [allOptions, units] = await Promise.all([getItemOptions(), getUnits()]);
  const options = allOptions.filter((row) => row.companyId === companyId);
  return lines.map((line, lineIndex) => {
    const hits = bestMatches(line.item, options, (row) => `${row.name} [${row.sku}]`);
    if (hits.length === 1) {
      const item = hits[0];
      const unitHits = line.unit ? bestMatches(line.unit, units, row => `${row.name} ${row.symbol ?? ""}`) : units.filter(row => row.id === item.baseUnitId);
      if (line.unit && unitHits.length !== 1) ask(chooseFrom("unit", unitHits.map(row => row.name)), { field: "unit", options: unitHits.map(row => row.name), lineIndex });
      const unit = unitHits[0];
      // Stored defaults are prices per base unit. Never reuse that price for a
      // dozen/carton without an explicit price supplied for the chosen unit.
      const defaultRate = purchase ? item.rate : item.salesRate;
      const unitPrice = line.unitPrice ?? ((!unit || unit.id === item.baseUnitId) && defaultRate !== null ? Number(defaultRate) : undefined);
      if (unitPrice === undefined || !Number.isFinite(unitPrice)) ask(`Price per ${unit?.name ?? "unit"} for ${item.name}?`, { field: "unitPrice", lineIndex });
      return { ...line, unitPrice, itemId: item.id, itemName: item.name, unitId: unit?.id ?? "", unitName: unit?.name ?? "" };
    }
    if (hits.length > 1) ask(chooseFrom("item", hits.map((row) => `${row.name} [${row.sku}]`)), { field: "item", options: hits.map(row => `${row.name} [${row.sku}]`), lineIndex });
    ask(`No existing item matches "${line.item}". Add it in the ERP first.`);
  });
}

async function resolveSettlement(companyId: string, raw: string, required: boolean) {
  raw = settlementName(raw);
  const wanted = raw.toLowerCase();
  if (!wanted || /^(credit|udhaar|unpaid)$/.test(wanted)) {
    if (required) ask("Say cash or name the bank account.", { field: "payment" });
    return null;
  }
  if (/^(cash|nakad|nagad)$/.test(wanted)) {
    const rows = (await getCashAccountOptions()).filter((row) => row.companyId === companyId);
    const chosen = rows.find((row) => row.isDefault) ?? rows[0];
    if (!chosen) ask("No cash account is set up for this company.");
    return { type: "cash", field: "cashAccountId", id: chosen.id, label: chosen.name } as const;
  }
  const rows = (await getBankAccountOptions()).filter((row) => row.companyId === null || row.companyId === companyId);
  const hits = bestMatches(raw, rows, (row) => row.name);
  if (hits.length === 1) return { type: "account", field: "bankAccountId", id: hits[0].id, label: hits[0].name } as const;
  if (hits.length > 1) ask(chooseFrom("account", hits.map((row) => row.name)), { field: "payment", options: hits.map(row => row.name) });
  ask(`No account matches "${raw}". Say cash or name the bank account.`, { field: "payment" });
}

async function identifySubject(args: ToolArgs): Promise<ToolResult> {
  const query = text(args, "query");
  const [people, catalogue] = await Promise.all([getContactOptions(), listAssistantCatalogue()]);
  const contacts = people.some(row => row.id === query) ? people.filter(row => row.id === query) : bestMatches(query, people, row => row.displayName);
  const products = rankedMatches(query, catalogue, row => `${row.name} ${row.sku} ${row.category ?? ""} ${row.brand ?? ""}`);
  if (contacts.length && products.length && !text(args, "kind")) {
    return { reply: "That name matches a contact and products. Which do you mean?\n1. Contact\n2. Products", choice: { tool: "identify_subject", argument: "kind", query, args: { query }, resolveToName: true, offset: 0, options: [{ id: "contact", name: "contact", label: "Contact" }, { id: "products", name: "products", label: "Products" }] } };
  }
  if (contacts.length && text(args, "kind") !== "products") {
    const contact = await readContact(query, "identify_subject", { ...args, kind: "contact" }, "query");
    return subjectMenu("contact", contact.displayName, { contact: contact.id });
  }
  if (!products.length) return { reply: `Nothing matches "${query}".` };
  const single = products.length === 1 ? products[0] : undefined;
  return subjectMenu("item", single ? `${single.name} [${single.sku}]` : query, { item: query, ...(single ? { selectedId: single.id } : {}) });
}

async function itemRequest(args: ToolArgs): Promise<ToolResult> {
  return itemRates(text(args, "item"), args, text(args, "request") === "stock");
}

async function contactRequest(args: ToolArgs): Promise<ToolResult> {
  const contact = text(args, "contact");
  switch (text(args, "request")) {
    case "balance": return balance(contact);
    case "ledger": return partyLedger(contact);
    case "payments": return recentPayments({ contact, limit: 4 });
    case "purchases": return recentPurchases({ supplier: contact, limit: 1 });
    default: return identifySubject({ query: contact, kind: "contact" });
  }
}

async function itemRates(query: string, args: ToolArgs = {}, stockOnly = false): Promise<ToolResult> {
  const rows = await listAssistantCatalogue();
  if (typeof args.selectedId === "string") {
    // Selection IDs come from the server-held menu, then get checked again
    // against this live authorized catalogue, never against a stale price.
    const chosen = rows.find(row => row.id === args.selectedId);
    if (!chosen) return { reply: "That item is no longer available. Search again." };
    query = chosen.name;
  }
  const nameHits = bestMatches(query, rows, row => row.name, rows.length);
  const exact = nameHits.length === 1 && nameHits[0].name.toLowerCase() === query.toLowerCase();
  const hits = exact ? nameHits : rankedMatches(query, rows, row => `${row.name} ${row.sku} ${row.category ?? ""} ${row.brand ?? ""}`);
  if (!hits.length) return { reply: `Nothing matches "${query}".` };
  const selected = typeof args.selectedId === "string" ? hits.find(row => row.id === args.selectedId) : hits.length === 1 ? hits[0] : undefined;
  if (!selected) {
    const sorted = [...hits].sort((a, b) => (a.category ?? "Uncategorised").localeCompare(b.category ?? "Uncategorised") || a.name.localeCompare(b.name) || a.sku.localeCompare(b.sku));
    const offset = Math.min(Math.max(0, Math.floor(Number(args.offset) || 0)), Math.max(0, sorted.length - 1));
    const shown = sorted.slice(offset, offset + LIST_LIMIT);
    const options = shown.map(row => ({ id: row.id, name: row.name, label: `${row.name} [${row.sku}]` }));
    let category = "";
    const lines = shown.flatMap((row, index) => {
      const heading = row.category ?? "Uncategorised";
      const prefix = heading === category ? [] : [`*${heading}*`]; category = heading;
      return [...prefix, `${index + 1}. ${options[index].label}${row.brand ? ` · ${row.brand}` : ""}`];
    });
    return { reply: [`*${hits.length} matching items* (${offset + 1}–${offset + shown.length})`, ...lines, "", "Which one? Reply with its number, SKU or full name.", ...(offset + shown.length < hits.length ? ["Reply *more* for the next page."] : [])].join("\n"), choice: { tool: stockOnly ? "item_stock" : "item_rates", argument: "item", options, query, offset } };
  }
  if (stockOnly) {
    const stock = (await listStockLevels()).find(row => row.itemId === selected.id);
    return { reply: [`*${selected.name}* [${selected.sku}]`, `Category: ${selected.category ?? "Uncategorised"}${selected.brand ? ` · Brand: ${selected.brand}` : ""}`, ...(stock ? stock.breakdown.map(row => `• ${row.location}: ${qty(row.onHand)} ${row.unit}`) : ["No stock movements."]), `Total: ${stock?.unitTotals.map(row => `${qty(row.onHand)} ${row.unit}`).join(", ") || "0"}`].join("\n") };
  }
  const rate = await getAssistantProductRate(selected.id);
  if (!rate) return { reply: "That item is no longer available. Search again." };
  return { reply: [`*${selected.name}* [${selected.sku}]`, `Category: ${selected.category ?? "Uncategorised"}${selected.brand ? ` · Brand: ${selected.brand}` : ""}`, `Last purchase rate: ${rate.lastPurchaseRate !== null ? `${money(rate.lastPurchaseRate)}${rate.purchaseUnit ? ` per ${rate.purchaseUnit}` : ""}${rate.purchaseDate ? ` (${rate.purchaseDate})` : ""}` : "No recorded purchase"}`, `Current selling rate: ${rate.currentSellingRate !== null ? `${money(rate.currentSellingRate)}${rate.sellingUnit ? ` per ${rate.sellingUnit}` : ""}` : "No recorded selling rate"}`].join("\n") };
}

async function balance(query: string): Promise<ToolResult> {
  const contact = await readContact(query, "contact_balance", { contact: query });
  const rows = await readAssistantBalances(contact.id);
  if (!rows.length) return { reply: `*${contact.displayName}*\nNo ledger is recorded for this contact.` };
  return { reply: [`*${contact.displayName}*`, ...rows.flatMap(row => row.channels.map(channel => `• ${channel.name} (${row.company}): ${channel.balance > 0 ? `owes us ${money(channel.balance)}` : channel.balance < 0 ? `we owe ${money(Math.abs(channel.balance))}` : "settled — 0.00"}`))].join("\n") };
}

async function partyLedger(query: string, args: ToolArgs = {}): Promise<ToolResult> {
  const period = statementPeriod(args, todayISO());
  if (!period) {
    if (String(args.period) === "specific") {
      const field = typeof args.from === "string" && validDate(args.from) ? "to" : "from";
      return { reply: `What is the ${field === "from" ? "start" : "end"} date? Send YYYY-MM-DD.`, awaiting: { field }, readDraft: { tool: "party_ledger", args: { ...args, contact: query } } };
    }
    const options = [{ id: "all", name: "all", label: "All history" }, { id: "week", name: "last week", label: "Last week (7 days)" }, { id: "month", name: "last month", label: "Last month (30 days)" }, { id: "specific", name: "specific", label: "Specific period" }];
    return { reply: ["Which ledger period?", ...options.map((option, index) => `${index + 1}. ${option.label}`), "Reply with a number, all, last week, last month, or a date range."].join("\n"), choice: { tool: "party_ledger", argument: "period", args: { ...args, contact: query }, query: "", offset: 0, options, resolveToName: true } };
  }
  const contact = await readContact(query, "party_ledger", { ...args, contact: query });
  const balances = await readAssistantBalances(contact.id);
  const company = await resolveCompany();
  const channelIds = balances.flatMap(row => row.channels.map(channel => channel.channelId));
  const selectedChannels = channelIds.length ? [...new Set(channelIds)] : [];
  if (!selectedChannels.length) return { reply: `No ledger is recorded for ${contact.displayName}.` };
  const statements = await Promise.all(selectedChannels.map(async channelId => ({ channelId, ledger: await getPartyLedgerPage(contact.id, company.id, { all: true, channelId, from: period.from, to: period.to, direction: "asc" }) })));
  const channels = await getChannels();
  return { reply: [`*${contact.displayName} — ledger*`, period.label, ...statements.map(({ channelId, ledger }) => `${channels.find(channel => channel.id === channelId)?.name ?? channelId}: opening ${money(ledger?.summary?.opening ?? 0)}, debit ${money(ledger?.summary?.totalDebit ?? 0)}, credit ${money(ledger?.summary?.totalCredit ?? 0)}, closing ${money(ledger?.summary?.closing ?? 0)} (${ledger?.entries.length ?? 0} entries)`)].join("\n"), proof: { kind: "ledger", id: contact.id, companyId: company.id, channelIds: selectedChannels, from: period.from, to: period.to } };
}

async function recentPayments(args: ToolArgs): Promise<ToolResult> {
  const contact = await readContact(text(args, "contact"), "recent_payments", args);
  const rows = await readAssistantHistory("payments", contact.id, { limit: Number(args.limit) || 4, direction: args.direction === "made" || args.direction === "received" ? args.direction : undefined });
  return { reply: rows.length ? [`*${contact.displayName} — last ${rows.length} payments*`, ...rows.map(row => `${row.date} · ${row.number} · ${row.code === "PAYMENT_MADE" ? "Paid" : "Received"} ${money(row.amount)} · ${row.channel ?? row.channelId}`)].join("\n") : `No matching payments are recorded for ${contact.displayName}.` };
}

async function recentPurchases(args: ToolArgs, remove = false): Promise<ToolResult> {
  const contact = await readContact(text(args, "supplier"), remove ? "delete_stock_purchase" : "recent_purchases", args, "supplier");
  let itemIds: string[] | undefined;
  if (text(args, "item")) itemIds = rankedMatches(text(args, "item"), await getItemOptions(), row => `${row.name} ${row.sku}`).map(row => row.id);
  const rows = await readAssistantHistory("purchases", contact.id, { limit: remove ? 1 : Number(args.limit) || 1, itemIds });
  if (!rows.length) return { reply: `No matching stock purchase is recorded from ${contact.displayName}.` };
  if (remove) {
    const row = rows[0];
    return { draft: { tool: "delete_stock_purchase", fields: { documentId: row.id }, revisions: { [`documents:${row.id}`]: row.revision }, confirmation: [`*Delete stock purchase ${row.number}*`, `Supplier: ${contact.displayName}`, `Date: ${row.date} · Channel: ${row.channel ?? row.channelId}`, ...row.lines.map(line => `• ${line.name}: ${qty(line.quantity)} ${line.unit ?? ""} @ ${money(line.rate)}`), `Total: ${money(row.amount)}`, "This permanently deletes the purchase and reverses its stock and settlement.", "Reply *yes* to delete it."].join("\n") } };
  }
  return { reply: [`*${contact.displayName} — ${args.lastItem ? "latest purchased items" : `latest purchase${rows.length > 1 ? "s" : ""}`}*`, ...rows.flatMap(row => [`${row.date} · ${row.number} · ${row.channel ?? row.channelId} · Total ${money(row.amount)}`, ...row.lines.map(line => `• ${line.name}: ${qty(line.quantity)} ${line.unit ?? ""} @ ${money(line.rate)} = ${money(line.total)}`)])].join("\n") };
}

async function dues(): Promise<ToolResult> {
  const rows = (await listLedgerBalances()).filter((row) => row.balance > 0).sort((left, right) => right.balance - left.balance).slice(0, 10);
  if (rows.length === 0) return { reply: "Nothing is outstanding." };
  return { reply: ["*Outstanding*", ...rows.map((row) => `• ${row.displayName} — ${money(row.balance)}`), "", `Total shown: ${money(rows.reduce((sum, row) => sum + row.balance, 0))}`].join("\n") };
}

async function salesSummary(from: string, to: string, label: string): Promise<ToolResult> {
  const rows = await listSales({ from, to });
  if (rows.length === 0) return { reply: `No sales ${label}.` };
  const total = rows.reduce((sum, row) => sum + Number(row.grandTotal ?? 0), 0);
  return { reply: `*Sales ${label}*\n${rows.length} invoice${rows.length === 1 ? "" : "s"} — ${money(total)}` };
}

async function invoiceSummary(number: string, args: ToolArgs = {}): Promise<ToolResult> {
  const rows = await readAssistantDocuments(number);
  const row = args.selectedId ? rows.find(row => row.id === args.selectedId) : rows.length === 1 ? rows[0] : undefined;
  if (!rows.length) return { reply: `No accessible sale, purchase or payment numbered ${number}.` };
  if (!row) {
    const options = rows.map(row => ({ id: row.id, name: row.id, label: `${row.number} · ${row.code.replaceAll("_", " ")} · ${row.contact ?? "—"} · ${row.date} · ${row.channel ?? "—"}` }));
    return { reply: chooseFrom("document", options.map(row => row.label)), choice: { tool: "invoice_summary", argument: "number", query: number, offset: 0, options } };
  }
  return { reply: [`*${row.number}* — ${row.code.replaceAll("_", " ")}`, row.contact ?? "", `${row.date} · ${row.status}`, `Total ${money(row.amount)}`, ...(row.channel ? [`Channel: ${row.channel}`] : [])].filter(Boolean).join("\n"), proof: { kind: "document", id: row.id } };
}

async function draftSale(args: ToolArgs): Promise<ToolResult> {
  const date = dateOf(text(args, "date"));
  const company = await resolveCompany();
  const channel = await resolveSalesChannel(text(args, "channel"));
  const contact = await resolveContact(company.id, text(args, "customer"), "customer");
  const lines = await resolveLines(company.id, readLines(args));
  const settlement = await resolveSettlement(company.id, text(args, "payment"), false);
  const discount = Number(args.discount ?? 0);
  if (!Number.isFinite(discount) || discount < 0) ask("What discount amount should I use?");
  const tax = await resolveDocumentTax(company.id, null, lines.map((line) => ({ itemId: line.itemId, lineTotal: line.quantity * line.unitPrice })), discount, 0);
  const fields: Record<string, string> = {
    saleType: channel.id, companyId: company.id,
    documentDate: date,
    discountTotal: String(discount),
    contactId: contact.id,
    linesJson: JSON.stringify(lines.map((line) => ({ itemId: line.itemId, itemName: line.itemName, locationId: "", unitId: line.unitId, unitName: line.unitName, quantity: String(line.quantity), unitPrice: String(line.unitPrice), unitCost: "" }))),
    isPaid: settlement ? "yes" : "no",
    settlementType: settlement?.type ?? "",
    ...(settlement ? { [settlement.field]: settlement.id } : {}),
  };
  return { draft: { tool: "create_sale", fields, confirmation: ["*New sale*", `Date: ${date}`, `Customer: ${contact.displayName}`, ...lines.map((line) => `• ${qty(line.quantity)} ${line.unitName} × ${line.itemName} @ ${money(line.unitPrice)}`), `Discount: ${money(discount)}`, `Total: ${money(tax.grandTotal)}${tax.taxRate ? ` (includes tax ${money(tax.taxTotal)})` : ""}`, settlement ? `Paid: ${settlement.label}` : "On credit", `Channel: ${channel.name}`, "", "Reply *yes* to post it."].join("\n") } };
}

async function draftPayment(direction: "received" | "made", args: ToolArgs): Promise<ToolResult> {
  const date = dateOf(text(args, "date"));
  const company = await resolveCompany();
  const channel = await resolveSalesChannel(text(args, "channel"));
  const contact = await resolveContact(company.id, text(args, "contact"));
  const amount = Number(text(args, "amount").replace(/^(?:rs\.?|pkr)\s*/i, "").replaceAll(",", ""));
  if (!Number.isFinite(amount) || amount <= 0) ask("How much?", { field: "amount" });
  const settlement = await resolveSettlement(company.id, text(args, "payment"), true);
  const fields: Record<string, string> = { saleType: channel.id, companyId: company.id, contactId: contact.id, amount: String(amount), paymentDate: date, paymentType: settlement!.type, [settlement!.field]: settlement!.id };
  return { draft: { tool: direction === "received" ? "record_payment_received" : "record_payment_made", fields, confirmation: [`*Payment ${direction}*`, `Date: ${date}`, `${direction === "received" ? "From" : "To"}: ${contact.displayName}`, `Amount: ${money(amount)}`, `${direction === "received" ? "Into" : "From"}: ${settlement!.label}`, `Channel: ${channel.name}`, "", "Reply *yes* to post it."].join("\n") } };
}

async function draftExpense(args: ToolArgs): Promise<ToolResult> {
  const date = dateOf(text(args, "date"));
  const company = await resolveCompany();
  const channel = await resolveSalesChannel(text(args,"channel"));
  const categoryName = text(args, "category");
  if (!categoryName) ask("Which expense category?", { field: "category" });
  const categories = (await getExpenseCategories()).filter((row) => row.companyId === company.id);
  const hits = bestMatches(categoryName, categories, (row) => row.name);
  if (hits.length === 0) ask(`No existing expense category matches "${categoryName}".`);
  if (hits.length > 1) ask(chooseFrom("expense category", hits.map((row) => row.name)), { field: "category", options: hits.map(row => row.name) });
  const amount = Number(text(args, "amount").replace(/^(?:rs\.?|pkr)\s*/i, "").replaceAll(",", ""));
  if (!Number.isFinite(amount) || amount <= 0) ask("How much?", { field: "amount" });
  const settlement = await resolveSettlement(company.id, text(args, "payment"), true);
  const category = hits[0]!;
  const fields: Record<string, string> = { saleType:channel.id, companyId: company.id, expenseCategoryId: category.id, amount: String(amount), expenseDate: date, settlementType: settlement!.type, [settlement!.field]: settlement!.id, notes: text(args, "notes") };
  return { draft: { tool: "record_expense", fields, confirmation: ["*New expense*", `Date: ${date}`, `${category.name} — ${money(amount)}`, `Paid from: ${settlement!.label}`, `Channel: ${channel.name}`, "", "Reply *yes* to post it."].join("\n") } };
}

async function draftPurchase(args: ToolArgs): Promise<ToolResult> {
  const date = dateOf(text(args, "date"));
  const company = await resolveCompany();
  const channel = await resolveSalesChannel(text(args, "channel"));
  const supplier = await resolveContact(company.id, text(args, "supplier"), "supplier");
  const lines = await resolveLines(company.id, readLines(args), true);
  const session = await getSession();
  const locations = (await getLocations()).filter((row) => !session?.warehouseIds.length || session.warehouseIds.includes(row.id));
  const locationHits = bestMatches(text(args, "location"), locations, (row) => row.name);
  if (locationHits.length !== 1) ask(locationHits.length ? chooseFrom("location", locationHits.map((row) => row.name)) : "Which location received the stock?", { field: "location", options: locationHits.length ? locationHits.map(row => row.name) : undefined });
  const types = (await getDocumentTypes()).filter((row) => row.companyId === company.id && row.active && row.affectsPayable);
  const type = types.find((row) => row.code === "PURCHASE_INVOICE") ?? (types.length === 1 ? types[0] : null);
  if (!type) ask("Set up a purchase invoice document type in the ERP first.");
  const settlement = await resolveSettlement(company.id, text(args, "payment"), false);
  const tax = await resolveDocumentTax(company.id, null, lines.map((line) => ({ itemId: line.itemId, lineTotal: line.quantity * line.unitPrice })), 0, 0);
  const fields: Record<string, string> = { saleType: channel.id, companyId: company.id, documentDate: date, contactId: supplier.id, locationId: locationHits[0].id, documentTypeMode: "existing", documentTypeId: String(type.id), linesJson: JSON.stringify(lines.map((line) => ({ itemId: line.itemId, itemName: line.itemName, unitId: line.unitId, unitName: line.unitName, quantity: String(line.quantity), unitPrice: String(line.unitPrice), unitCost: String(line.unitPrice) }))), isPaid: settlement ? "yes" : "no", settlementType: settlement?.type ?? "", ...(settlement ? { [settlement.field]: settlement.id } : {}) };
  return { draft: { tool: "create_stock_purchase", fields, confirmation: ["*New stock purchase*", `Date: ${date}`, `Supplier: ${supplier.displayName}`, `Location: ${locationHits[0].name}`, ...lines.map((line) => `• ${qty(line.quantity)} × ${line.itemName} @ ${money(line.unitPrice)}`), `Total: ${money(tax.grandTotal)}`, settlement ? `Paid: ${settlement.label}` : "On credit", `Channel: ${channel.name}`, "", "Reply *yes* to post it."].join("\n") } };
}

const tools: Tool[] = [
  { name: "identify_subject", run: identifySubject },
  { name: "item_request", run: itemRequest },
  { name: "contact_request", run: contactRequest },
  { name: "recent_payments", run: recentPayments },
  { name: "recent_purchases", run: args => recentPurchases(args) },
  { name: "delete_stock_purchase", run: args => recentPurchases(args, true) },
  { name: "collect_details", run: async args => ({ reply: ({ date: "What date should I use? Send YYYY-MM-DD, or say today.", items: "Which items and quantities?", contact: "Which customer or supplier?", amount: "What amount?", account: "Cash, credit, or which bank account?" } as Record<string, string>)[text(args, "field")] ?? "I’m holding these details. What would you like me to do with them?" }) },
  { name: "search_items", run: (args) => itemRates(text(args, "query"), args) },
  { name: "item_rates", run: (args) => itemRates(text(args, "item"), args) },
  { name: "item_stock", run: (args) => itemRates(text(args, "item"), args, true) },
  { name: "contact_balance", run: (args) => balance(text(args, "contact")) },
  { name: "party_ledger", run: args => partyLedger(text(args, "contact"), args) },
  { name: "outstanding_dues", run: () => dues() },
  { name: "sales_summary", run: (args) => { const from = dateOf(text(args, "from")); const to = dateOf(text(args, "to") || from); return salesSummary(from, to, from === to ? `on ${from}` : `${from} to ${to}`); } },
  { name: "invoice_summary", run: (args) => invoiceSummary(text(args, "number"), args) },
  { name: "run_report", run: async (args) => { const report = text(args, "report"); if (!isReportSlug(report)) return { reply: "Which report? " + REPORT_TYPES.map((row) => row.slug).join(", ") }; const result = await runReport(report as ReportSlug, { from: text(args, "from") || undefined, to: text(args, "to") || undefined }); return { reply: result.rows.length ? [`*${result.title}*`, ...result.rows.slice(0, 6).map((row) => result.columns.slice(0, 3).map((column) => String(row[column.key] ?? "—")).join(" · "))].join("\n") : "Nothing in that report." }; } },
  { name: "create_sale", run: draftSale },
  { name: "record_payment_received", run: (args) => draftPayment("received", args) },
  { name: "record_payment_made", run: (args) => draftPayment("made", args) },
  { name: "record_expense", run: draftExpense },
  { name: "create_stock_purchase", run: draftPurchase },
  { name: "unsupported_request", run: async () => ({ reply: "I can help with rates, stock, balances, dues, sales, invoices, and drafting sales, payments, expenses or stock purchases." }) },
];

const byName = new Map(tools.map((tool) => [tool.name, tool]));

export async function runTool(name: string, args: ToolArgs): Promise<ToolResult> {
  const tool = byName.get(name);
  if (!tool) return { reply: "I cannot do that." };
  if (!(await getSession())) return { reply: "I could not work out who you are." };
  try { return await tool.run(args); } catch (error) {
    if (error instanceof Ask) return { reply: error.message, awaiting: error.awaiting, choice: error.choice, readDraft: error.readDraft };
    console.error("[whatsapp-agent] tool failed", { tool: name, error: error instanceof Error ? error.message : "unknown" });
    return { reply: "I could not complete that. Try again or use the ERP." };
  }
}

// Posting remains inside the same guarded Server Actions as the web forms. The
// WhatsApp layer supplies only an already-reviewed FormData and the idempotency
// key tied to the inbound provider message.
export async function commitDraft(draft: PendingDraft): Promise<{ reply: string; outcome: "confirmed" | "refused" | "unknown"; proof?: OutboundReply["proof"]; retryDraft?: PendingDraft }> {
  const { executeCommand } = await import("@/lib/command-executor");
  const fields = { ...draft.fields, [OPERATION_ID_FIELD]: draft.operationId };
  let action: string;
  let args: unknown[];
  switch (draft.tool) {
    case "prepare_system_action": {
      if (!draft.action || !CONTRACTS[draft.action]?.write || !draft.args) return { reply: "That operation is unavailable. Start a new draft.", outcome: "refused" };
      action = draft.action;
      args = draft.args.map(decodeArgument);
      const input: Record<string, unknown> = {}, restoredFields: Record<string, string> = {};
      CONTRACTS[action].parameters.forEach((parameter, index) => {
        if (parameter.kind === "value") input[parameter.name] = args[index];
        if (parameter.kind === "form" && args[index] instanceof FormData) Object.assign(restoredFields, Object.fromEntries((args[index] as FormData).entries()));
      });
      const verified = contractArguments(action, input, restoredFields);
      if (verified.error) return { reply: `${verified.error} Please resend the request so I can prepare a fresh draft.`, outcome: "refused" };
      args = verified.args;
      CONTRACTS[action].parameters.forEach((parameter, index) => {
        if (parameter.kind === "form" && args[index] instanceof FormData) (args[index] as FormData).set(OPERATION_ID_FIELD, draft.operationId);
        if (parameter.name === "operationId") args[index] = draft.operationId;
      });
      break;
    }
    case "delete_stock_purchase":
      action = "purchases.deleteStockPurchase"; args = [null, form(fields)];
      break;
    case "create_sale":
      action = "sales.createSale"; args = [null, form(fields)];
      break;
    case "record_payment_received":
      action = "payments.createPayment"; args = ["received", null, form(fields)];
      break;
    case "record_payment_made":
      action = "payments.createPayment"; args = ["made", null, form(fields)];
      break;
    case "record_expense":
      action = "expenses.createExpense"; args = [null, form(fields)];
      break;
    case "create_stock_purchase":
      action = "purchases.createStockPurchase"; args = [null, form(fields)];
      break;
    default:
      return { reply: "That draft is no longer supported. Please start again.", outcome: "refused" };
  }
  const hex = createHash("sha256").update(draft.operationId).digest("hex").slice(0, 32);
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  const reply = await executeCommand({ id, userId: draft.userId, action, args: args.map(encodeArgument), path: "/whatsapp", label: draft.confirmation,
    revisions: draft.revisions, version: 1, createdAt: Date.now(), updatedAt: Date.now(), status: "pending", attempts: 0 }, draft.userId);
  if (reply.result.error === DUPLICATE_OPERATION_MESSAGE) return { reply: "This operation was already saved.", outcome: "confirmed" };
  if (reply.result.needsConfirmation) {
    const confirmation = `${reply.result.error}\n\nReply *yes* to confirm this effect, or *cancel* to stop.`;
    return { reply: confirmation, outcome: "refused", retryDraft: { ...draft, tool: "prepare_system_action", action, fields: {}, args: confirmedArguments(action, args.map(encodeArgument)), operationId: `${draft.operationId}-reviewed`, confirmation } };
  }
  const recordId = typeof reply.result.id === "string" ? reply.result.id : undefined;
  const proof: OutboundReply["proof"] = reply.outcome === "confirmed" && sendsProof(action) ? recordId && /^(sales|payments|purchases|expenses|quotations|returns|stock-transfers|stock-adjustments|stock-conversions)\./.test(action) ? { kind: action.startsWith("expenses.") ? "expense" : "document", id: recordId } : { kind: "operation", id } : undefined;
  const completed = /\.(?:delete|cancel)/.test(action) ? "Deleted successfully." : "Saved successfully.";
  return { reply: reply.result.error || `${completed}${recordId ? `\nRecord: ${recordId}` : ""}`, outcome: reply.outcome, ...(proof ? { proof } : {}) };
}
