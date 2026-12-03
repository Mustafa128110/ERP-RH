// Applied before business context crosses the AI service boundary.
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([key]) => !/password|token|secret|api.?key|supabase.?auth/i.test(key)).map(([key, val]) => [key, redact(val)]));
  return value;
}

export function boundedRetrieval(value: unknown, limit = 30_000): unknown {
  const safe = redact(value);
  return JSON.stringify(safe ?? null).length <= limit ? safe : { error: "This result is too large. Use a paginated Page read or a narrower query. No complete total can be inferred from this response." };
}
