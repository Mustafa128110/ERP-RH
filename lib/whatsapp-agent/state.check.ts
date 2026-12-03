import assert from "node:assert/strict";
import { savePending, takePending, finishPending, clearPending, type PendingDraft, getContext, saveContext, clearConversation, claimPhone, releasePhone, appendConversation, getConversation, saveOutbound, getOutbound, claimInbound, finishInbound, releaseInbound } from "./state";

// Unique temporary Redis keys only. No inbound message is sent, no customer
// number is used, and no business action is called.
async function main() {
  const draft: PendingDraft = { phone: `check-${crypto.randomUUID()}`, userId: crypto.randomUUID(), operationId: crypto.randomUUID(), tool: "create_sale", fields: { contactName: "Recovery check" }, confirmation: "Test input only" };
  try {
    const context = { userId: draft.userId, draft: { tool: "create_sale", args: { lines: [{ item: "Fixture item", quantity: 2 }] } }, choice: null };
    await saveContext(draft.phone, context);
    assert.deepEqual(await getContext(draft.phone, draft.userId), context);
    assert.equal((await getContext(draft.phone, crypto.randomUUID())).draft, null, "a remapped number must never inherit another user's draft");
    assert.equal(await claimPhone(draft.phone, "owner"), true);
    assert.equal(await claimPhone(draft.phone, "second"), false);
    await releasePhone(draft.phone, "wrong-owner");
    assert.equal(await claimPhone(draft.phone, "second"), false, "only the owning request releases the phone lock");
    await releasePhone(draft.phone, "owner");
    assert.equal(await claimPhone(draft.phone, "second"), true);
    await releasePhone(draft.phone, "second");
    await appendConversation(draft.phone, [{ role: "user", text: "two items" }, { role: "assistant", text: "local records", modelText: "The assistant asked for the date" }]);
    assert.equal((await getConversation(draft.phone)).length, 2);
    const inboundId = `check-${crypto.randomUUID()}`;
    assert.equal(await claimInbound(inboundId), "claimed");
    assert.equal(await claimInbound(inboundId), "busy");
    const outbound = { reply: "Saved fixture only", proof: { kind: "document" as const, id: crypto.randomUUID() } };
    await saveOutbound(inboundId, outbound);
    await releaseInbound(inboundId);
    assert.equal(await claimInbound(inboundId), "claimed");
    assert.deepEqual(await getOutbound(inboundId), outbound, "delivery retries reuse the saved result and document identity");
    await finishInbound(inboundId);
    assert.equal(await claimInbound(inboundId), "done");
    await releaseInbound(inboundId);
    assert.equal(await savePending(draft), true);
    assert.deepEqual(await takePending(draft.phone), draft);
    assert.deepEqual(await takePending(draft.phone), draft, "a process restart resumes the identical confirmed command");
    assert.equal(await savePending({ ...draft, operationId: crypto.randomUUID() }), false, "new input must not overwrite a processing command");
    assert.equal(await clearPending(draft.phone), false, "a processing save cannot be reported as cancelled");
    await finishPending(draft.phone, crypto.randomUUID());
    assert.deepEqual(await takePending(draft.phone), draft, "only the matching command can acknowledge this work");
    await finishPending(draft.phone, draft.operationId, true);
    assert.equal(await clearPending(draft.phone), true, "definitively refused work returns to a cancellable draft");
    assert.equal(await takePending(draft.phone), null);
    await savePending(draft);
    const [taken, cancelled] = await Promise.all([takePending(draft.phone), clearPending(draft.phone)]);
    assert.ok(taken ? !cancelled : cancelled, "confirmation and cancellation must have exactly one winner");
    await finishPending(draft.phone, draft.operationId);
    assert.equal(await takePending(draft.phone), null);
    console.log("WhatsApp recovery checks passed: durable handoff, resumed identity, overwrite refusal, acknowledgement ownership and atomic cancellation");
  } finally {
    await finishPending(draft.phone, draft.operationId);
    await clearPending(draft.phone);
    await clearConversation(draft.phone);
    await releasePhone(draft.phone, "owner");
    await releasePhone(draft.phone, "second");
  }
}
void main();
