import assert from "node:assert/strict";
import sharp from "sharp";
import type { Invoice } from "@/lib/invoice-pdf";
import { invoiceImagePages, renderInvoiceImages } from "./invoice-image";
import { writeFileSync } from "node:fs";
import path from "node:path";

const invoice: Invoice = { number: "QA-INVOICE", documentDate: "2026-12-03", subtotal: "10449", discountTotal: "150", taxTotal: "0", shippingTotal: "0", grandTotal: "10299", paidAmount: "0", isPaid: false, companyName: "Royal Hardware", companyPhone: "QA phone", companyEmail: "qa@example.test", companyAddress: null, companyTaxNumber: null, customerName: "Counter", customerPhone: null, customerAddress: null, customerCity: null, previousBalance: 0, lines: [{ itemName: "Kuntha", sku: "QA", quantity: "38.70", unitPrice: "270", lineTotal: "10449", unitSymbol: "Kg" }] };
async function main() {
  const [png] = await renderInvoiceImages(invoice);
  if (process.argv.includes("--preview")) { const target = path.join(process.env.TEMP ?? process.cwd(), "erp-whatsapp-invoice-preview.png"); writeFileSync(target, png); console.log(target); }
  const meta = await sharp(png).metadata();
  assert.equal(meta.width, 1588); assert.equal(meta.height, 2246);
  const [withoutUnit] = await renderInvoiceImages({ ...invoice, lines: [{ ...invoice.lines[0], unitSymbol: null }] });
  assert.equal(png.equals(withoutUnit), false, "the saved quantity unit must affect the rendered invoice");
  const many = { ...invoice, lines: Array.from({ length: 35 }, () => ({ ...invoice.lines[0], itemName: "Long hardware product name with model and size details" })) };
  const pages = invoiceImagePages(many);
  assert.ok(pages.length > 1); assert.equal(pages.flat().length, 35);
  console.log("A4 invoice image, printed quantity unit and long-invoice pagination checks passed");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
