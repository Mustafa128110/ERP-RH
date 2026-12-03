import { createElement as h, type ReactNode } from "react";
import { ImageResponse } from "next/og";
import { formatDate, money, qty } from "@/lib/format";
import { INVOICE_COMPANY_NAME, type Invoice } from "@/lib/invoice-pdf";
import { receiptFonts } from "./receipt-image";

const NAVY = "#10263f", STEEL = "#5b6470", INK = "#1c1e21", SAND = "#e2dfd8";
const box = (children: ReactNode, style: Record<string, unknown> = {}) => h("div", { style: { display: "flex", ...style } }, children);
const lineHeight = (line: Invoice["lines"][number]) => Math.max(74, Math.ceil([...(line.itemName ?? "—")].length / 25) * 36 + 32);
export function invoiceImagePages(invoice: Invoice) {
  const pages: Invoice["lines"][] = [];
  let current: Invoice["lines"] = [], height = 0;
  for (const line of invoice.lines) {
    const needed = lineHeight(line);
    if (current.length && height + needed > 900) { pages.push(current); current = []; height = 0; }
    current.push(line); height += needed;
  }
  if (current.length || !pages.length) pages.push(current);
  return pages;
}

export async function renderInvoiceImages(invoice: Invoice): Promise<Buffer[]> {
  const fonts = await receiptFonts(), pages = invoiceImagePages(invoice), images: Buffer[] = [];
  for (const [pageIndex, lines] of pages.entries()) {
    const row = (values: ReactNode[], heading = false, minHeight = 74) => box(values.map((value, index) => box(value, { width: [100, 470, 230, 300, 392][index], padding: "16px 10px", justifyContent: index === 0 ? "center" : index > 1 ? "flex-end" : "flex-start", color: heading ? STEEL : INK, fontWeight: heading ? 600 : 400, fontSize: heading ? 23 : 28, wordBreak: "break-word" })), { borderBottom: `2px solid ${SAND}`, minHeight: heading ? 64 : minHeight });
    const total = (label: string, amount: string, strong = false, ruled = false) => box([box(label, { width: 360 }), box(amount, { width: 216, justifyContent: "flex-end" })], { minHeight: 49, width: 576, fontSize: 29, fontWeight: strong ? 600 : 400, color: strong ? INK : STEEL, ...(ruled ? { borderTop: `2px solid ${SAND}`, paddingTop: 20, marginTop: 4, minHeight: 70 } : {}) });
    const totals: ReactNode[] = [total("Subtotal", money(invoice.subtotal))];
    if (Number(invoice.discountTotal) > 0) totals.push(total("Discount", `-${money(invoice.discountTotal)}`));
    if (Number(invoice.taxTotal) > 0) totals.push(total("Tax", `+${money(invoice.taxTotal)}`));
    if (Number(invoice.shippingTotal) > 0) totals.push(total("Shipping", `+${money(invoice.shippingTotal)}`));
    if (invoice.previousBalance) totals.push(total("Previous Balance", money(invoice.previousBalance)));
    totals.push(total("Grand Total", money(Number(invoice.grandTotal) + invoice.previousBalance), true, true), total("Paid", money(invoice.paidAmount)), total("Balance Due", money(Number(invoice.grandTotal) - Number(invoice.paidAmount)), true));
    const element = box([
      box([
        box([box(INVOICE_COMPANY_NAME, { fontSize: 48, fontWeight: 600, color: NAVY, marginBottom: 10 }), ...(invoice.companyAddress ? [box(invoice.companyAddress, { fontSize: 25, color: STEEL })] : []), box([invoice.companyPhone, invoice.companyEmail].filter(Boolean).join(" · "), { fontSize: 29, color: STEEL }), ...(invoice.companyTaxNumber ? [box(`NTN: ${invoice.companyTaxNumber}`, { fontSize: 24, color: STEEL })] : [])], { flexDirection: "column", maxWidth: 1050 }),
        box([box("INVOICE", { fontSize: 24, fontWeight: 600, color: STEEL }), box(invoice.number, { fontSize: 40, fontWeight: 600, color: NAVY, marginTop: 12 }), box(formatDate(invoice.documentDate), { fontSize: 29, color: STEEL, marginTop: 12 }), box(invoice.isPaid ? "Paid" : Number(invoice.paidAmount) > 0 ? "Part paid" : "Unpaid", { fontSize: 30, fontWeight: 600, marginTop: 20 })], { flexDirection: "column", alignItems: "flex-end" }),
      ], { justifyContent: "space-between", minHeight: 224, borderBottom: `2px solid ${SAND}` }),
      box([box("BILLED TO", { fontSize: 24, color: STEEL, fontWeight: 600, marginBottom: 16 }), box(invoice.customerName ?? "—", { fontSize: 34 }), ...(invoice.customerAddress ? [box(invoice.customerAddress, { fontSize: 25, color: STEEL })] : []), ...([invoice.customerCity, invoice.customerPhone].some(Boolean) ? [box([invoice.customerCity, invoice.customerPhone].filter(Boolean).join(" · "), { fontSize: 25, color: STEEL })] : [])], { flexDirection: "column", paddingTop: 60, paddingBottom: 38, minHeight: 186, borderBottom: `2px solid ${SAND}` }),
      row(["#", "ITEM", "QTY", "RATE", "AMOUNT"], true),
      ...lines.map((line, index) => row([String(pages.slice(0, pageIndex).reduce((count, page) => count + page.length, 0) + index + 1), line.itemName ?? "—", `${qty(line.quantity)}${line.unitSymbol ? ` ${line.unitSymbol}` : ""}`, money(line.unitPrice), money(line.lineTotal)], false, lineHeight(line))),
      box(pageIndex === pages.length - 1 ? totals : [box("Continued on next page", { fontSize: 26, color: STEEL })], { flexDirection: "column", alignItems: "flex-end", marginTop: 64 }),
      box(invoice.invoiceFooter?.trim() || `Generated by ${INVOICE_COMPANY_NAME}. Goods once sold are not returnable without this invoice.`, { borderTop: `2px solid ${SAND}`, marginTop: 70, paddingTop: 42, fontSize: 24, color: STEEL }),
      box(`Page ${pageIndex + 1} of ${pages.length}`, { position: "absolute", right: 48, bottom: 24, color: STEEL, fontSize: 20 }),
    ], { width: "100%", height: "100%", flexDirection: "column", padding: "64px 48px", backgroundColor: "white", color: INK, fontFamily: "ERP Inter" });
    images.push(Buffer.from(await new ImageResponse(element, { width: 1588, height: 2246, fonts }).arrayBuffer()));
  }
  return images;
}
