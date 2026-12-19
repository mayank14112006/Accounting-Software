/**
 * Local PDF text extraction using `pdfjs-dist` with password-protected PDF detection.
 * IMPORTANT: PDF passwords are NEVER stored in the database or on disk.
 */

export interface PdfTextExtractionResult {
  text: string;
  pageCount: number;
  isScanned: boolean;
  needsPassword: boolean;
  invalidPassword: boolean;
}

export async function extractPdfText(
  buffer: Buffer,
  password?: string
): Promise<PdfTextExtractionResult> {
  try {
    // Dynamic import so Next.js server bundles cleanly without pulling worker assets prematurely
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(buffer),
      password: password || undefined,
      useSystemFonts: true,
    });

    const doc = await loadingTask.promise;
    const chunks: string[] = [];
    for (let p = 1; p <= Math.min(doc.numPages, 25); p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      const pageText = content.items
        .map((item) => ("str" in item ? String(item.str) : ""))
        .join(" ");
      if (pageText.trim()) chunks.push(pageText.trim());
    }
    const text = chunks.join("\n").trim();
    return {
      text,
      pageCount: doc.numPages,
      isScanned: text.length < 40,
      needsPassword: false,
      invalidPassword: false,
    };
  } catch (err) {
    const name = (err as { name?: string })?.name ?? "";
    const code = (err as { code?: number })?.code;
    if (name === "PasswordException" || code === 1 || code === 2) {
      return {
        text: "",
        pageCount: 0,
        isScanned: false,
        needsPassword: true,
        invalidPassword: code === 2,
      };
    }
    // If PDF parser cannot read it locally, treat as scanned so Gemini multimodal handles it
    return {
      text: "",
      pageCount: 0,
      isScanned: true,
      needsPassword: false,
      invalidPassword: false,
    };
  }
}
