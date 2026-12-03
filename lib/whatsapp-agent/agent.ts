import "server-only";
import { createHash } from "node:crypto";
import { HELP_TEXT, parseCommand } from "./commands";
import { sessionForWhatsAppNumber, runAsWhatsAppUser } from "./identity";
import { geminiConfigured, selectTool } from "./gemini";
import { appendConversation, clearConversation, finishPending, getConversation, releaseInbound, savePending, takePending, hasPending, type InboundClaim, claimInbound, getContext, saveContext, claimPhone, releasePhone, getOutbound, saveOutbound, invalidatePending, type OutboundReply, type ConversationContext } from "./state";
import { commitDraft, runTool, type ToolResult } from "./tools";
import { choiceSelection, clarifyDraft, mergeDraft, WRITE_TOOLS } from "./conversation";
import { prepareSystemAction, systemRetrieval } from "./system-tools";
import { normalizeWhatsAppNumber } from "./phone";
import { todayISO } from "@/lib/format";
import { formatRetrieval, operationLabel } from "./format-records";
import { fastIntent } from "./intents";
import { isConfirmationAttempt, withPendingDraft } from "./pending-policy";

export type InboundOutcome = OutboundReply & { retry: boolean };

function operationId(messageId: string) {
  return `wa-${createHash("sha256").update(messageId).digest("hex").slice(0, 48)}`;
}

function salesRange(when: "today" | "yesterday" | "month" | { date: string }) {
  const today = todayISO();
  if (typeof when === "object") return { from: when.date, to: when.date };
  if (when === "today") return { from: today, to: today };
  if (when === "yesterday") {
    const date = new Date(`${today}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() - 1);
    const iso = date.toISOString().slice(0, 10);
    return { from: iso, to: iso };
  }
  return { from: `${today.slice(0, 7)}-01`, to: today };
}

async function replyForTool(phone: string, userId: string, messageId: string, result: ToolResult, context: ConversationContext): Promise<OutboundReply> {
  if ("reply" in result) {
    context.choice = result.choice ?? null;
    context.awaiting = result.awaiting;
    context.readDraft = result.readDraft;
    await saveContext(phone, context);
    return { reply: result.reply, ...(result.proof ? { proof: result.proof } : {}) };
  }
  const saved = await savePending({ phone, userId, operationId: operationId(messageId), ...result.draft });
  context.awaiting = undefined;
  context.choice = null;
  context.readDraft = undefined;
  await saveContext(phone, context);
  return { reply: saved ? result.draft.confirmation : "I could not safely hold that draft. Nothing was saved; please try again." };
}

// The caller has already verified the Meta signature. Unknown numbers are
// deliberately handled before deduplication and get no reply at all.
export async function handleInboundMessage(message: { id: string; from: string; text: string }): Promise<InboundOutcome> {
  const phone = normalizeWhatsAppNumber(message.from);
  if (!phone) return { reply: null, retry: false };
  const session = await sessionForWhatsAppNumber(phone);
  if (!session) return { reply: null, retry: false };

  const claim: InboundClaim = await claimInbound(message.id);
  if (claim === "unavailable") return { reply: null, retry: true };
  if (claim !== "claimed") return { reply: null, retry: claim === "busy" };

  const lockToken = crypto.randomUUID();
  let locked = false;
  let modelText = "The assistant returned system information. System records remain on the server.";
  try {
    locked = await claimPhone(phone, lockToken);
    if (!locked) { await releaseInbound(message.id); return { reply: null, retry: true }; }
    const cached = await getOutbound(message.id);
    if (cached) {
      if (cached.completedDraft) {
        const acknowledged = await finishPending(phone, cached.completedDraft.operationId, cached.completedDraft.refused);
        if (acknowledged && !cached.completedDraft.refused) await clearConversation(phone);
      }
      return { ...cached, retry: false };
    }
    const outcome = await runAsWhatsAppUser(session, async (): Promise<OutboundReply> => {
      const command = parseCommand(message.text);
      const context = await getContext(phone, session.userId);
      context.evidence ??= { revisions: {}, names: {} };
      const toolReply = async (name: string, args: Record<string, unknown>) => withPendingDraft(name, () => invalidatePending(phone), async () => {
        if (WRITE_TOOLS.has(name) || name === "collect_details") {
          context.draft = mergeDraft(context.draft, name, args);
          await saveContext(phone, context);
          args = context.draft.args;
        }
        const result = name === "prepare_system_action" ? await prepareSystemAction(args, context.evidence!) : await runTool(name, args);
        modelText = "reply" in result && result.awaiting ? `The ${name} draft needs ${result.awaiting.field}${result.awaiting.lineIndex !== undefined ? ` for item ${result.awaiting.lineIndex + 1}` : ""}.` : `The assistant handled ${name}. Retrieved records and stored draft contents remain on the server.`;
        return replyForTool(phone, session.userId, message.id, result, context);
      });
      if (command.kind !== "confirm" && command.kind !== "cancel" && isConfirmationAttempt(message.text) && await hasPending(phone)) return { reply: "Your draft is still waiting. Reply *yes* to post it, or *cancel* to discard it." };
      if (command.kind !== "confirm" && command.kind !== "cancel" && context.choice) {
        const selected = choiceSelection(message.text, context.choice);
        if (selected) return toolReply(selected.tool, selected.args);
        if (context.choice.tool === "party_ledger" && context.choice.argument === "period") {
          const dates = message.text.match(/\d{4}-\d{2}-\d{2}/g);
          if (dates?.length === 2) return toolReply("party_ledger", { ...context.choice.args, from: dates[0], to: dates[1] });
        }
      }
      if (command.kind === "agent" && context.readDraft && context.awaiting) {
        const clarified = clarifyDraft(message.text, context.readDraft, context.awaiting, todayISO());
        if (clarified) return toolReply(clarified.tool, clarified.args);
      }
      if (command.kind === "agent" && context.draft && context.awaiting) {
        const clarified = clarifyDraft(message.text, context.draft, context.awaiting, todayISO());
        if (clarified) { context.draft = clarified; return toolReply(clarified.tool, clarified.args); }
      }
      if (!["confirm", "cancel", "help"].includes(command.kind)) {
        const fast = fastIntent(message.text);
        if (fast) return toolReply(fast.name, fast.args);
      }
      switch (command.kind) {
        case "help": return { reply: HELP_TEXT };
        case "confirm": {
          const draft = await takePending(phone);
          if (!draft) return { reply: "Nothing waiting to be confirmed." };
          if (draft.userId !== session.userId || draft.phone !== phone) return { reply: "That draft is no longer available." };
          const committed = await commitDraft(draft);
          if (committed.outcome === "unknown") throw new Error("Save confirmation unavailable");
          // Persist the exact result before consuming the working draft, so a
          // provider failure can never turn a successful save into 'nothing pending'.
          const completed = { ...committed, completedDraft: { operationId: draft.operationId, refused: committed.outcome === "refused" } };
          await saveOutbound(message.id, completed);
          await finishPending(phone, draft.operationId, committed.outcome === "refused");
          if (committed.retryDraft) await savePending(committed.retryDraft);
          if (committed.outcome === "confirmed") await clearConversation(phone);
          return completed;
        }
        case "cancel":
          if (!(await invalidatePending(phone))) return { reply: "A confirmed save is processing and cannot be cancelled here." };
          await clearConversation(phone);
          return { reply: "Cancelled — nothing was saved." };
        case "rate": return toolReply("item_rates", { item: command.query });
        case "stock": return toolReply("item_stock", { item: command.query });
        case "items": return toolReply("search_items", { query: command.query });
        case "balance": return toolReply("contact_balance", { contact: command.query });
        case "ledger": return toolReply("party_ledger", { contact: command.query });
        case "due": return toolReply("outstanding_dues", {});
        case "sales": {
          const range = salesRange(command.when);
          return toolReply("sales_summary", range);
        }
        case "invoice": return toolReply("invoice_summary", { number: command.number });
        case "agent": {
          if (!geminiConfigured()) return { reply: `I can handle the commands below while the AI assistant is unavailable.\n\n${HELP_TEXT}` };
          const selection = await selectTool(command.text, await getConversation(phone), {
            draft: context.draft, choice: context.choice,
            retrieve: (name, args) => systemRetrieval(name, args, context.evidence!),
          });
          if (!selection) return { reply: "I could not understand that just now. Send *help* to see what I can do. Your draft details are still held." };
          if (selection.name === "answer_from_records") {
            await saveContext(phone, context);
            return { reply: typeof selection.args.answer === "string" ? selection.args.answer : "No answer was available from the retrieved records." };
          }
          if (["discover_capabilities", "read_system"].includes(selection.name)) {
            const result = await systemRetrieval(selection.name, selection.args, context.evidence);
            await saveContext(phone, context);
            const operationNames = result && typeof result === "object" && "operations" in result && Array.isArray(result.operations) ? result.operations as string[] : Object.keys(result as object);
            return { reply: selection.name === "discover_capabilities" ? ["*Available operations*", ...operationNames.map(operationLabel)].join("\n") : formatRetrieval(result, context.evidence.names) };
          }
          return toolReply(selection.name, selection.args);
        }
      }
    });
    const exact = message.text.trim().toLowerCase().replace(/[.!?]+$/g, "");
    if (exact !== "yes" && !/^(?:n|no|cancel|stop|nahi|nai|nahin|rehne|chor)$/.test(exact)) {
      await appendConversation(phone, [{ role: "user", text: message.text }, { role: "assistant", text: outcome.reply ?? "", modelText }]);
    }
    await saveOutbound(message.id, outcome);
    return { ...outcome, retry: false };
  } catch (error) {
    await releaseInbound(message.id);
    console.error("[whatsapp-agent] inbound processing failed", error instanceof Error ? error.message : "unknown");
    return { reply: null, retry: true };
  } finally {
    if (locked) await releasePhone(phone, lockToken).catch(() => undefined);
  }
}
