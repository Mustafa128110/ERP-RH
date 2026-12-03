import "server-only";
import { sendWhatsAppImage, sendWhatsAppText } from "@/lib/whatsapp";
import { proofImages } from "./proof";
import { runAsWhatsAppUser, sessionForWhatsAppNumber } from "./identity";
import { finishInbound, releaseInbound, type OutboundReply } from "./state";
import { PermissionError } from "@/lib/auth/permissions";
import { isDeletionReply } from "./outcome";

export async function deliverReply(message: { id: string; from: string }, outcome: OutboundReply): Promise<boolean> {
  try {
    if (outcome.reply) {
      // Do not silently drop the tail of a list, report or confirmation.
      for (let offset = 0; offset < outcome.reply.length; offset += 3900) {
        const sent = await sendWhatsAppText(message.from, outcome.reply.slice(offset, offset + 3900));
        if (!sent.ok) throw new Error("Reply delivery failed");
      }
    }
    if (outcome.proof && !isDeletionReply(outcome.reply)) {
      const session = await sessionForWhatsAppNumber(message.from);
      if (!session) { await finishInbound(message.id); return true; }
      let images: Buffer[] = [];
      try { images = await runAsWhatsAppUser(session, () => proofImages(outcome.proof!)); }
      catch (error) { if (!(error instanceof PermissionError)) throw error; }
      if (!images.length) {
        const sent = await sendWhatsAppText(message.from, "The operation result is above. Its image is unavailable with your current access.");
        if (!sent.ok) throw new Error("Receipt notice delivery failed");
      }
      for (let index = 0; index < images.length; index++) {
        const sent = await sendWhatsAppImage(message.from, images[index], `ERP record · ${index + 1}/${images.length}`);
        if (!sent.ok) throw new Error("Receipt delivery failed");
      }
    }
    await finishInbound(message.id);
    return true;
  } catch {
    await releaseInbound(message.id);
    return false;
  }
}
