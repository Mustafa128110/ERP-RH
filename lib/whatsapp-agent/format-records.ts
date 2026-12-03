import { money } from "@/lib/format";

const hidden = /^(?:_revision|revision|createdBy|updatedBy|approvedBy|cancelledBy|supabaseAuthId)$/;
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
export const fieldLabel = (key: string) => key.replace(/Json$/, "").replace(/Id$/, "").replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, char => char.toUpperCase());

function displayValue(key: string, value: unknown, names: Record<string, string>): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "string" && names[value]) return names[value];
  if (typeof value === "string" && uuid.test(value)) return "Selected record";
  if (/^(?:amount|grandTotal|subtotal|discountTotal|shippingTotal|taxTotal|paidAmount|unitPrice|unitCost|salesRate|balance|debit|credit)$/.test(key) && Number.isFinite(Number(value))) return money(Number(value));
  return String(value);
}

export function recordLines(value: unknown, names: Record<string, string> = {}, depth = 0): string[] {
  if (Array.isArray(value)) return value.flatMap((row, index) => [`${index + 1}.`, ...recordLines(row, names, depth + 1)]);
  if (!value || typeof value !== "object") return [displayValue("", value, names)];
  const lines: string[] = [];
  for (const [key, child] of Object.entries(value)) {
    if (hidden.test(key) || (key === "id" && typeof child === "string" && uuid.test(child))) continue;
    if (key.endsWith("Json") && typeof child === "string") {
      try { lines.push(`${fieldLabel(key)}:`, ...recordLines(JSON.parse(child), names, depth + 1)); continue; } catch { /* Free text remains data. */ }
    }
    if (child && typeof child === "object") lines.push(`${fieldLabel(key)}:`, ...recordLines(child, names, depth + 1));
    else lines.push(`${depth ? "  " : ""}${fieldLabel(key)}: ${displayValue(key, child, names)}`);
  }
  return lines;
}

export function formatRetrieval(value: unknown, names: Record<string, string> = {}): string {
  if (value === null || value === undefined) return "There are no records for this request.";
  if (value && typeof value === "object" && "error" in value) return String(value.error);
  if (value && typeof value === "object" && "records" in value && Array.isArray(value.records)) {
    const page = value as { total: number; offset: number; nextOffset: number | null; records: unknown[] };
    return [`*${page.total} matching record(s)*`, ...recordLines(page.records, names), ...(page.nextOffset !== null ? ["More records are available. Ask for the next page or narrow the name."] : [])].join("\n");
  }
  const lines = recordLines(value, names);
  return lines.length ? lines.join("\n") : "There are no records for this request.";
}

export function operationLabel(action: string): string {
  return fieldLabel(action.split(".")[1] ?? action).replace(/Batch$/, "").trim();
}
