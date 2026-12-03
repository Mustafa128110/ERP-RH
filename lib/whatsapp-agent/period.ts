import { validDate } from "./conversation";
export function statementPeriod(args: Record<string, unknown>, today: string): { from?: string; to?: string; label: string } | null {
  if (typeof args.from === "string" && typeof args.to === "string" && validDate(args.from) && validDate(args.to) && args.from <= args.to) return { from: args.from, to: args.to, label: `${args.from} to ${args.to}` };
  const period = String(args.period ?? "").trim().toLowerCase();
  if (/^(all|all history|everything)$/.test(period)) return { label: "All history" };
  const days = /^(last week|week|7 days|last 7 days)$/.test(period) ? 7 : /^(last month|month|30 days|last 30 days)$/.test(period) ? 30 : 0;
  if (!days) return null;
  const date = new Date(`${today}T00:00:00Z`); date.setUTCDate(date.getUTCDate() - days + 1);
  return { from: date.toISOString().slice(0, 10), to: today, label: `Last ${days} days (${date.toISOString().slice(0, 10)} to ${today})` };
}
