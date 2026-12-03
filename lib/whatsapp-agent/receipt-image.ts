import { readFile } from "node:fs/promises";
import path from "node:path";
import { createElement as h, type ReactNode } from "react";
import { ImageResponse } from "next/og";

export type ReceiptContent = { title: string; subtitle: string; lines: string[]; table?: { columns: string[]; rows: string[][]; widths?: number[] }; footer?: string[] };
export function escapeXml(value: string): string {
  return value.replace(/[<>&"']/g, char => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[char]!);
}

export function receiptPages(content: ReceiptContent): ReceiptContent[] {
  if (content.table) {
    const rows = content.table.rows, pages: ReceiptContent[] = [];
    for (let index = 0; index < Math.max(1, rows.length); index += 22) pages.push({ ...content, table: { ...content.table, rows: rows.slice(index, index + 22) } });
    return pages;
  }
  const lines = content.lines.flatMap(line => {
    const wrapped: string[] = [];
    for (let start = 0; start < Math.max(1, line.length); start += 80) wrapped.push(line.slice(start, start + 80));
    return wrapped;
  });
  const pages: ReceiptContent[] = [];
  for (let index = 0; index < Math.max(1, lines.length); index += 28) pages.push({ ...content, lines: lines.slice(index, index + 28) });
  return pages;
}

let fonts: Promise<{ name: string; data: ArrayBuffer; weight: 400 | 600; style: "normal" }[]> | undefined;
export function receiptFonts() {
  return fonts ??= Promise.all(([400, 600] as const).map(async weight => {
    const buffer = await readFile(path.join(process.cwd(), "assets/fonts", weight === 400 ? "Inter-Regular.woff" : "Inter-Semibold.woff"));
    return { name: "ERP Inter", data: new Uint8Array(buffer).buffer, weight, style: "normal" as const };
  }));
}
const block = (children: ReactNode, style: Record<string, unknown> = {}) => h("div", { style: { display: "flex", ...style } }, children);

// Satori converts bundled font glyphs to paths before rasterization. No host
// fonts or fontconfig are required in the deployed environment.
export async function renderReceipt(content: ReceiptContent): Promise<Buffer[]> {
  const pages = receiptPages(content), images: Buffer[] = [];
  const bundledFonts = await receiptFonts();
  for (const [pageIndex, page] of pages.entries()) {
    const columns = page.table?.columns ?? [], widths = page.table?.widths ?? columns.map(() => 1104 / columns.length);
    const rowHeight = (values: string[]) => Math.max(52, ...values.map((value, cell) => Math.ceil([...value].length * 16 / Math.max(40, widths[cell] - 16)) * 28 + 20));
    const tableRow = (values: string[], header = false, index = 0) => block(values.map((value, cell) => block(value, { width: widths[cell], padding: "10px 8px", fontSize: header ? 18 : 20, fontWeight: header ? 600 : 400, overflow: "hidden", wordBreak: "break-word" })), { minHeight: rowHeight(values), backgroundColor: header ? "#e9eff5" : index % 2 ? "#f6f8fa" : "#fff", borderBottom: "1px solid #dce2e8" });
    const height = 280 + page.lines.length * 34 + (page.table ? rowHeight(columns) + page.table.rows.reduce((sum, row) => sum + rowHeight(row), 0) : 0) + (page.footer?.length ?? 0) * 34;
    const element = block([
      block("Royal Hardware", { fontSize: 34, fontWeight: 600, marginBottom: 14 }),
      block(page.title, { fontSize: 26, fontWeight: 600, marginBottom: 8 }),
      block(page.subtitle, { fontSize: 19, color: "#546477", marginBottom: 20 }),
      ...page.lines.map(line => block(line || " ", { fontSize: 22, minHeight: 34 })),
      ...(page.table ? [tableRow(columns, true), ...page.table.rows.map((row, index) => tableRow(row, false, index))] : []),
      ...(page.footer ?? []).map(line => block(line, { fontSize: 22, minHeight: 34, fontWeight: 600 })),
      block(`ERP record · Page ${pageIndex + 1} / ${pages.length}`, { position: "absolute", left: 48, bottom: 20, fontSize: 16, color: "#546477" }),
    ], { width: "100%", height: "100%", flexDirection: "column", backgroundColor: "#fff", color: "#10263f", fontFamily: "ERP Inter", padding: "36px 48px 60px", borderTop: "10px solid #10263f" });
    images.push(Buffer.from(await new ImageResponse(element, { width: 1200, height, fonts: bundledFonts }).arrayBuffer()));
  }
  return images;
}
