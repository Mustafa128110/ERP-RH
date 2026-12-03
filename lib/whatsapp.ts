import "server-only";

const API_VERSION = process.env.WHATSAPP_API_VERSION?.trim() || "v25.0";
const TIMEOUT_MS = 10_000;

function credential(name: string): string | null {
  const value = process.env[name]?.trim();
  return value && !/^(replace|your|xxx|placeholder|change[-_]me|todo)/i.test(value) ? value : null;
}

export function whatsappProviderConfigured() {
  return Boolean(credential("WHATSAPP_PHONE_NUMBER_ID") && credential("WHATSAPP_ACCESS_TOKEN"));
}

export async function sendWhatsAppText(to: string, body: string): Promise<{ ok: true; providerMessageId: string | null } | { ok: false; error: string }> {
  const phoneNumberId = credential("WHATSAPP_PHONE_NUMBER_ID");
  const accessToken = credential("WHATSAPP_ACCESS_TOKEN");
  if (!phoneNumberId || !accessToken) return { ok: false, error: "The WhatsApp provider is not configured." };
  try {
    const response = await fetch(`https://graph.facebook.com/${API_VERSION}/${phoneNumberId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to, type: "text", text: { preview_url: false, body: body.slice(0, 4000) } }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const payload = await response.json().catch(() => null) as { messages?: { id?: string }[]; error?: { message?: string; error_user_msg?: string } } | null;
    if (!response.ok) return { ok: false, error: payload?.error?.error_user_msg ?? payload?.error?.message ?? "WhatsApp could not send the reply." };
    return { ok: true, providerMessageId: payload?.messages?.[0]?.id ?? null };
  } catch {
    return { ok: false, error: "WhatsApp could not be reached." };
  }
}

// Upload directly to Meta: receipts never need a public media URL.
export async function sendWhatsAppImage(to: string, png: Uint8Array, caption: string): Promise<{ ok: boolean; error?: string }> {
  const phoneNumberId = credential("WHATSAPP_PHONE_NUMBER_ID"), accessToken = credential("WHATSAPP_ACCESS_TOKEN");
  if (!phoneNumberId || !accessToken) return { ok: false, error: "The WhatsApp provider is not configured." };
  try {
    const upload = new FormData();
    upload.set("messaging_product", "whatsapp");
    upload.set("type", "image/png");
    upload.set("file", new Blob([new Uint8Array(png)], { type: "image/png" }), "receipt.png");
    const base = `https://graph.facebook.com/${API_VERSION}/${phoneNumberId}`;
    const response = await fetch(`${base}/media`, { method: "POST", headers: { Authorization: `Bearer ${accessToken}` }, body: upload, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const media = await response.json() as { id?: string };
    if (!response.ok || !media.id) return { ok: false, error: "The receipt image could not be uploaded." };
    const sent = await fetch(`${base}/messages`, { method: "POST", headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ messaging_product: "whatsapp", to, type: "image", image: { id: media.id, caption: caption.slice(0, 1024) } }), signal: AbortSignal.timeout(TIMEOUT_MS) });
    return sent.ok ? { ok: true } : { ok: false, error: "The receipt image could not be sent." };
  } catch { return { ok: false, error: "The receipt service could not be reached." }; }
}
