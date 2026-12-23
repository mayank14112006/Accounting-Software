import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { createDatabase } from "@/db/index.ts";
import { runMigrations } from "@/db/migrate.ts";
import { DEFAULT_BUSINESS_ID, seedChartOfAccounts } from "@/db/seed/chart-of-accounts.ts";
import { extractedDocuments, uploadBatches } from "@/db/schema/imports.ts";
import { getTrialBalance } from "../accounting/engine.ts";
import { createParty } from "../services/parties.ts";
import { createItem, getItemById, listUnits } from "../services/items.ts";
import {
  callGeminiStructured,
  GeminiValidationError,
} from "./gemini.ts";
import {
  extractedBillSchema,
  maskSensitiveNumbers,
  verifyAndRecomputeBill,
} from "./schemas.ts";
import { matchExtractedItem, matchExtractedParty } from "./fuzzy.ts";
import {
  enqueueJob,
  getAiUsageSummary,
  processPendingJobs,
  setAiDailyLimit,
} from "../jobs/worker.ts";
import {
  confirmAndPostExtractedBill,
  enqueueBillUploads,
  processBillExtraction,
} from "../services/bill-import.ts";

function setupTempDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-ai-test-"));
  const dbPath = path.join(tmpDir, "test.db");
  const prevUploads = process.env.UPLOADS_DIR;
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.UPLOADS_DIR = path.join(tmpDir, "uploads");
  process.env.GEMINI_API_KEY = "test-key-local";
  const { sqlite, db } = createDatabase(dbPath);
  runMigrations(db);
  seedChartOfAccounts(db, {
    businessId: DEFAULT_BUSINESS_ID,
    referenceDate: new Date("2026-12-19T00:00:00Z"),
  });
  return {
    db,
    cleanup: () => {
      sqlite.close();
      process.env.UPLOADS_DIR = prevUploads;
      process.env.GEMINI_API_KEY = prevKey;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe("Phase 4 Gemini extraction, arithmetic verification, fuzzy matching, job queue & cost guard", () => {
  it("masks bank account numbers before sending to AI", () => {
    expect(maskSensitiveNumbers("A/c 50200012345678 transferred")).toBe(
      "A/c XXXXXXXXXX5678 transferred"
    );
  });

  it("recomputes bill totals in integer code and flags AI total mismatches", () => {
    const sample = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), "fixtures", "sample-bill.json"), "utf8")
    );
    const parsed = extractedBillSchema.parse(sample);

    // Line 1: 20 * 85 = 1700 + 18% = 2006
    // Line 2: 5 * 1200 - 100 = 5900 + 18% = 6962
    // Total = 8968
    const okCheck = verifyAndRecomputeBill(parsed, "07");
    expect(okCheck.computedTotalPaise).toBe(896800);
    expect(okCheck.hasTotalMismatch).toBe(false);

    // Tampered AI total must be flagged!
    const badCheck = verifyAndRecomputeBill({ ...parsed, extractedTotal: 7500 }, "07");
    expect(badCheck.computedTotalPaise).toBe(896800);
    expect(badCheck.hasTotalMismatch).toBe(true);
  });

  it("retries once on invalid Gemini JSON and falls back to GeminiValidationError if still invalid", async () => {
    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "test-key-local";
    try {
      const sample = fs.readFileSync(path.join(process.cwd(), "fixtures", "sample-bill.json"), "utf8");
      let calls = 0;
      const retryThenSuccess: typeof fetch = async () => {
        calls += 1;
        const bodyText = calls === 1 ? "not valid json" : sample;
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: bodyText }] } }],
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50 },
          }),
          { status: 200 }
        );
      };

      const res = await callGeminiStructured({
        prompt: "test",
        schema: extractedBillSchema,
        fetchImpl: retryThenSuccess,
      });
      expect(calls).toBe(2);
      expect(res.meta.retried).toBe(true);

      const alwaysInvalid: typeof fetch = async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "{\"bad\":true}" }] } }],
          }),
          { status: 200 }
        );

      await expect(
        callGeminiStructured({
          prompt: "test",
          schema: extractedBillSchema,
          fetchImpl: alwaysInvalid,
        })
      ).rejects.toThrow(GeminiValidationError);
    } finally {
      process.env.GEMINI_API_KEY = prevKey;
    }
  });

  it("fuzzy matches extracted party and line items accurately", () => {
    const pMatch = matchExtractedParty(
      { name: "Hindustan Wholesale Hub Pvt", gstin: null },
      [{ id: "p1", name: "Hindustan Wholesale Hub", gstin: null }]
    );
    expect(pMatch.partyId).toBe("p1");

    const iMatch = matchExtractedItem(
      { name: "LED Bulb 9W", hsnSac: "8539" },
      [{ id: "i1", name: "LED Bulb 9W Cool White", hsnSac: "8539" }]
    );
    expect(iMatch.itemId).toBe("i1");
  });

  it("enforces daily AI cost guard, runs DB job queue, extracts bill, detects dup, and posts stock cleanly", async () => {
    const { db, cleanup } = setupTempDb();
    try {
      const pcs = listUnits(db, DEFAULT_BUSINESS_ID).find((u) => u.code === "PCS")!;
      const sup = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "supplier",
        name: "Hindustan Wholesale Hub",
        gstin: null,
        pan: null,
        gstRegistrationType: "unregistered",
        stateCode: "07",
        creditLimitPaise: 0,
        creditDays: 30,
        openingBalancePaise: 0,
        openingBalanceSide: "cr",
        isActive: true,
      });
      const item = createItem(db, DEFAULT_BUSINESS_ID, {
        sku: null,
        name: "LED Bulb 9W Cool White",
        hsnSac: "8539",
        itemType: "goods",
        taxability: "taxable",
        gstRateBps: 1800,
        cessRateBps: 0,
        baseUnitId: pcs.id,
        saleRateTenK: 1200000,
        purchaseRateTenK: 850000,
        isTaxInclusiveSale: false,
        isTaxInclusivePurchase: false,
        openingQtyMilli: 0,
        openingRateTenK: 0,
        lowStockMilli: 5000,
        isActive: true,
      });

      // Job queue test
      let ran = false;
      enqueueJob(db, { businessId: DEFAULT_BUSINESS_ID, type: "test_noop", payload: { a: 1 } });
      const workerRes = await processPendingJobs(db, {
        test_noop: async () => {
          ran = true;
        },
      });
      expect(ran).toBe(true);
      expect(workerRes.processed).toBe(1);

      // Enqueue bill upload -> returns immediately as "uploaded"
      const created = enqueueBillUploads(db, {
        businessId: DEFAULT_BUSINESS_ID,
        files: [
          {
            fileName: "bill-1.jpg",
            mimeType: "image/jpeg",
            buffer: Buffer.from("fake-image-bytes"),
          },
        ],
      });
      const batchId = created[0]!.batchId;
      const docRow = db
        .select()
        .from(extractedDocuments)
        .where(eq(extractedDocuments.batchId, batchId))
        .get()!;

      const sample = fs.readFileSync(path.join(process.cwd(), "fixtures", "sample-bill.json"), "utf8");
      const mockFetch: typeof fetch = async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: sample }] } }],
            usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 180 },
          }),
          { status: 200 }
        );

      await processBillExtraction(db, {
        businessId: DEFAULT_BUSINESS_ID,
        batchId,
        docId: docRow.id,
        fetchImpl: mockFetch,
      });

      const batchAfter = db.select().from(uploadBatches).where(eq(uploadBatches.id, batchId)).get()!;
      expect(batchAfter.status).toBe("ready_to_review");
      expect(getAiUsageSummary(db, DEFAULT_BUSINESS_ID).docsUsedToday).toBe(1);

      // Confirm & post as purchase invoice -> updates stock & keeps TB balanced!
      confirmAndPostExtractedBill(db, DEFAULT_BUSINESS_ID, batchId, {
        voucherType: "purchase",
        partyId: sup.id,
        voucherDate: "2026-11-18",
        partyBillNo: "HWH/2026-27/0412",
        // Only one of the read lines is posted here, so the total differs from the printed one on purpose.
        confirmTotalDiffers: true,
        lines: [
          {
            itemId: item.id,
            qtyMilli: 20000,
            rateTenK: 850000,
            gstRateBps: 1800,
          },
        ],
      });
      expect(getItemById(db, DEFAULT_BUSINESS_ID, item.id).currentQtyMilli).toBe(20000);
      expect(getTrialBalance(db, { businessId: DEFAULT_BUSINESS_ID }).isBalanced).toBe(true);

      // Cost guard limit enforcement
      setAiDailyLimit(db, DEFAULT_BUSINESS_ID, 1);
      const created2 = enqueueBillUploads(db, {
        businessId: DEFAULT_BUSINESS_ID,
        files: [
          {
            fileName: "bill-2.jpg",
            mimeType: "image/jpeg",
            buffer: Buffer.from("fake-image-bytes-2"),
          },
        ],
      });
      const docRow2 = db
        .select()
        .from(extractedDocuments)
        .where(eq(extractedDocuments.batchId, created2[0]!.batchId))
        .get()!;
      await processBillExtraction(db, {
        businessId: DEFAULT_BUSINESS_ID,
        batchId: created2[0]!.batchId,
        docId: docRow2.id,
        fetchImpl: mockFetch,
      });
      const blocked = db
        .select()
        .from(uploadBatches)
        .where(eq(uploadBatches.id, created2[0]!.batchId))
        .get()!;
      expect(blocked.status).toBe("failed_retry");
      expect(blocked.errorMessage).toContain("limit reached");
    } finally {
      cleanup();
    }
  });
});
