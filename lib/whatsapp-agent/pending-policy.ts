import { WRITE_TOOLS } from "./conversation";

export function isConfirmationAttempt(message: string): boolean {
  return /^(?:yed|yess?|yss|yea[h]?|yep|ok(?:ay)?|confirm|yes\s+please)[.!?]*$/i.test(message.trim());
}

// Reads and unrecognised messages cannot discard a reviewed entry. Only a
// change to the working draft invalidates its old confirmation.
export async function withPendingDraft<T>(tool: string, invalidate: () => Promise<boolean>, run: () => Promise<T>): Promise<T | { reply: string }> {
  if ((WRITE_TOOLS.has(tool) || tool === "collect_details") && !(await invalidate())) return { reply: "Your confirmed save is still processing. Please wait before changing it." };
  return run();
}
