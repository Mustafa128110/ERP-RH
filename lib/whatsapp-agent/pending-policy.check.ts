import assert from "node:assert/strict";
import { parseCommand } from "./commands";
import { isConfirmationAttempt, withPendingDraft } from "./pending-policy";
import { subjectMenu } from "./subject-menu";
import { choiceSelection } from "./conversation";

async function main() {
  const reviewed = { operationId: "qa-sale", confirmation: "QA sale: 30 Kg Kuntha" };
  let pending: typeof reviewed | null = reviewed, invalidations = 0;
  const invalidate = async () => { invalidations++; pending = null; return true; };
  const item = subjectMenu("item", "Kuntha [QA]", { item: "Kuntha", selectedId: "qa-item" });
  const contact = subjectMenu("contact", "Zaheer Jhali", { contact: "qa-contact" });
  assert.match(item.reply, /What would you like to know about this item/);
  assert.match(contact.reply, /What would you like to know about this contact/);
  for (const word of ["rate", "rates", "1"]) assert.deepEqual(choiceSelection(word, item.choice), { tool: "item_request", args: { item: "Kuntha", selectedId: "qa-item", request: "rate" } });
  assert.equal(choiceSelection("stock", item.choice)?.args.request, "stock");
  assert.equal(choiceSelection("balance", contact.choice)?.args.contact, "qa-contact");
  for (const tool of ["identify_subject", "item_request", "invoice_summary", "unsupported_request"]) {
    await withPendingDraft(tool, invalidate, async () => item);
    assert.equal(pending, reviewed, "a lookup or unrecognised reply must retain the reviewed sale");
  }
  assert.equal(invalidations, 0);
  assert.equal(isConfirmationAttempt("Yed"), true);
  assert.equal(parseCommand("Yed").kind, "agent", "a typo must never post");
  assert.equal(parseCommand("Yes").kind, "confirm");
  assert.equal(pending, reviewed, "correcting Yed to Yes must still find the reviewed sale");
  await withPendingDraft("create_sale", invalidate, async () => { assert.equal(pending, null, "changing the sale invalidates the old review before it can post"); });
  assert.equal(invalidations, 1);
  let ran = false;
  const blocked = await withPendingDraft("record_payment_made", async () => false, async () => { ran = true; });
  assert.equal(ran, false); assert.match(blocked!.reply, /still processing/);
  for (const [message, number] of [["SI-1405", "SI-1405"], ["pi-0042", "PI-0042"], ["PM-5", "PM-5"], ["PR0004", "PR0004"], ["SO - 12", "SO-12"], ["sales invoice SI-1405", "SI-1405"], ["purchase PI-0042", "PI-0042"], ["payment receipt PM-5", "PM-5"]]) assert.deepEqual(parseCommand(message), { kind: "invoice", number });
  console.log("Contact/item menus, document-number routing and preservation of reviewed drafts through lookups and confirmation typos passed");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
