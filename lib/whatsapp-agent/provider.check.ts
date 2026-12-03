import assert from "node:assert/strict";
import { sendWhatsAppImage, sendWhatsAppText } from "@/lib/whatsapp";
import { selectTool } from "./gemini";

async function main() {
  const originalFetch = globalThis.fetch;
  const names = ["WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_ACCESS_TOKEN", "GEMINI_API_KEY"];
  const prior = names.map(name => process.env[name]);
  try {
    process.env.WHATSAPP_PHONE_NUMBER_ID = "fixture-phone-id";
    process.env.WHATSAPP_ACCESS_TOKEN = "fixture-token";
    process.env.GEMINI_API_KEY = "fixture-ai-key";
    const calls: { url: string; init?: RequestInit }[] = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return Response.json(String(url).endsWith("/media") ? { id: "fixture-private-media-id" } : { messages: [{ id: "fixture-provider-id" }] });
    };
    const sent = await sendWhatsAppImage("fixture-recipient", Uint8Array.from([1, 2, 3]), "QA receipt only");
    assert.equal(sent.ok, true); assert.equal(calls.length, 2);
    assert.ok(calls[0].init?.body instanceof FormData);
    const image = JSON.parse(String(calls[1].init?.body));
    assert.deepEqual(image.image, { id: "fixture-private-media-id", caption: "QA receipt only" });
    assert.equal(image.to, "fixture-recipient");
    globalThis.fetch = async () => Response.json({ error: { message: "Fixture failure" } }, { status: 500 });
    assert.equal((await sendWhatsAppText("fixture-recipient", "test")).ok, false);
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      assert.ok(JSON.stringify(body).includes("QA context"));
      assert.equal(body.generationConfig.maxOutputTokens, 2048);
      return Response.json({ candidates: [{ content: { parts: [{ functionCall: { name: "create_sale", args: { customer: "QA Customer", lines: [{ item: "QA Item", quantity: 2 }] } } }] } }] });
    };
    const selected = await selectTool("Create a sale", [{ role: "assistant", text: "QA context" }]);
    assert.equal(selected?.name, "create_sale"); assert.equal(selected?.args.date, undefined);
    globalThis.fetch = async () => Response.json({ candidates: [{ content: { parts: [{ functionCall: { name: "execute_sql", args: {} } }] } }] });
    assert.equal(await selectTool("test"), null, "only registered tools can be selected");
    let round = 0;
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (round++ === 0) return Response.json({ candidates: [{ content: { role: "model", parts: [{ thoughtSignature: "fixture-signature", functionCall: { name: "read_system", args: { action: "payments.listPayments", inputJson: "{}" } } }] } }] });
      assert.equal(body.contents.at(-2).parts[0].thoughtSignature, "fixture-signature");
      assert.equal(body.contents.at(-1).parts[0].functionResponse.response.result.records[0].amount, "50");
      assert.ok(!JSON.stringify(body).includes("must-never-leave-server"));
      return Response.json({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "answer_from_records", args: { answer: "QA payment: 50", sources: ["payments.listPayments"] } } }] } }] });
    };
    const answered = await selectTool("Find the QA payment", [], { retrieve: async () => ({ records: [{ amount: "50", secret: "must-never-leave-server" }] }) });
    assert.equal(answered?.name, "answer_from_records"); assert.equal(round, 2);
    globalThis.fetch = async () => Response.json({ candidates: [{ content: { parts: [{ functionCall: { name: "answer_from_records", args: { answer: "Invented result", sources: ["payments.listPayments"] } } }] } }] });
    assert.equal(await selectTool("test", [], { retrieve: async () => [] }), null, "answers require a successful live read in this turn");
    console.log("WhatsApp private media, provider failures, grounded RAG, credential redaction, thought signatures and tool allowlist checks passed (mocked; no network)");
  } finally {
    globalThis.fetch = originalFetch;
    names.forEach((name, index) => { if (prior[index] === undefined) delete process.env[name]; else process.env[name] = prior[index]; });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
