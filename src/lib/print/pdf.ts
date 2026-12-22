/**
 * A small PDF writer for bills and statements: A4 pages, the standard Helvetica fonts, text, lines,
 * filled boxes and tappable links. It needs no outside service or library.
 *
 * The standard fonts only carry Latin letters, so the rupee sign is written as "Rs." and any
 * character the font does not have is written as "?".
 */

/** Helvetica character widths (per 1000 units of font size) for the printable ASCII range 32–126. */
const HELVETICA_WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556,
  556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
const HELVETICA_BOLD_WIDTHS = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611,
  611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];

export const A4 = { width: 595.28, height: 841.89 };

/** Text as the PDF fonts can show it: the rupee sign becomes "Rs.", unknown characters become "?". */
export function pdfSafeText(text: string): string {
  return (text ?? "")
    .replace(/₹\s?/g, "Rs. ")
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u00A0/g, " ")
    .replace(/[^\x20-\x7E]/g, "?");
}

export function textWidth(text: string, size: number, bold = false): number {
  const table = bold ? HELVETICA_BOLD_WIDTHS : HELVETICA_WIDTHS;
  let units = 0;
  for (const ch of pdfSafeText(text)) units += table[ch.charCodeAt(0) - 32] ?? 556;
  return (units * size) / 1000;
}

/** Cuts text to fit a width, ending with "..." when something was cut. */
export function fitText(text: string, maxWidth: number, size: number, bold = false): string {
  const safe = pdfSafeText(text);
  if (textWidth(safe, size, bold) <= maxWidth) return safe;
  let out = safe;
  while (out.length > 1 && textWidth(`${out}...`, size, bold) > maxWidth) out = out.slice(0, -1);
  return `${out}...`;
}

/** Breaks text into lines that fit a width, at spaces. */
export function wrapText(text: string, maxWidth: number, size: number, bold = false): string[] {
  const lines: string[] = [];
  for (const para of pdfSafeText(text).split("\n")) {
    let line = "";
    for (const word of para.split(" ")) {
      const next = line ? `${line} ${word}` : word;
      if (line && textWidth(next, size, bold) > maxWidth) {
        lines.push(line);
        line = word;
      } else {
        line = next;
      }
    }
    lines.push(line);
  }
  return lines;
}

interface PageState {
  ops: string[];
  links: Array<{ x: number; y: number; w: number; h: number; url: string }>;
}

const num = (n: number) => (Math.round(n * 100) / 100).toString();
const escapeText = (t: string) => pdfSafeText(t).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

/**
 * Builds a PDF page by page. Positions are in points from the top-left corner of the page
 * (72 points to an inch), which is how a bill is naturally laid out.
 */
export class PdfDoc {
  private pages: PageState[] = [];
  private page!: PageState;
  readonly width = A4.width;
  readonly height = A4.height;

  constructor() {
    this.addPage();
  }

  get pageCount(): number {
    return this.pages.length;
  }

  addPage(): void {
    this.page = { ops: [], links: [] };
    this.pages.push(this.page);
  }

  text(x: number, y: number, text: string, opts: { size?: number; bold?: boolean; align?: "left" | "right" | "center"; gray?: number } = {}): void {
    const size = opts.size ?? 9;
    const bold = Boolean(opts.bold);
    const safe = pdfSafeText(text);
    if (!safe) return;
    const w = textWidth(safe, size, bold);
    const startX = opts.align === "right" ? x - w : opts.align === "center" ? x - w / 2 : x;
    const g = opts.gray ?? 0;
    this.page.ops.push(
      `BT ${num(g)} g /${bold ? "F2" : "F1"} ${num(size)} Tf ${num(startX)} ${num(this.height - y)} Td (${escapeText(safe)}) Tj ET`
    );
  }

  line(x1: number, y1: number, x2: number, y2: number, opts: { width?: number; gray?: number } = {}): void {
    this.page.ops.push(
      `${num(opts.gray ?? 0.6)} G ${num(opts.width ?? 0.5)} w ${num(x1)} ${num(this.height - y1)} m ${num(x2)} ${num(this.height - y2)} l S`
    );
  }

  rect(x: number, y: number, w: number, h: number, opts: { gray?: number } = {}): void {
    this.page.ops.push(`${num(opts.gray ?? 0)} g ${num(x)} ${num(this.height - y - h)} ${num(w)} ${num(h)} re f`);
  }

  /** Makes an area of the page open a link when tapped (for example a UPI payment link). */
  link(x: number, y: number, w: number, h: number, url: string): void {
    this.page.links.push({ x, y, w, h, url });
  }

  /** Draws a QR code from its grid of dark and light squares. */
  qr(x: number, y: number, size: number, matrix: boolean[][]): void {
    const n = matrix.length;
    if (n === 0) return;
    const cell = size / n;
    const parts: string[] = ["0 g"];
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (matrix[r]![c]) parts.push(`${num(x + c * cell)} ${num(this.height - y - (r + 1) * cell)} ${num(cell + 0.05)} ${num(cell + 0.05)} re`);
      }
    }
    parts.push("f");
    this.page.ops.push(parts.join(" "));
  }

  toBuffer(): Buffer {
    const objects: string[] = [];
    const add = (body: string) => {
      objects.push(body);
      return objects.length;
    };
    const catalogId = add("");
    const pagesId = add("");
    const fontRegular = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
    const fontBold = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
    const pageIds: number[] = [];
    for (const p of this.pages) {
      const content = p.ops.join("\n");
      const contentId = add(`<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`);
      const annotIds = p.links.map((l) =>
        add(
          `<< /Type /Annot /Subtype /Link /Rect [${num(l.x)} ${num(this.height - l.y - l.h)} ${num(l.x + l.w)} ${num(this.height - l.y)}] /Border [0 0 0] /A << /S /URI /URI (${l.url
            .replace(/\\/g, "\\\\")
            .replace(/\(/g, "\\(")
            .replace(/\)/g, "\\)")}) >> >>`
        )
      );
      pageIds.push(
        add(
          `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${num(this.width)} ${num(this.height)}] /Contents ${contentId} 0 R ` +
            `/Resources << /Font << /F1 ${fontRegular} 0 R /F2 ${fontBold} 0 R >> >>` +
            (annotIds.length ? ` /Annots [${annotIds.map((i) => `${i} 0 R`).join(" ")}]` : "") +
            " >>"
        )
      );
    }
    objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
    objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((i) => `${i} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;

    let pdf = "%PDF-1.4\n";
    const offsets: number[] = [];
    objects.forEach((body, i) => {
      offsets.push(Buffer.byteLength(pdf, "latin1"));
      pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    });
    const xref = Buffer.byteLength(pdf, "latin1");
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const o of offsets) pdf += `${String(o).padStart(10, "0")} 00000 n \n`;
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(pdf, "latin1");
  }
}
