// Pure conversation contracts; these are also exercised without an AI key.
export type WorkingDraft = { tool: string; args: Record<string, unknown> };
export type Clarification = { field: string; options?: string[]; lineIndex?: number; jsonField?: "inputJson" | "fieldsJson" };
export type ItemChoice = { tool: string; argument: string; options: { id: string; name: string; label: string }[]; query: string; offset: number; args?: Record<string, unknown>; resolveToName?: boolean };
export const WRITE_TOOLS = new Set(["create_sale", "create_stock_purchase", "record_payment_received", "record_payment_made", "record_expense", "create_quotation", "create_stock_transfer", "create_stock_adjustment", "record_cash_transfer", "create_sales_return", "delete_stock_purchase", "prepare_system_action"]);
export function settlementName(value: string): string {
  return value.trim().replace(/^(?:(?:by|via|through|using|from|with)\s+)+/i, "").trim();
}

export function mergeDraft(previous: WorkingDraft | null, tool: string, supplied: Record<string, unknown>): WorkingDraft {
  const args = previous?.tool === tool || previous?.tool === "collect_details" && ["create_sale", "create_stock_purchase"].includes(tool) ? { ...previous.args } : {};
  for (const [key, value] of Object.entries(supplied)) {
    if (value === undefined || value === null || value === "") continue;
    // The model sends a complete accumulated lines array. An empty extraction
    // must never erase the items already collected from earlier messages.
    if (key === "lines" && Array.isArray(value) && !value.length) continue;
    if (key === "lines" && Array.isArray(value) && Array.isArray(args.lines) && supplied.replaceLines !== true) {
      const lines = args.lines.map(line => ({ ...line }));
      for (const line of value) {
        const name = String(line?.item ?? "").trim().toLowerCase();
        const unit = String(line?.unit ?? "").trim().toLowerCase();
        const index = lines.findIndex(row => String(row.item ?? "").trim().toLowerCase() === name && String(row.unit ?? "").trim().toLowerCase() === unit);
        if (index >= 0) lines[index] = { ...lines[index], ...line };
        else lines.push(line);
      }
      args.lines = lines;
      continue;
    }
    if ((key === "inputJson" || key === "fieldsJson") && typeof value === "string" && typeof args[key] === "string") {
      try { args[key] = JSON.stringify({ ...JSON.parse(args[key] as string), ...JSON.parse(value) }); continue; } catch { /* Validation reports malformed JSON later. */ }
    }
    args[key] = value;
  }
  return { tool, args };
}

export function clarifyDraft(message: string, draft: WorkingDraft, awaiting: Clarification, today: string): WorkingDraft | null {
  const raw = awaiting.field === "payment" ? settlementName(message) : message.trim();
  let value: unknown = raw;
  if (awaiting.options?.length) {
    const index = /^#?(\d+)$/.exec(raw);
    const matches = awaiting.options.filter(option => option.toLowerCase() === raw.toLowerCase());
    value = index ? awaiting.options[Number(index[1]) - 1] : matches.length === 1 ? matches[0] : undefined;
    if (value === undefined) return null;
  } else if (["date", "from", "to"].includes(awaiting.field) || /Date$/.test(awaiting.field)) {
    value = /^(today|aaj|aj)$/i.test(raw) ? today : raw;
    if (!validDate(String(value))) return null;
  } else if (["quantity", "unitPrice", "amount"].includes(awaiting.field)) {
    if (!/^\d+(?:\.\d+)?$/.test(raw)) return null;
    value = awaiting.field === "amount" ? raw : Number(raw);
  } else if (!/^[\p{L}\p{N} .&'()/-]{1,100}$/u.test(raw) || /\b(create|record|sale|purchase|payment|expense|rate|stock|add)\b/i.test(raw)) return null;
  const args = { ...draft.args };
  if (awaiting.jsonField) {
    try { args[awaiting.jsonField] = JSON.stringify({ ...JSON.parse(String(args[awaiting.jsonField] ?? "{}")), [awaiting.field]: value }); }
    catch { return null; }
  } else if (awaiting.lineIndex !== undefined && Array.isArray(args.lines)) {
    args.lines = args.lines.map((line, index) => index === awaiting.lineIndex ? { ...line, [awaiting.field]: value } : line);
  } else args[awaiting.field] = value;
  return { tool: draft.tool, args };
}

export function validDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

export function choiceSelection(message: string, choice: ItemChoice): { tool: string; args: Record<string, unknown> } | null {
  const value = message.trim();
  if (/^(more|next|next page)$/i.test(value)) return { tool: choice.tool, args: { [choice.argument]: choice.query, offset: choice.offset + choice.options.length } };
  const number = /^#?(\d+)$/.exec(value);
  const matches = choice.options.filter(row => row.id.toLowerCase() === value.toLowerCase() || row.label.toLowerCase() === value.toLowerCase() || row.name.toLowerCase() === value.toLowerCase() || row.label.match(/\[([^\]]+)\]/)?.[1].toLowerCase() === value.toLowerCase());
  const selected = number ? choice.options[Number(number[1]) - 1] : matches.length === 1 ? matches[0] : undefined;
  return selected ? { tool: choice.tool, args: { ...choice.args, [choice.argument]: choice.resolveToName ? selected.name : choice.query, ...(!choice.resolveToName ? { selectedId: selected.id } : {}) } } : null;
}
