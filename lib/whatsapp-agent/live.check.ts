// Optional AI smoke test: synthetic QA data only, no ERP writes or WhatsApp sends.
// npx tsx --conditions=react-server --env-file=.env lib/whatsapp-agent/live.check.ts
import assert from "node:assert/strict";
import { geminiConfigured, selectTool } from "./gemini";

async function main() {
  assert.ok(geminiConfigured(), "Configure the existing Gemini service before running the optional live check");
  const started = Date.now();
  const lines = [{ item: "QA Screwdriver", quantity: 2, unitPrice: 100 }, { item: "QA Shovel", quantity: 3, unitPrice: 200 }];
  const first = await selectTool("Record a sale to QA Customer: 2 QA Screwdrivers at 100 each and 3 QA Shovels at 200 each. I have not given you the sale date yet.");
  assert.equal(first?.name, "create_sale"); assert.equal(first.args.date, undefined, "missing dates must not be invented");
  assert.equal((first.args.lines as unknown[]).length, 2);
  console.log(`Missing-date extraction passed (${Date.now() - started} ms)`);
  const followupStart = Date.now();
  const continued = await selectTool("Use 2026-12-03", [], { draft: { tool: "create_sale", args: { customer: "QA Customer", lines } } });
  assert.equal(continued?.name, "create_sale"); assert.equal(continued.args.date, "2026-12-03");
  assert.equal((continued.args.lines as unknown[]).length, 2, "server-held items must survive a short follow-up");
  console.log(`Structured draft follow-up passed (${Date.now() - followupStart} ms)`);
  let reads = 0;
  const retrievalStart = Date.now();
  const answer = await selectTool("What is the phone number of QA Example Customer? Retrieve it from the ERP, don't guess.", [], {
    retrieve: async (name, args) => {
      assert.equal(name, "read_system"); assert.ok(String(args.action).startsWith("contacts."));
      reads++;
      return { total: 1, records: [{ id: "00000000-0000-4000-8000-000000000001", displayName: "QA Example Customer", phone: "QA-PHONE-123" }] };
    },
  });
  assert.equal(answer?.name, "answer_from_records"); assert.ok(String(answer.args.answer).includes("QA-PHONE-123")); assert.ok(reads > 0);
  console.log(`Live RAG with synthetic records passed (${Date.now() - retrievalStart} ms; ${reads} read(s))`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
