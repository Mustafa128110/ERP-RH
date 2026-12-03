import sharp from "sharp";

export type ReceiptContent = { title: string; subtitle: string; lines: string[] };
export function escapeXml(value: string): string {
  return value.replace(/[<>&"']/g, char => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[char]!);
}

export function receiptPages(content: ReceiptContent): string[] {
  const lines = content.lines.flatMap(line => {
    const wrapped: string[] = [];
    for (let start = 0; start < Math.max(1, line.length); start += 64) wrapped.push(line.slice(start, start + 64));
    return wrapped;
  });
  const pages: string[] = [];
  const count = Math.max(1, Math.ceil(lines.length / 32));
  for (let page = 0; page < count; page++) {
    const shown = lines.slice(page * 32, (page + 1) * 32), height = 240 + shown.length * 34;
    pages.push(`<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="${height}" viewBox="0 0 1000 ${height}"><rect width="1000" height="${height}" fill="#fff"/><rect width="1000" height="12" fill="#10263f"/><g font-family="Arial, sans-serif" fill="#10263f"><text x="48" y="65" font-size="32" font-weight="bold">Royal Hardware</text><text x="48" y="108" font-size="25">${escapeXml(content.title)}</text><text x="48" y="143" font-size="20">${escapeXml(content.subtitle)}</text><path d="M48 162H952" stroke="#d9dfe5"/>${shown.map((line, index) => `<text x="48" y="${201 + index * 34}" font-size="22">${escapeXml(line)}</text>`).join("")}<text x="48" y="${height - 18}" font-size="16">ERP record · Page ${page + 1} / ${count}</text></g></svg>`);
  }
  return pages;
}

export async function renderReceipt(content: ReceiptContent): Promise<Buffer[]> {
  const images: Buffer[] = [];
  for (const svg of receiptPages(content)) images.push(await sharp(Buffer.from(svg)).png().toBuffer());
  return images;
}
