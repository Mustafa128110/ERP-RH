import "server-only";
const executeRead: typeof import("@/lib/command-executor").executeRead = async (...args) => (await import("@/lib/command-executor")).executeRead(...args);
import { encodeArgument } from "@/lib/command-protocol";
import { CONTRACTS, contractArguments, normalizeContractInput } from "./contracts";
import type { ToolArgs, ToolResult } from "./tools";
import { rankedMatches } from "./match";
import { bestMatches, chooseFrom } from "./match";
import { getBankAccountOptions, getBrands, getCashAccountOptions, getCategories, getCompanies, getContactOptions, getDocumentTypes, getExpenseCategories, getItemOptions, getLocations, getUnits } from "@/lib/queries/lookups";
import { snapshotFields } from "./form-snapshot";
import { SETTING_DEFS } from "@/lib/setting-constants";
import { operationLabel, recordLines } from "./format-records";
import { redact } from "./retrieval-safety";

export type Evidence = { revisions: Record<string, string>; names: Record<string, string>; records?: Record<string, Record<string, unknown>> };
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const string = (value: unknown) => typeof value === "string" ? value : "";
const UUID = /[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/gi;

export function rememberEvidence(value: unknown, evidence: Evidence): void {
  if (Array.isArray(value)) value.forEach(row => rememberEvidence(row, evidence));
  else if (value && typeof value === "object") {
    const row = value as Record<string, unknown>;
    if (typeof row.id === "string") {
      evidence.names[row.id] = string(row.displayName) || string(row.name) || string(row.number) || row.id;
      (evidence.records ??= {})[row.id] = row;
    }
    for (const [key, reference] of Object.entries(row)) {
      if (/Id$/.test(key) && typeof reference === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(reference)) evidence.names[reference] ??= `${key.replace(/Id$/, "")} (${reference})`;
    }
    Object.values(row).forEach(child => { if (child && typeof child === "object") rememberEvidence(child, evidence); });
  }
}

class ResolveQuestion extends Error {}
const LOOKUPS: Record<string, () => Promise<unknown[]>> = {
  companyId: getCompanies, contactId: getContactOptions, itemId: getItemOptions, unitId: getUnits, baseUnitId: getUnits,
  categoryId: getCategories, brandId: getBrands, locationId: getLocations, fromLocationId: getLocations, toLocationId: getLocations,
  bankAccountId: getBankAccountOptions, cashAccountId: getCashAccountOptions, expenseCategoryId: getExpenseCategories, documentTypeId: getDocumentTypes,
};

async function resolveReferences(value: unknown, action: string, evidence: Evidence, key = "", cache = new Map<string, unknown[]>()): Promise<unknown> {
  if (Array.isArray(value)) return Promise.all(value.map(child => resolveReferences(child, action, evidence, key, cache)));
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [field, child] of Object.entries(value)) output[field] = await resolveReferences(child, action, evidence, field, cache);
    return output;
  }
  if (typeof value !== "string" || !value) return value;
  if (key.endsWith("Json")) {
    try { return JSON.stringify(await resolveReferences(JSON.parse(value), action, evidence, "", cache)); } catch (error) { if (error instanceof ResolveQuestion) throw error; return value; }
  }
  const lookup = LOOKUPS[key];
  if (lookup) {
    const rows = cache.get(key) ?? await lookup(); cache.set(key, rows);
    const exactId = rows.find(row => object(row).id === value);
    const label = (row: unknown) => { const record = object(row); return [record.displayName ?? record.name, record.sku].filter(Boolean).join(" "); };
    const hits = exactId ? [exactId] : bestMatches(value, rows, label);
    if (hits.length !== 1) throw new ResolveQuestion(hits.length ? chooseFrom(key.replace(/Id$/, ""), hits.map(label)) : `No accessible ${key.replace(/Id$/, "")} matches "${value}".`);
    const row = object(hits[0]); rememberEvidence([row], evidence);
    return row.id;
  }
  // Document IDs and record IDs are resolved from a real, permission-checked
  // read of the same module. Never search a different company's raw tables.
  if (/^(id|documentId|sourceDocumentId|saleDocumentId|paymentId|expenseId|survivorId|itemIds|contactIds)$/.test(key)) {
    if (Object.hasOwn(evidence.names, value)) return value;
    const moduleName = /sourceDocumentId|saleDocumentId/.test(key) ? "sales" : action.split(".")[0];
    const defaultRead: Record<string, string> = { sales: "sales.listSales", purchases: "purchases.listStockPurchases", payments: "payments.listPayments", expenses: "expenses.listExpenses", products: "products.listProductsWithRates", contacts: "contacts.listContacts", quotations: "quotations.listQuotations", returns: "sales.listSales", "stock-transfers": "stock-transfers.listStockTransfers", "stock-adjustments": "stock-adjustments.listStockAdjustments", "stock-conversions": "stock-conversions.listStockConversions", "market-purchases": "market-purchases.listMarketPurchaseRequests", roles: "roles.listRoles", taxes: "taxes.listTaxes", units: "units.listUnits", categories: "categories.listCategoryTree", brands: "brands.listBrands", locations: "locations.listLocations", "unit-conversions": "unit-conversions.listUnitConversions" };
    const read = defaultRead[moduleName];
    if (read) {
      const result = await executeRead(read, []);
      Object.assign(evidence.revisions, result.revisions);
      const rows = Array.isArray(result.result) ? result.result : [];
      const byId = rows.find(row => object(row).id === value);
      const label = (row: unknown) => { const record = object(row); return string(record.number) || string(record.displayName) || string(record.name); };
      const hits = byId ? [byId] : bestMatches(value, rows, label);
      if (hits.length === 1) { rememberEvidence(hits, evidence); return object(hits[0]).id; }
      throw new ResolveQuestion(hits.length ? chooseFrom("record", hits.map(label)) : `No accessible record matches "${value}".`);
    }
  }
  return value;
}



const REQUIRED_FORMS: Record<string, string[]> = {
  "sales.createSale": ["companyId", "documentDate", "contactId", "linesJson"],
  "purchases.createStockPurchase": ["companyId", "documentDate", "contactId", "locationId", "documentTypeId", "linesJson"],
  "payments.createPayment": ["companyId", "paymentDate", "contactId", "amount", "paymentType"],
  "expenses.createExpense": ["companyId", "expenseDate", "expenseCategoryId", "amount", "settlementType"],
  "quotations.createQuotation": ["companyId", "documentDate", "contactId", "linesJson"],
  "returns.createSalesReturn": ["sourceDocumentId", "documentDate", "returnMode"],
  "stock-transfers.createStockTransfer": ["companyId", "documentDate", "fromLocationId", "toLocationId", "linesJson"],
  "stock-adjustments.createStockAdjustment": ["companyId", "documentDate", "locationId", "reason", "linesJson"],
  "transfers.createCashTransfer": ["companyId", "documentDate", "fromAccount", "toAccount", "amount"],
  "ledger.createOpeningBalanceEntry": ["companyId", "documentDate", "contactId", "direction", "amount"],
};

export async function systemRetrieval(name: string, args: ToolArgs, evidence: Evidence): Promise<unknown> {
  try {
    if (name === "discover_capabilities") {
      const moduleName = string(args.module).toLowerCase();
      const entries = Object.entries(CONTRACTS).filter(([key]) => !moduleName || key.toLowerCase().includes(moduleName));
      return moduleName ? Object.fromEntries(entries) : { operations: entries.map(([action]) => action) };
    }
    const action = string(args.action), contract = CONTRACTS[action];
    if (!contract || contract.write) return { error: "Choose a registered read operation." };
    const input = await resolveReferences(object(JSON.parse(string(args.inputJson) || "{}")), action, evidence);
    const prepared = contractArguments(action, object(input));
    if (prepared.error) return { error: prepared.error };
    const result = await executeRead(action, prepared.args.map(encodeArgument));
    Object.assign(evidence.revisions, result.revisions);
    let data = redact(result.result);
    if (Array.isArray(data)) {
      if (string(args.query)) data = rankedMatches(string(args.query), data, row => Object.entries(object(row)).filter(([key, val]) => typeof val === "string" && !/id|revision/i.test(key)).map(([, val]) => val).join(" "));
      const rows = data as unknown[], offset = Math.max(0, Math.floor(Number(args.offset) || 0));
      const page = rows.slice(offset, offset + 12);
      rememberEvidence(page, evidence);
      return { total: rows.length, offset, nextOffset: offset + page.length < rows.length ? offset + page.length : null, records: page };
    }
    rememberEvidence(data, evidence);
    return data;
  } catch (error) { return { error: error instanceof ResolveQuestion ? error.message : "This information could not be retrieved with your current access. Check the request or try again." }; }
}

export async function prepareSystemAction(args: ToolArgs, evidence: Evidence): Promise<ToolResult> {
  try {
    const action = string(args.action), contract = CONTRACTS[action];
    if (!contract?.write) return { reply: "Choose a registered write operation." };
    const normalized = normalizeContractInput(action, object(JSON.parse(string(args.inputJson) || "{}")), object(JSON.parse(string(args.fieldsJson) || "{}")) as Record<string, string>);
    const input = object(await resolveReferences(normalized.input, action, evidence));
    let fields = object(await resolveReferences(normalized.fields, action, evidence)) as Record<string, string>;
    delete fields.operationId;
    const requestedFields = { ...fields };
    if (action === "settings.saveSettings" && typeof input.companyId === "string") {
      const read = await executeRead("settings.getSettings", [input.companyId]);
      const existing = object(read.result);
      const defaults = Object.fromEntries(SETTING_DEFS.map(def => [def.key, def.kind === "boolean" ? existing[def.key] === "true" ? "on" : "" : String(existing[def.key] ?? "")]));
      fields = { ...defaults, ...fields };
    } else if (action.split(".")[1]?.startsWith("update") && contract.parameters.some(param => param.kind === "form")) {
      const detailReads: Record<string, string> = { sales: "sales.getSale", purchases: "purchases.getStockPurchase", payments: "payments.getPayment", contacts: "contacts.getContact", companies: "companies.getCompany", categories: "categories.getCategory", units: "units.getUnit", taxes: "taxes.getTax", quotations: "quotations.getQuotation", "stock-transfers": "stock-transfers.getStockTransfer", "stock-conversions": "stock-conversions.getStockConversion", "unit-conversions": "unit-conversions.getUnitConversion", roles: "roles.getRoleForEdit" };
      const target = contract.parameters.find(param => param.kind === "value" && /^(id|.*Id)$/.test(param.name));
      const id = target && string(input[target.name]);
      if (!id) return { reply: "Which existing record should I update?" };
      const read = detailReads[action.split(".")[0]];
      let current = evidence.records?.[id];
      if (read) {
        const result = await executeRead(read, [id]);
        Object.assign(evidence.revisions, result.revisions);
        rememberEvidence(result.result, evidence);
        current = result.result ? object(result.result) : undefined;
      }
      if (!current) return { reply: "Retrieve that record's current details before editing it." };
      fields = { ...snapshotFields(action, current), ...fields };
    }
    for (const field of REQUIRED_FORMS[action] ?? []) {
      if (!fields[field] || (field.endsWith("Json") && fields[field] === "[]")) return { reply: `What is the ${field.replace(/([A-Z])/g, " $1").replace(/Json$/, "").toLowerCase()}?`, awaiting: { field, jsonField: "fieldsJson" } };
    }
    const prepared = contractArguments(action, input, fields);
    if (prepared.error) return { reply: prepared.error };
    const encoded = prepared.args.map(encodeArgument);
    for (const id of JSON.stringify(encoded).match(UUID) ?? []) {
      if (!Object.hasOwn(evidence.names, id)) return { reply: "Retrieve the selected records first so I can verify their names and versions." };
    }
    if (contract.parameters.some(p => p.kind === "form") && /create|setPartyOpening|setContactBalance/i.test(action)) {
      const dateKey = contract.formFields?.find(key => /^(document|payment|expense|cheque)Date$/.test(key));
      if (dateKey && !fields[dateKey]) return { reply: `What is the ${dateKey.replace(/([A-Z])/g, " $1").toLowerCase()}? Use YYYY-MM-DD.`, awaiting: { field: dateKey, jsonField: "fieldsJson" } };
    }
    const isUpdate = /^(update|saveSettings)/.test(action.split(".")[1] ?? "");
    const shown = recordLines({ ...input, ...(isUpdate ? requestedFields : fields) }, evidence.names).join("\n");
    if (shown.length > 3000) return { reply: "That entry is too large to review safely in one WhatsApp message. Split it into smaller entries." };
    const selectedIds = new Set(JSON.stringify(encoded).match(UUID) ?? []);
    const revisions = Object.fromEntries(Object.entries(evidence.revisions).filter(([key]) => selectedIds.has(key.slice(key.indexOf(":") + 1))));
    return { draft: { tool: "prepare_system_action", fields: {}, action, args: encoded, revisions, confirmation: `*${operationLabel(action)}*\n${shown}\n\nReply *yes* to submit this operation.` } };
  } catch (error) { return { reply: error instanceof ResolveQuestion ? error.message : "I need the operation details in the system's expected format. Nothing has been submitted." }; }
}
