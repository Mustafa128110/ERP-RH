import "server-only";
import { Redis } from "@upstash/redis";
import type { ItemChoice, WorkingDraft, Clarification } from "./conversation";
import type { Evidence } from "./system-tools";

const PREFIX = "erp:whatsapp-agent:v1";
const INBOUND_TTL_SECONDS = 24 * 60 * 60;
const PROCESSING_TTL_SECONDS = 90;
const CONVERSATION_TTL_SECONDS = 30 * 60;
const CONVERSATION_TURNS = 40;

type Globals = { redis?: Redis | null };
const globals = globalThis as unknown as Globals;

function client(): Redis | null {
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!url || !token) return null;
  if (globals.redis === undefined) globals.redis = new Redis({ url, token });
  return globals.redis;
}

function inboundKey(messageId: string) { return `${PREFIX}:inbound:${messageId}`; }
function pendingKey(phone: string) { return `${PREFIX}:pending:${phone}`; }
function workingKey(phone: string) { return `${PREFIX}:working:${phone}`; }
function conversationKey(phone: string) { return `${PREFIX}:conversation:${phone}`; }
function contextKey(phone: string) { return `${PREFIX}:context:${phone}`; }

export type ConversationContext = { userId: string; draft: WorkingDraft | null; choice: ItemChoice | null; readDraft?: WorkingDraft; awaiting?: Clarification; evidence?: Evidence };
export type OutboundReply = { reply: string | null; proof?: { kind: "document" | "ledger" | "expense" | "operation"; id: string; companyId?: string; channelIds?: string[]; from?: string; to?: string }; completedDraft?: { operationId: string; refused: boolean } };

export async function getContext(phone: string, userId: string): Promise<ConversationContext> {
  const redis = client();
  if (!redis) throw new Error("Conversation storage unavailable");
  const context = await redis.get<ConversationContext>(contextKey(phone));
  return context?.userId === userId ? context : { userId, draft: null, choice: null };
}

export async function saveContext(phone: string, context: ConversationContext): Promise<void> {
  const redis = client();
  if (!redis) throw new Error("Conversation storage unavailable");
  await redis.set(contextKey(phone), context, { ex: CONVERSATION_TTL_SECONDS });
}

// Serializes separate inbound messages from one phone across server instances.
export async function claimPhone(phone: string, token: string): Promise<boolean> {
  const redis = client();
  return !!redis && await redis.set(`${PREFIX}:lock:${phone}`, token, { nx: true, ex: 120 }) === "OK";
}

export async function releasePhone(phone: string, token: string): Promise<void> {
  const redis = client();
  if (redis) await redis.eval("if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0", [`${PREFIX}:lock:${phone}`], [token]);
}

// Keep the reply before delivery. A failed provider send retries this exact
// result, including its document identity, without re-posting a confirmed save.
export async function getOutbound(messageId: string): Promise<OutboundReply | null> {
  const redis = client();
  if (!redis) throw new Error("Reply storage unavailable");
  return redis.get<OutboundReply>(`${PREFIX}:outbound:${messageId}`);
}

export async function saveOutbound(messageId: string, reply: OutboundReply): Promise<void> {
  const redis = client();
  if (!redis) throw new Error("Reply storage unavailable");
  await redis.set(`${PREFIX}:outbound:${messageId}`, reply, { ex: INBOUND_TTL_SECONDS });
}

export type InboundClaim = "claimed" | "done" | "busy" | "unavailable";

// Meta retries deliveries.  A retry waits while the first request is still
// working, and sees `done` after it completes.  Redis being unavailable never
// turns into an in-process fallback because that could post a draft twice.
export async function claimInbound(messageId: string): Promise<InboundClaim> {
  const redis = client();
  if (!redis) return "unavailable";
  try {
    const key = inboundKey(messageId);
    const created = await redis.set(key, "processing", { nx: true, ex: PROCESSING_TTL_SECONDS });
    if (created === "OK") return "claimed";
    return (await redis.get<string>(key)) === "done" ? "done" : "busy";
  } catch {
    return "unavailable";
  }
}

export async function finishInbound(messageId: string): Promise<void> {
  const redis = client();
  if (!redis) return;
  try {
    await redis.set(inboundKey(messageId), "done", { ex: INBOUND_TTL_SECONDS });
  } catch {
    // The action's operation id remains a second line of defence if a provider
    // retry arrives after this best-effort final state could not be written.
  }
}

export async function releaseInbound(messageId: string): Promise<void> {
  const redis = client();
  if (!redis) return;
  try { await redis.del(inboundKey(messageId)); } catch { /* Meta can retry later. */ }
}

export interface PendingDraft {
  phone: string;
  userId: string;
  operationId: string;
  tool: string;
  fields: Record<string, string>;
  confirmation: string;
  action?: string;
  args?: import("@/lib/command-protocol").CommandValue[];
  revisions?: Record<string, string>;
}

export async function savePending(draft: PendingDraft): Promise<boolean> {
  const redis = client();
  if (!redis) return false;
  try {
    return await redis.eval<string[], number>(`
      if redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
      redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
      return 1
    `, [pendingKey(draft.phone), workingKey(draft.phone)], [JSON.stringify(draft), String(CONVERSATION_TTL_SECONDS)]) === 1;
  } catch {
    return false;
  }
}

export async function takePending(phone: string): Promise<PendingDraft | null> {
  const redis = client();
  if (!redis) throw new Error("Confirmation storage unavailable");
  // Consume the confirmation by atomically moving it to durable working
  // storage. A crash/redelivery resumes the same draft and operation ID.
  const draft = await redis.eval<[], PendingDraft | string | null>(`
    local active = redis.call('GET', KEYS[2])
    if active then return active end
    local pending = redis.call('GET', KEYS[1])
    if not pending then return nil end
    redis.call('SET', KEYS[2], pending)
    redis.call('DEL', KEYS[1])
    return pending
  `, [pendingKey(phone), workingKey(phone)], []);
  return typeof draft === "string" ? JSON.parse(draft) as PendingDraft : draft;
}

export async function finishPending(phone: string, operationId: string, refused = false): Promise<boolean> {
  const redis = client();
  if (!redis) throw new Error("Confirmation storage unavailable");
  return await redis.eval<string[], number>(`
    local active = redis.call('GET', KEYS[2])
    if not active or cjson.decode(active).operationId ~= ARGV[1] then return 0 end
    if ARGV[2] == 'refused' then redis.call('SET', KEYS[1], active, 'EX', ARGV[3]) end
    redis.call('DEL', KEYS[2])
    return 1
  `, [pendingKey(phone), workingKey(phone)], [operationId, refused ? "refused" : "confirmed", String(CONVERSATION_TTL_SECONDS)]) === 1;
}

export async function hasPending(phone: string): Promise<boolean> {
  const redis = client();
  if (!redis) return false;
  try { return Boolean(await redis.exists(pendingKey(phone))); } catch { return false; }
}

export async function invalidatePending(phone: string): Promise<boolean> {
  const redis = client();
  if (!redis) throw new Error("Confirmation storage unavailable");
  return await redis.eval<string[], number>("if redis.call('EXISTS',KEYS[2])==1 then return 0 end redis.call('DEL',KEYS[1]) return 1", [pendingKey(phone), workingKey(phone)], []) === 1;
}

export async function clearPending(phone: string): Promise<boolean> {
  const redis = client();
  if (!redis) throw new Error("Confirmation storage unavailable");
  // DEL and takePending's Lua move serialize in Redis. Only a draft actually
  // removed here can be reported as cancelled before submission.
  return (await redis.del(pendingKey(phone))) > 0;
}

export interface ConversationTurn {
  role: "user" | "assistant";
  text: string;
  modelText?: string;
}

export async function getConversation(phone: string): Promise<ConversationTurn[]> {
  const redis = client();
  if (!redis) return [];
  try {
    const turns = await redis.get<ConversationTurn[]>(conversationKey(phone));
    return Array.isArray(turns) ? turns.slice(-CONVERSATION_TURNS) : [];
  } catch {
    return [];
  }
}

export async function appendConversation(phone: string, turns: ConversationTurn[]): Promise<void> {
  const redis = client();
  if (!redis) return;
  try {
    // One atomic round trip, with no read/modify/write race or redundant GET.
    await redis.eval(`
      local prior=redis.call('GET',KEYS[1])
      local history=prior and cjson.decode(prior) or {}
      for _,turn in ipairs(cjson.decode(ARGV[1])) do table.insert(history,turn) end
      while #history>tonumber(ARGV[2]) do table.remove(history,1) end
      redis.call('SET',KEYS[1],cjson.encode(history),'EX',ARGV[3])
      return 1
    `, [conversationKey(phone)], [JSON.stringify(turns.map(turn => ({ ...turn, text: turn.text.slice(0, 6000) }))), String(CONVERSATION_TURNS), String(CONVERSATION_TTL_SECONDS)]);
  } catch {
    // Conversation memory improves follow-ups but never gates an ERP action.
  }
}

export async function clearConversation(phone: string): Promise<void> {
  const redis = client();
  if (!redis) return;
  await redis.del(conversationKey(phone), contextKey(phone));
}
