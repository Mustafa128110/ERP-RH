// Translate existing editor values back to the web form's wire format before
// applying a small requested edit. Missing fields must not clear saved data.
export function snapshotFields(action: string, current: Record<string, unknown>): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(current)) {
    if (value === null || value === undefined) fields[key] = "";
    else if (typeof value === "boolean") fields[key] = value ? "on" : "";
    else if (typeof value === "string" || typeof value === "number") fields[key] = String(value);
  }
  if (Array.isArray(current.lines)) fields.linesJson = JSON.stringify(current.lines);
  if (action === "sales.updateSale") {
    fields.isPaid = String(current.salePaidMode ?? (current.isPaid ? "yes" : "no"));
    if (Array.isArray(current.paymentParts)) fields.paymentsJson = JSON.stringify(current.paymentParts);
  }
  if (action === "purchases.updateStockPurchase") {
    fields.isPaid = String(current.purchasePaidMode ?? (current.isPaid ? "yes" : "no"));
    fields.paidAmount = String(current.purchaseSettlementAmount ?? current.paidAmount ?? "0");
    fields.documentTypeMode = "existing";
  }
  if (action === "payments.updatePayment") fields.paymentDate = String(current.paymentDate ?? current.documentDate ?? "");
  return fields;
}
