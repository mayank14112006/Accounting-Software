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
      const res = await fetchFn(endpoint, {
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

export async function extractBillWithGemini(params: {
  mimeType: string;
  buffer: Buffer;
  extractedText?: string | null;
  fetchImpl?: typeof fetch;
  apiKeyOverride?: string | null;
  modelOverride?: string | null;
}): Promise<{ data: ExtractedBill; meta: GeminiCallMeta }> {
  const safeText = params.extractedText ? maskSensitiveNumbers(params.extractedText) : null;
  const prompt = `You are extracting structured Indian GST invoice fields. Return ONLY JSON. Do NOT guess missing totals. Never perform accounting decisions.
Required JSON keys:
- documentKind: "purchase_bill" or "sales_bill"
- partyName: string | null (supplier name for purchase bill)
- partyGstin: string | null (15-char GSTIN if clearly visible)
- billNumber: string | null
- billDate: string | null (YYYY-MM-DD)
- placeOfSupplyStateCode: string | null (2-digit Indian state code)
- isReverseCharge: boolean
- lines: array of { name, hsnSac, qty (number), unit, rate (number), discount (number), gstRatePercent (number), cessRatePercent (number), confidence (0..1) }
- extractedTotal: number | null (printed grand total on bill)
- confidence: { partyName, partyGstin, billNumber, billDate, extractedTotal } (each 0..1)
${safeText ? `\nExtracted text (account numbers masked):\n${safeText.slice(0, 12000)}` : ""}`;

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
  buffer: Buffer;
  extractedText?: string | null;
  fetchImpl?: typeof fetch;
  apiKeyOverride?: string | null;
  modelOverride?: string | null;
}): Promise<{ data: ExtractedBankPdf; meta: GeminiCallMeta }> {
  const safeText = params.extractedText ? maskSensitiveNumbers(params.extractedText) : null;
  const prompt = `Extract bank statement transactions into structured JSON. Mask any account numbers. Return ONLY JSON:
{
  "openingBalance": number | null,
  "closingBalance": number | null,
  "rows": [{ "date": "YYYY-MM-DD", "narration": string, "referenceNo": string | null, "debit": number, "credit": number, "balance": number | null }]
}
${safeText ? `\nStatement text:\n${safeText.slice(0, 20000)}` : ""}`;

  return callGeminiStructured({
    prompt,
    schema: extractedBankPdfSchema,
    inlineData: safeText
      ? undefined
      : {
          mimeType: "application/pdf",
          base64: params.buffer.toString("base64"),
        },
    fetchImpl: params.fetchImpl,
    apiKeyOverride: params.apiKeyOverride,
    modelOverride: params.modelOverride,
  });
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
