# PROGRESS.md

Project build status across phases.

## Current Phase
- **Phase 4: Gemini Bill/PDF Extraction, Background Worker Queue & Cost Guard** — Complete (awaiting Phase 5 screen list approval + "continue")

## Completed
- Connected workspace directly to `https://github.com/mayank14112006/Accounting-Software.git` on branch `main` (git identity `mayank14112006 <mayankgoel1411@gmail.com>`).
- **Phase 0 (`2ae7b97`):** Project setup, Drizzle SQLite schema (29 tables, WAL mode, FK enforcement), migration, Tally-style Chart of Accounts seed, design system, `en.ts`, and `AppShell`.
- **Phase 1 (`a136d6f`):** Exact integer math/rounding/GST/stock helpers, accounting engine (double-entry, audit log, period lock, ledgers, Trial Balance), Parties & Items CRUD + ledgers + stock adjustments, live dashboard shell, 22/22 tests.
- **Phase 2 (`f7a7a8d`):** Shared voucher engine (all 9 types), GST + stock/COGS + back-dated COGS sync, bill-wise settlement, offline UPI QR + 3 print templates, demo data loader/clearer, keyboard-first entry & registers, 26/26 tests.
- **Phase 3 (`0e2203e`):** CSV/Excel bank statement import (`papaparse`, `exceljs`), 5 bank fixtures + sample CSV, auto-detect & saved column mapping, priority rules engine, duplicate detection, balance check, batch posting, undo import, 35/35 tests.
- **Phase 4:**
  - Installed approved Section 2 package: `pdfjs-dist`.
  - Server-side-only Gemini REST client (`src/lib/ai/gemini.ts`) using native `fetch`, structured JSON output, Zod validation, **retry once on invalid JSON**, `needs_manual_entry` fallback, `failed_retry` preservation on errors/timeouts.
  - Strict AI rules (`src/lib/ai/schemas.ts`): account-number masking before AI calls, code recomputation of every line/tax/total (`verifyAndRecomputeBill`), `hasTotalMismatch` flagging, micro-USD cost estimator.
  - Fuzzy matching (`src/lib/ai/fuzzy.ts`): party (GSTIN exact → normalized/token similarity) & item (name + HSN similarity).
  - Password-protected PDF detection (`src/lib/ai/pdf-text.ts`) via `pdfjs-dist`; passwords are kept strictly in memory for the single call and never stored.
  - DB-backed background worker queue (`src/lib/jobs/worker.ts`) using `jobs` table + daily cost guard (`settings` + `ai_usage_logs`).
  - Bill import & bank PDF services (`src/lib/services/bill-import.ts`) + 8 API routes (`/api/ai/usage`, `/api/uploads/bills/*`, `/api/uploads/bank-pdf`, `/api/uploads/[batchId]/ai-suggest`).
  - UI: Multi-file/camera bill photo & PDF upload + AI usage cost-guard strip on `/uploads`, `"AI suggest unmatched"` button on bank review (only sends `suspense` rows), and side-by-side **Bill Review** screen (`/uploads/bills/[batchId]`) with original preview, total-mismatch & duplicate alerts, confidence highlights, PDF unlock/retry, one-tap Create party/item, and Confirm & Post into books + stock.
  - Checks: `40/40` Vitest tests passed, `tsc --noEmit` 0 errors, `next build` clean across 48 routes.

## Next Up
- **Phase 5:** All V1 reports with drill-down, Excel/PDF export, GST summary (`GSTR-1`, `GSTR-3B`, HSN summary), Tally-importable XML export, and full dashboard wiring. (*Requires screen list approval first.*)

## Not Built Yet (Scheduled in Later Phases)
- Full V1 reports, exports, GST summary & Tally XML (Phase 5)
- Global search (`Ctrl+K`), undo, backup/restore, settings, first-run wizard, roles enforcement, CSV opening balance import (Phase 6)

## Known Bugs
- None.
