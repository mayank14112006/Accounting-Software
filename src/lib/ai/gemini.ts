import { splitStatementText } from "../bank/statement-check.ts";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/db/index.ts";
import { settings } from "@/db/schema/core.ts";
import {
  bankAiSuggestionSchema,
  extractedBankPdfSchema,
  extractedBillSchema,
  maskSensitiveNumbers,
  type BankAiSuggestion,
  type ExtractedBankPdf,
  type ExtractedBill,
} from "./schemas.ts";

export interface GeminiCallMeta {
  model: string;
  inputTokens: number;
  outputTokens: number;
  retried: boolean;
}

export class GeminiUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GeminiUnavailableError";
  }
}

/** What to tell the user when the AI could not be used, in plain words. Technical detail stays in the server log. */
export function plainAiError(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err ?? "");
  if (/HTTP 503|HTTP 429|UNAVAILABLE|high demand|overloaded|RESOURCE_EXHAUSTED|quota/i.test(text)) return "The AI helper is busy right now. Try again in a minute, or enter this by hand.";
  if (/HTTP 40[13]|API key|PERMISSION_DENIED|UNAUTHENTICATED/i.test(text)) return "The AI helper is not set up correctly: its key was not accepted. Check the key in Settings, or enter this by hand.";
  if (/not configured|no api key|missing.*key/i.test(text)) return "The AI helper is not set up. Add a key in Settings, or enter this by hand.";
  if (/fetch failed|ENOTFOUND|ECONN|network|timed? ?out/i.test(text)) return "The AI helper could not be reached. Check your internet connection and try again, or enter this by hand.";
  if (err instanceof Error && err.name === "GeminiValidationError") return "The AI helper could not read this clearly. Try again, or enter it by hand.";
  return "The AI helper could not do this just now. Try again, or enter it by hand.";
}

export class GeminiValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GeminiValidationError";
  }
}

export function getGeminiConfig(
  db?: AppDb,
  businessId?: string
): { apiKey: string | null; model: string } {
  let storedKey: string | null = null;
  let storedModel: string | null = null;
  if (db && businessId) {
    try {
      const row = db
        .select({ valueJson: settings.valueJson })
        .from(settings)
        .where(and(eq(settings.businessId, businessId), eq(settings.key, "ai_config")))
        .get();
      if (row) {
        const parsed = JSON.parse(row.valueJson) as { apiKey?: string | null; model?: string | null };
        storedKey = parsed.apiKey?.trim() || null;
        storedModel = parsed.model?.trim() || null;
      }
    } catch {
      // ignore if settings table unavailable
    }
  }
  return {
    apiKey: storedKey ?? (process.env.GEMINI_API_KEY?.trim() || null),
    model: storedModel ?? (process.env.GEMINI_MODEL?.trim() || "gemini-2.5-flash"),
  };
}

interface GeminiResponseJson {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string }>;
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
  };
  error?: { message?: string };
}

/**
 * Server-side ONLY Gemini REST caller with:
 * - Structured JSON output (`responseMimeType: "application/json"`)
 * - Zod schema validation
 * - Retry ONCE on invalid JSON/schema output, then throws `GeminiValidationError`
 *   so caller can move document to `"needs_manual_entry"`
 * - Timeout & network failure throws `GeminiUnavailableError` so caller keeps upload
 *   in `"failed_retry"` (never loses an upload!)
 */
async function fetchWhenBusy(fetchFn: typeof fetch, pauseMs: number, url: string, init: RequestInit): Promise<Response> {
  let res = await fetchFn(url, init);
  for (let attempt = 1; attempt <= 3 && (res.status === 503 || res.status === 429 || res.status === 500); attempt++) {
    await new Promise((r) => setTimeout(r, pauseMs * attempt));
    res = await fetchFn(url, init);
  }
  return res;
}

export async function callGeminiStructured<T>(params: {
  prompt: string;
  schema: z.ZodType<T, z.ZodTypeDef, unknown>;
  inlineData?: { mimeType: string; base64: string };
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  apiKeyOverride?: string | null;
  modelOverride?: string | null;
}): Promise<{ data: T; meta: GeminiCallMeta }> {
  const defaults = getGeminiConfig();
  const apiKey = params.apiKeyOverride?.trim() || defaults.apiKey;
  const model = params.modelOverride?.trim() || defaults.model;
  if (!apiKey) {
    throw new GeminiUnavailableError(
      "AI document reading key is not set. Add it under Settings before reading bills."
    );
  }

  const fetchFn = params.fetchImpl ?? fetch;
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const parts: Array<Record<string, unknown>> = [{ text: params.prompt }];
  if (params.inlineData) {
    parts.push({
      inlineData: {
        mimeType: params.inlineData.mimeType,
        data: params.inlineData.base64,
      },
    });
  }

  let inputTokens = 0;
  let outputTokens = 0;
  let lastValidationErr = "";

  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 45000);

    let json: GeminiResponseJson;
    try {
      // D3: a busy service is tried again by itself (three times, with a pause) before giving up.
      const res = await fetchWhenBusy(fetchFn, params.fetchImpl ? 0 : 1500, endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts:
                attempt === 0
                  ? parts
                  : [
                      {
                        text: `${params.prompt}\n\nIMPORTANT: Your previous response failed schema validation (${lastValidationErr}). Return strictly valid JSON matching the required fields.`,
                      },
                      ...(params.inlineData ? [{ inlineData: { mimeType: params.inlineData.mimeType, data: params.inlineData.base64 } }] : []),
                    ],
            },
          ],
          generationConfig: {
            responseMimeType: "application/json",
            temperature: 0.1,
          },
        }),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new GeminiUnavailableError(
          `Gemini API returned HTTP ${res.status}: ${errText.slice(0, 200)}`
        );
      }
      json = (await res.json()) as GeminiResponseJson;
    } catch (err) {
      if (err instanceof GeminiUnavailableError) throw err;
      throw new GeminiUnavailableError(
        err instanceof Error ? err.message : "Gemini request failed or timed out."
      );
    } finally {
      clearTimeout(timer);
    }

    inputTokens += json.usageMetadata?.promptTokenCount ?? 0;
    outputTokens += json.usageMetadata?.candidatesTokenCount ?? 0;

    const rawText = json.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
    try {
      const parsedJson = JSON.parse(rawText);
      const validated = params.schema.parse(parsedJson);
      return {
        data: validated,
        meta: {
          model,
          inputTokens,
          outputTokens,
          retried: attempt === 1,
        },
      };
    } catch (err) {
      lastValidationErr = err instanceof Error ? err.message : "Invalid JSON";
    }
  }

  throw new GeminiValidationError(
    `Gemini returned invalid structured output twice: ${lastValidationErr}`
  );
}

/**
 * The request for reading a bill. The AI is told who we are so it can tell the two sides apart,
 * and is asked for both sides in full. It is never asked to decide whose bill it is, or anything
 * about accounts: the code does that.
 */
export function buildBillPrompt(
  ourBusiness: { name: string; gstin?: string | null; stateCode?: string | null } | null,
  aboutBusiness: string | null,
  safeText: string | null
): string {
  const side = "{ name, gstin, address, city, stateCode (2-digit Indian state code), pincode, phone, email, pan, bankName, bankAccountLast4 (last 4 digits only), ifsc }";
  return `You are reading one Indian bill (tax invoice, cash memo, or bill of supply) and returning what is printed on it as JSON. Return ONLY JSON. Do NOT guess anything that is not printed. Do NOT make accounting decisions.
${ourBusiness ? `The person uploading this bill runs the business "${ourBusiness.name}"${ourBusiness.gstin ? ` (GSTIN ${ourBusiness.gstin})` : ""}${ourBusiness.stateCode ? `, state code ${ourBusiness.stateCode}` : ""}. That business may be the buyer or the seller on this bill. Report both sides exactly as printed; do not swap them.` : ""}
${aboutBusiness ? `What the owner told us about the business:\n${aboutBusiness}\n` : ""}Required JSON keys:
- seller: ${side} (the business that ISSUED the bill, usually printed at the top with its GSTIN)
- buyer: { name, gstin } (the business the bill is MADE OUT TO: "Bill to", "Buyer", "M/s", "Customer"); null if no buyer is written
- paymentMode: "cash" if the bill says cash or paid, "credit" if it shows credit terms or a due date, otherwise "unknown"
- amountPaid: number | null (amount the bill itself says was received or paid)
- dueDate: string | null (YYYY-MM-DD, only if a due date is printed)
- creditDays: number | null (only if the bill prints credit terms such as "Credit 30 days" or "Net 15")
- billsInFile: number (how many separate bills, with different bill numbers, this file holds; 1 for a single bill of any number of pages). If there is more than one, read only the first.
- partyName: string | null (same as seller.name)
- partyGstin: string | null (same as seller.gstin)
- billNumber: string | null
- billDate: string | null (YYYY-MM-DD)
- placeOfSupplyStateCode: string | null (2-digit Indian state code)
- isReverseCharge: boolean
- lines: array of { name, hsnSac, qty (number), unit, rate (number), discount (number), gstRatePercent (number), cessRatePercent (number), confidence (0..1), batchNo, expiryDate (YYYY-MM-DD; for a month and year use its last day), mfgDate (YYYY-MM-DD), serialNumbers (array of the serial, IMEI, chassis or tag numbers printed for this line), details (object of any other printed particulars of the line, for example {"Size": "M", "Colour": "Black"}) }. Leave batchNo, the dates, serialNumbers and details out when the bill does not print them. Include freight, packing and other charge lines as their own lines.
- extractedTotal: number | null (printed grand total on bill)
- confidence: { partyName, partyGstin, billNumber, billDate, extractedTotal } (each 0..1; use a low value for anything blurred, handwritten or hard to read)
${safeText ? `\nText of the bill (account numbers masked):\n${safeText}` : ""}`;
}

export async function extractBillWithGemini(params: {
  /** Who we are, so the two sides of the bill can be told apart. */
  ourBusiness?: { name: string; gstin?: string | null; stateCode?: string | null } | null;
  /** What the owner said about the business (Settings > About my business). */
  aboutBusiness?: string | null;
  mimeType: string;
  buffer: Buffer;
  extractedText?: string | null;
  /** D7: for a file that holds several bills, which one to read (1 is the first). */
  billIndex?: number | null;
  fetchImpl?: typeof fetch;
  apiKeyOverride?: string | null;
  modelOverride?: string | null;
}): Promise<{ data: ExtractedBill; meta: GeminiCallMeta }> {
  const safeText = params.extractedText ? maskSensitiveNumbers(params.extractedText) : null;
  const which =
    params.billIndex && params.billIndex > 1
      ? `This file holds several separate bills. Read ONLY bill number ${params.billIndex}, counting the bills in the order they appear from the first page. Ignore every other bill in the file.\n`
      : "";
  const prompt = which + buildBillPrompt(params.ourBusiness ?? null, params.aboutBusiness ?? null, safeText);

  return callGeminiStructured({
    prompt,
    schema: extractedBillSchema,
    inlineData: safeText
      ? undefined
      : {
          mimeType: params.mimeType,
          base64: params.buffer.toString("base64"),
        },
    fetchImpl: params.fetchImpl,
    apiKeyOverride: params.apiKeyOverride,
    modelOverride: params.modelOverride,
  });
}

export async function extractBankPdfWithGemini(params: {
  /** What the owner said about the business (Settings > About my business). */
  aboutBusiness?: string | null;
  buffer: Buffer;
  extractedText?: string | null;
  fetchImpl?: typeof fetch;
  apiKeyOverride?: string | null;
  modelOverride?: string | null;
}): Promise<{ data: ExtractedBankPdf; meta: GeminiCallMeta }> {
  const safeText = params.extractedText ? maskSensitiveNumbers(params.extractedText) : null;
  const ask = (text: string | null, part: number, parts: number) =>
    callGeminiStructured({
      prompt: `Extract bank statement transactions into structured JSON. Mask any account numbers. Return ONLY JSON:
{
  "openingBalance": number | null,
  "closingBalance": number | null,
  "rows": [{ "date": "YYYY-MM-DD", "narration": string, "referenceNo": string | null, "debit": number, "credit": number, "balance": number | null }]
}
Give every transaction line, in the order printed, with its running balance when one is printed. Do not skip, merge or summarise lines.
${parts > 1 ? `This is part ${part} of ${parts} of one statement. Return only the lines in this part. Give "openingBalance" only if this part prints it, and "closingBalance" only if this part prints it.` : ""}
${params.aboutBusiness ? `What the owner told us about the business:\n${params.aboutBusiness}\n` : ""}${text ? `\nStatement text:\n${text}` : ""}`,
      schema: extractedBankPdfSchema,
      inlineData: text ? undefined : { mimeType: "application/pdf", base64: params.buffer.toString("base64") },
      fetchImpl: params.fetchImpl,
      apiKeyOverride: params.apiKeyOverride,
      modelOverride: params.modelOverride,
    });

  // A scanned statement goes as the file itself. A statement with text goes in parts cut on line
  // ends, so its later pages are read too; the answers are joined in order. Nothing is cut off.
  if (!safeText) return ask(null, 1, 1);
  const parts = splitStatementText(safeText);
  const merged: ExtractedBankPdf = { openingBalance: null, closingBalance: null, rows: [] };
  let meta: GeminiCallMeta | null = null;
  for (let i = 0; i < parts.length; i++) {
    const res = await ask(parts[i]!, i + 1, parts.length);
    if (merged.openingBalance === null || merged.openingBalance === undefined) merged.openingBalance = res.data.openingBalance ?? null;
    if (res.data.closingBalance !== null && res.data.closingBalance !== undefined) merged.closingBalance = res.data.closingBalance;
    merged.rows.push(...res.data.rows);
    meta = meta
      ? { ...res.meta, inputTokens: meta.inputTokens + res.meta.inputTokens, outputTokens: meta.outputTokens + res.meta.outputTokens, retried: meta.retried || res.meta.retried }
      : res.meta;
  }
  return { data: merged, meta: meta! };
}

export async function classifyUnmatchedBankRowsWithGemini(params: {
  rows: ReadonlyArray<{ id: string; narration: string; debitPaise: number; creditPaise: number }>;
  accountNames: readonly string[];
  fetchImpl?: typeof fetch;
  apiKeyOverride?: string | null;
  modelOverride?: string | null;
}): Promise<{ data: BankAiSuggestion; meta: GeminiCallMeta }> {
  const compactRows = params.rows.slice(0, 40).map((r) => ({
    rowId: r.id,
    narration: maskSensitiveNumbers(r.narration),
    type: r.creditPaise > 0 ? "credit" : "debit",
    amountInr: ((r.creditPaise > 0 ? r.creditPaise : r.debitPaise) / 100).toFixed(2),
  }));

  const prompt = `Suggest Indian accounting ledger names for these unmatched bank rows. Only choose from this ledger list: ${params.accountNames.join(
    ", "
  )}. Return ONLY JSON:
{ "suggestions": [{ "rowId": string, "accountCodeOrName": string, "voucherType": "receipt"|"payment"|"contra"|"journal", "confidence": number (0..1) }] }
Rows: ${JSON.stringify(compactRows)}`;

  return callGeminiStructured({
    prompt,
    schema: bankAiSuggestionSchema,
    fetchImpl: params.fetchImpl,
    apiKeyOverride: params.apiKeyOverride,
    modelOverride: params.modelOverride,
  });
}
