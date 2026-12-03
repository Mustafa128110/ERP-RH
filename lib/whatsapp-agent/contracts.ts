import generated from "./action-contracts.json";
import { validDate } from "./conversation";
export type Schema = { type?: string; enum?: unknown[]; properties?: Record<string, Schema>; required?: string[]; items?: Schema; anyOf?: Schema[] };
export type Contract = { write: boolean; parameters: { name: string; kind: string; optional: boolean; schema?: Schema }[]; formFields?: string[] };
export const CONTRACTS = generated as unknown as Record<string, Contract>;
const DELETE_FIELDS: Record<string, string> = { "purchases.deleteStockPurchase": "documentId", "sales.deleteSale": "documentId", "payments.deletePayment": "paymentId", "quotations.deleteQuotation": "documentId", "stock-transfers.deleteStockTransfer": "documentId", "stock-adjustments.deleteStockAdjustment": "documentId", "stock-adjustments.approveStockAdjustment": "documentId", "returns.cancelSalesReturn": "documentId" };

export function normalizeContractInput(action: string, supplied: Record<string, unknown>, provided: Record<string, string>) {
  const contract = CONTRACTS[action], input = { ...supplied }, fields = { ...provided };
  const valueParameters = new Set(contract?.parameters.filter(parameter => parameter.kind === "value").map(parameter => parameter.name));
  for (const [key, value] of Object.entries(input)) {
    if (/^_?prevState$|^_?revision$/i.test(key)) { delete input[key]; continue; }
    if (contract?.parameters.some(parameter => parameter.kind === "form") && !valueParameters.has(key) && contract.formFields?.includes(key)) {
      if (!Object.hasOwn(fields, key)) fields[key] = typeof value === "object" ? JSON.stringify(value) : String(value ?? "");
      delete input[key];
    }
  }
  for (const key of Object.keys(fields)) if (/^_?prevState$|^_?revision$/i.test(key)) delete fields[key];
  return { input, fields };
}

export function schemaError(value: unknown, schema: Schema, path: string): string | null {
  if (schema.anyOf) return schema.anyOf.some(part => !schemaError(value, part, path)) ? null : `Check ${path}.`;
  if (schema.enum && !schema.enum.includes(value)) return `${path}: choose ${schema.enum.join(", ")}.`;
  if (schema.type === "array") {
    if (!Array.isArray(value)) return `${path} must be a list.`;
    if (value.length > 200) return "Send at most 200 rows in one entry.";
    for (let i = 0; i < value.length; i++) { const error = schemaError(value[i], schema.items ?? {}, `${path}[${i + 1}]`); if (error) return error; }
  } else if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return `${path} must contain fields.`;
    const object = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (object[key] === undefined || object[key] === null) return `What is ${path}.${key}?`;
    for (const [key, item] of Object.entries(object)) {
      if (schema.properties && !Object.hasOwn(schema.properties, key)) return `Unknown field ${path}.${key}.`;
      const error = schemaError(item, schema.properties?.[key] ?? {}, `${path}.${key}`); if (error) return error;
    }
  } else if (schema.type && typeof value !== schema.type) return `Check ${path} (${schema.type}).`;
  if (typeof value === "number" && !Number.isFinite(value)) return `Check ${path}.`;
  if (typeof value === "string" && /Date$/.test(path) && value && !validDate(value)) return `What date for ${path}? Use YYYY-MM-DD.`;
  return null;
}

export function contractArguments(action: string, input: Record<string, unknown>, fields: Record<string, string> = {}): { args: unknown[]; error?: string } {
  const contract = CONTRACTS[action];
  if (!contract) return { args: [], error: "That system operation is unavailable." };
  ({ input, fields } = normalizeContractInput(action, input, fields));
  const identity = DELETE_FIELDS[action];
  if (identity && !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(fields[identity] ?? "")) return { args: [], error: "Choose the actual document to delete or change before confirming." };
  const args: unknown[] = [];
  for (const param of contract.parameters) {
    if (param.kind === "state") args.push(null);
    else if (param.kind === "form") {
      const form = new FormData();
      for (const [key, value] of Object.entries(fields)) {
        if (typeof value !== "string") return { args: [], error: `Check ${key}.` };
        if (/Date$/.test(key) && value && !validDate(value)) return { args: [], error: `What date for ${key}? Use YYYY-MM-DD.` };
        form.set(key, value);
      }
      args.push(form);
    } else {
      const value = input[param.name];
      if (value === undefined && param.optional) { args.push(undefined); continue; }
      if (value === undefined) return { args: [], error: `What is ${param.name}?` };
      const error = schemaError(value, param.schema ?? {}, param.name);
      if (error) return { args: [], error };
      args.push(value);
    }
  }
  return { args };
}
