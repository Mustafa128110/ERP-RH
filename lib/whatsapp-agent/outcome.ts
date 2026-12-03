export function sendsProof(action: string): boolean {
  return !/\.(?:delete|cancel)/i.test(action);
}
export function isDeletionReply(reply: string | null): boolean {
  return /^\s*(?:deleted|removed|cancelled)\s+(?:successfully|—|[-:])/i.test(reply ?? "");
}
