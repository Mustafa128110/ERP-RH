import type { ItemChoice } from "./conversation";

export function subjectMenu(kind: "contact" | "item", label: string, args: Record<string, unknown>): { reply: string; choice: ItemChoice } {
  const options = kind === "contact"
    ? [{ id: "balance", name: "balance", label: "Balance by channel" }, { id: "ledger", name: "ledger", label: "Ledger / statement" }, { id: "payments", name: "payments", label: "Recent payments" }, { id: "purchases", name: "purchases", label: "Recent purchases" }]
    : [{ id: "rates", name: "rate", label: "Rates (last purchase and current selling)" }, { id: "stock", name: "stock", label: "Stock by location" }];
  return { reply: [`*${label}*`, `What would you like to know about this ${kind}?`, ...options.map((option, index) => `${index + 1}. ${option.label}`)].join("\n"), choice: { tool: kind === "contact" ? "contact_request" : "item_request", argument: "request", query: "", args, resolveToName: true, offset: 0, options } };
}
