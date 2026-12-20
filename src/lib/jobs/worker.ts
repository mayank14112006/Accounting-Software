import { and, asc, eq, lte } from "drizzle-orm";
import type { AppDb } from "@/db/index.ts";
import { jobs, settings } from "@/db/schema/core.ts";
import { aiUsageLogs } from "@/db/schema/imports.ts";
import { newId } from "../accounting/engine.ts";
import { getTodayIST } from "../accounting/dates.ts";
import { estimateGeminiCostMicroUsd } from "../ai/schemas.ts";

export const DEFAULT_DAILY_AI_LIMIT = 50;
const AI_CONFIG_KEY = "ai_config";

export interface StoredAiConfig {
  apiKey?: string | null;
  model?: string | null;
}

export function getRawAiConfig(db: AppDb, businessId: string): StoredAiConfig {
  const row = db
    .select()
    .from(settings)
    .where(and(eq(settings.businessId, businessId), eq(settings.key, AI_CONFIG_KEY)))
    .get();
  if (!row) return {};
  try {
    return JSON.parse(row.valueJson) as StoredAiConfig;
  } catch {
    return {};
  }
}

export function saveAiSettings(
  db: AppDb,
  businessId: string,
  input: { apiKey?: string | null; model?: string | null; dailyLimit?: number }
): void {
  const now = new Date().toISOString();
  const prev = getRawAiConfig(db, businessId);
  const next: StoredAiConfig = {
    apiKey:
      input.apiKey !== undefined
        ? (input.apiKey?.trim() || null)
        : (prev.apiKey ?? null),
    model:
      input.model !== undefined
        ? (input.model?.trim() || "gemini-2.5-flash")
        : (prev.model ?? "gemini-2.5-flash"),
  };

  const existing = db
    .select({ id: settings.id })
    .from(settings)
    .where(and(eq(settings.businessId, businessId), eq(settings.key, AI_CONFIG_KEY)))
    .get();
  if (existing) {
    db.update(settings)
      .set({ valueJson: JSON.stringify(next), updatedAt: now })
      .where(eq(settings.id, existing.id))
      .run();
  } else {
    db.insert(settings)
      .values({
        id: newId("set"),
        businessId,
        key: AI_CONFIG_KEY,
        valueJson: JSON.stringify(next),
        updatedAt: now,
      })
      .run();
  }

  if (input.dailyLimit !== undefined) {
    setAiDailyLimit(db, businessId, input.dailyLimit);
  }
}

export function getAiSettingsSummary(
  db: AppDb,
  businessId: string
): {
  configured: boolean;
  source: "settings" | "env" | "none";
  keyMasked: string | null;
  model: string;
  dailyLimit: number;
} {
  const stored = getRawAiConfig(db, businessId);
  const storedKey = stored.apiKey?.trim() || null;
  const envKey = process.env.GEMINI_API_KEY?.trim() || null;
  const activeKey = storedKey ?? envKey;
  const source: "settings" | "env" | "none" = storedKey
    ? "settings"
    : envKey
      ? "env"
      : "none";
  const keyMasked = activeKey
    ? `••••${activeKey.slice(-4)}`
    : null;
  const model = stored.model?.trim() || process.env.GEMINI_MODEL?.trim() || "gemini-2.5-flash";
  return {
    configured: Boolean(activeKey),
    source,
    keyMasked,
    model,
    dailyLimit: getAiDailyLimit(db, businessId),
  };
}

/**
 * Resets any jobs left stuck in `processing` (for example after an unexpected restart)
 * back to `pending` so they resume cleanly.
 */
export function requeueStaleProcessingJobs(db: AppDb): number {
  const now = new Date().toISOString();
  const stuck = db
    .select({ id: jobs.id })
    .from(jobs)
    .where(eq(jobs.status, "processing"))
    .all();
  for (const j of stuck) {
    db.update(jobs)
      .set({ status: "pending", lockedAt: null, runAfter: now, updatedAt: now })
      .where(eq(jobs.id, j.id))
      .run();
  }
  return stuck.length;
}

export function getAiDailyLimit(db: AppDb, businessId: string): number {
  const row = db
    .select()
    .from(settings)
    .where(and(eq(settings.businessId, businessId), eq(settings.key, "ai_daily_doc_limit")))
    .get();
  if (!row) return DEFAULT_DAILY_AI_LIMIT;
  try {
    const parsed = JSON.parse(row.valueJson) as { limit?: number };
    return typeof parsed.limit === "number" && parsed.limit >= 0 ? parsed.limit : DEFAULT_DAILY_AI_LIMIT;
  } catch {
    return DEFAULT_DAILY_AI_LIMIT;
  }
}

export function setAiDailyLimit(db: AppDb, businessId: string, limit: number): number {
  const clean = Math.max(0, Math.floor(limit));
  const now = new Date().toISOString();
  const existing = db
    .select()
    .from(settings)
    .where(and(eq(settings.businessId, businessId), eq(settings.key, "ai_daily_doc_limit")))
    .get();
  if (existing) {
    db.update(settings)
      .set({ valueJson: JSON.stringify({ limit: clean }), updatedAt: now })
      .where(eq(settings.id, existing.id))
      .run();
  } else {
    db.insert(settings)
      .values({
        id: newId("set"),
        businessId,
        key: "ai_daily_doc_limit",
        valueJson: JSON.stringify({ limit: clean }),
        updatedAt: now,
      })
      .run();
  }
  return clean;
}

export function getAiUsageSummary(db: AppDb, businessId: string, date = getTodayIST()) {
  const limit = getAiDailyLimit(db, businessId);
  const todayRows = db
    .select()
    .from(aiUsageLogs)
    .where(and(eq(aiUsageLogs.businessId, businessId), eq(aiUsageLogs.usageDate, date)))
    .all();

  const docsUsedToday = todayRows
    .filter((r) => r.status === "success" || r.status === "retry")
    .reduce((s, r) => s + r.documentCount, 0);
  const estimatedCostMicroUsdToday = todayRows.reduce(
    (s, r) => s + r.estimatedCostMicroUsd,
    0
  );

  return {
    date,
    dailyLimit: limit,
    docsUsedToday,
    remainingToday: Math.max(0, limit - docsUsedToday),
    limitReached: docsUsedToday >= limit,
    estimatedCostMicroUsdToday,
  };
}

export function logAiUsage(
  db: AppDb,
  entry: {
    businessId: string;
    model: string;
    batchId?: string | null;
    inputTokens: number;
    outputTokens: number;
    status: "success" | "retry" | "failed";
    errorMessage?: string | null;
    documentCount?: number;
  }
) {
  const now = new Date().toISOString();
  db.insert(aiUsageLogs)
    .values({
      id: newId("aiu"),
      businessId: entry.businessId,
      usageDate: getTodayIST(new Date(now)),
      model: entry.model,
      documentCount: entry.documentCount ?? 1,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      estimatedCostMicroUsd: estimateGeminiCostMicroUsd(entry.inputTokens, entry.outputTokens),
      batchId: entry.batchId ?? null,
      status: entry.status,
      errorMessage: entry.errorMessage ?? null,
      createdAt: now,
    })
    .run();
}

export function enqueueJob(
  db: AppDb,
  input: {
    businessId: string;
    type: string;
    payload: Record<string, unknown>;
    maxAttempts?: number;
  }
): string {
  const id = newId("job");
  const now = new Date().toISOString();
  db.insert(jobs)
    .values({
      id,
      businessId: input.businessId,
      type: input.type,
      payloadJson: JSON.stringify(input.payload),
      status: "pending",
      attempts: 0,
      maxAttempts: input.maxAttempts ?? 2,
      runAfter: now,
      lockedAt: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return id;
}

export type JobHandler = (
  db: AppDb,
  job: { id: string; businessId: string; type: string; payload: Record<string, unknown> }
) => Promise<void>;

/**
 * Simple DB-backed worker loop (no Redis). Claims pending jobs due now, executes handler,
 * marks completed, or retries / moves to dead status on error.
 */
export async function processPendingJobs(
  db: AppDb,
  handlers: Record<string, JobHandler>,
  maxJobs = 5,
  options?: { resumeStaleProcessing?: boolean }
): Promise<{ processed: number; failed: number }> {
  if (options?.resumeStaleProcessing) {
    requeueStaleProcessingJobs(db);
  }
  let processed = 0;
  let failed = 0;

  for (let i = 0; i < maxJobs; i++) {
    const now = new Date().toISOString();
    const next = db
      .select()
      .from(jobs)
      .where(and(eq(jobs.status, "pending"), lte(jobs.runAfter, now)))
      .orderBy(asc(jobs.createdAt))
      .get();
    if (!next) break;

    db.update(jobs)
      .set({
        status: "processing",
        attempts: next.attempts + 1,
        lockedAt: now,
        updatedAt: now,
      })
      .where(eq(jobs.id, next.id))
      .run();

    const handler = handlers[next.type];
    if (!handler) {
      db.update(jobs)
        .set({
          status: "dead",
          lastError: `Unknown job type: ${next.type}`,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(jobs.id, next.id))
        .run();
      failed += 1;
      continue;
    }

    try {
      const payload = JSON.parse(next.payloadJson) as Record<string, unknown>;
      await handler(db, {
        id: next.id,
        businessId: next.businessId,
        type: next.type,
        payload,
      });
      db.update(jobs)
        .set({ status: "completed", lockedAt: null, updatedAt: new Date().toISOString() })
        .where(eq(jobs.id, next.id))
        .run();
      processed += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Job failed";
      const attempts = next.attempts + 1;
      const isDead = attempts >= next.maxAttempts;
      db.update(jobs)
        .set({
          status: isDead ? "failed" : "pending",
          lastError: msg,
          lockedAt: null,
          runAfter: new Date(Date.now() + 5000).toISOString(),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(jobs.id, next.id))
        .run();
      failed += 1;
    }
  }

  return { processed, failed };
}
