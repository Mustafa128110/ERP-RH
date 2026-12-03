import { validDate } from "./conversation";
import { parseCommand } from "./commands";
export type FastIntent = { name: string; args: Record<string, unknown> };

export function parseTrade(text: string): FastIntent | null {
  const kind = /^(?:(?:record|make|create|add)\s+(?:a\s+)?)?(stock purchase|purchase|sale)\b/i.exec(text.trim());
  if (!kind) return null;
  const purchase = kind[1].toLowerCase() !== "sale", args: Record<string, unknown> = {};
  let rest = text.trim().slice(kind[0].length).replace(/^\s*(?:of|for)\s+/i, "").trim();
  const date = /\b(\d{4}-\d{2}-\d{2})\b/.exec(rest);
  if (date && validDate(date[1])) { args.date = date[1]; rest = rest.replace(date[0], ""); }
  const discount = /(?:\bdiscount\s*(?:of\s*)?(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*discount\b)/i.exec(rest);
  if (discount) { args.discount = Number(discount[1] ?? discount[2]); rest = rest.replace(discount[0], ""); }
  const contact = new RegExp(`\\b${purchase ? "from" : "(?:to|for)"}\\s+(.+?)(?=\\s+(?:at|@|on|dated|cash|credit|paid|and)\\b|[,;]|$)`, "i").exec(rest);
  if (contact) { args[purchase ? "supplier" : "customer"] = contact[1].trim(); rest = rest.replace(contact[0], ""); }
  const payment = /\b(cash|credit|unpaid)\b/i.exec(rest);
  if (payment) { args.payment = payment[1].toLowerCase(); rest = rest.replace(payment[0], ""); }
  rest = rest.replace(/\s+and\s*$/i, "").trim();
  const lines: Record<string, unknown>[] = [];
  for (const piece of rest.split(/[,;\n]|\s+and\s+(?=\S)/i).map(part => part.trim()).filter(Boolean)) {
    // Both counter shorthand and quantity-first WhatsApp wording.
    const byName = /^(.+?)\s+(\d+(?:\.\d+)?)\s*([\p{L}.]+)?\s*(?:@|at\s+(?:the\s+)?(?:rate\s+(?:of\s+)?)?)(\d+(?:\.\d+)?)\s*$/iu.exec(piece);
    const byQuantity = /^(\d+(?:\.\d+)?)\s*(kg|kgs|kilograms?|pcs?|pieces?|tons?|bags?|dozens?)?\s+(.+?)\s*(?:@|at\s+(?:the\s+)?(?:rate\s+(?:of\s+)?)?)(\d+(?:\.\d+)?)\s*$/i.exec(piece);
    if (byName) lines.push({ item: byName[1].trim(), quantity: Number(byName[2]), ...(byName[3] ? { unit: byName[3] } : {}), unitPrice: Number(byName[4]) });
    else if (byQuantity) lines.push({ item: byQuantity[3].trim(), quantity: Number(byQuantity[1]), ...(byQuantity[2] ? { unit: byQuantity[2] } : {}), unitPrice: Number(byQuantity[4]) });
    else if (piece.replace(/\b(?:and|on|dated)\b/g, "").trim()) return null;
  }
  if (lines.length) args.lines = lines;
  return { name: purchase ? "create_stock_purchase" : "create_sale", args };
}

export function fastIntent(raw: string): FastIntent | null {
  const text = raw.trim().replace(/[?!]+$/, "").replace(/^(?:(?:please|kindly|can you|could you|give(?: me)?|show(?: me)?|tell(?: me)?)\s+)+/i, "");
  const payment = /\b(?:last|latest|recent)\s*(\d+)?\s*payments?\b.*?\b(to|from|of|for)\s+(.+)$/i.exec(text);
  if (payment) return { name: "recent_payments", args: { contact: payment[3], limit: Number(payment[1] || 4), ...(payment[2].toLowerCase() === "to" ? { direction: "made" } : payment[2].toLowerCase() === "from" ? { direction: "received" } : {}) } };
  const deleted = /^(?:delete|remove)\s+(?:the\s+)?(?:last|latest)\s+(.*?)\b(?:stock\s+)?purchase\s+from\s+(.+)$/i.exec(text);
  if (deleted) return { name: "delete_stock_purchase", args: { supplier: deleted[2], item: deleted[1].trim().replace(/\bstock\b/gi, "").trim() } };
  const purchase = /\b(?:last|latest|recent)\s*(\d+)?\s*(stock\s+purchase|purchases?|item\s+(?:purchased|bought))\s+(?:from|of)\s+(.+)$/i.exec(text);
  if (purchase) return { name: "recent_purchases", args: { supplier: purchase[3], limit: Number(purchase[1] || 1), lastItem: /^item/i.test(purchase[2]) } };
  const balance = /^balance\s+(?:(?:of|for)\s+)?(.+)$/i.exec(text);
  if (balance) return { name: "contact_balance", args: { contact: balance[1] } };
  const ledger = /^(?:ledger|statement)\s+(?:(?:of|for)\s+)?(.+)$/i.exec(text);
  if (ledger) {
    let contact = ledger[1];
    const period = /\s+(?:(?:for|during)\s+)?(last week|last month|all history)$/i.exec(contact);
    if (period) return { name: "party_ledger", args: { contact: contact.slice(0, period.index).trim(), period: period[1].toLowerCase() === "all history" ? "all" : period[1].toLowerCase() } };
    const dates = contact.match(/\d{4}-\d{2}-\d{2}/g);
    if (dates?.length === 2) { contact = contact.replace(/\s+(?:from|for)\s+\d{4}-.*$/, "").trim(); return { name: "party_ledger", args: { contact, from: dates[0], to: dates[1] } }; }
    return { name: "party_ledger", args: { contact } };
  }
  const trade = parseTrade(text);
  if (trade) return trade;
  // Explicit commands always take precedence over a bare-name lookup.
  const command = parseCommand(text);
  if (command.kind === "rate") return { name: "item_rates", args: { item: command.query } };
  if (command.kind === "stock") return { name: "item_stock", args: { item: command.query } };
  if (command.kind === "items") return { name: "search_items", args: { query: command.query } };
  if (command.kind === "agent" && /^[\p{L}\p{N} ./'"-]{2,80}$/u.test(text) && text.split(/\s+/).length <= 5 && !/\b(yes|no|hello|hi|help|thanks|today|yesterday|balance|ledger|sale|purchase|payment|delete|what|when|how|why|all|more|next|week|month|cash|credit)\b/i.test(text) && !/^\d/.test(text)) return { name: "identify_subject", args: { query: text } };
  return null;
}
