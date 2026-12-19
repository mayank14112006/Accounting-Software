# PROGRESS.md

Project build status across phases.

## Current Phase
- **Phase 3: Bank Statement Import (CSV/Excel, no AI)** — Complete (awaiting approval to begin Phase 4)

## Completed
- Connected workspace directly to `https://github.com/mayank14112006/Accounting-Software.git` on branch `main` (git identity `mayank14112006 <mayankgoel1411@gmail.com>`).
- **Phase 0 (`2ae7b97`):** Project setup, Drizzle SQLite schema (29 tables, WAL mode, FK enforcement), migration, Tally-style Chart of Accounts seed, design system, `en.ts`, and `AppShell`.
- **Phase 1 (`a136d6f`):** Exact integer math/rounding/GST/stock helpers, accounting engine (double-entry, audit log, period lock, ledgers, Trial Balance), Parties & Items CRUD + ledgers + stock adjustments, live dashboard shell, 22/22 tests.
- **Phase 2 (`f7a7a8d`):** Shared voucher engine (all 9 types), GST + stock/COGS + back-dated COGS sync, bill-wise settlement, offline UPI QR + 3 print templates, demo data loader/clearer, keyboard-first entry & registers, 26/26 tests.
- **Phase 3:**
  - Installed approved Section 2 packages: `papaparse`, `@types/papaparse`, `exceljs`.
  - Added anonymised Indian bank CSV fixtures (`fixtures/bank-{sbi,hdfc,icici,axis,kotak}.csv` + `sample-bank-statement.csv`).
  - Built code-based CSV/Excel parser (`src/lib/bank/parser.ts`): header auto-detection, saved column mapping signature, flexible Indian date parsing, strict integer paise amounts, SHA-256 `rowFingerprint` duplicate hash, and `opening + credits - debits = closing` balance check.
  - Built priority rules matcher (`src/lib/bank/matcher.ts`): (1) saved user rules by priority → (2) exact/fuzzy party name match → (3) `Suspense A/c` fallback.
  - Built bank import service (`src/lib/services/bank-import.ts`) + 10 API routes (`/api/bank-accounts`, `/api/bank-rules`, `/api/uploads/*`): local file storage in `./data/uploads/`, duplicate detection across prior batches, learn-rule-on-correction, `approve-high`, atomic batch posting (`receipt`/`payment`/`contra`/`journal`), and `undo` import (cancels posted vouchers cleanly).
  - Built UI screens: `/uploads` (drag-and-drop CSV/Excel + quick bank account creator + batch history), `/uploads/[batchId]` (manual mapping step + hero review screen with balance check strip, filters, confidence badges, inline ledger editing, save-rule prompt, `Approve all high-confidence`, `Post confirmed`, `Undo import`), `/uploads/rules` (bank accounts & priority rules manager). Enabled sidebar & floating `+ Upload` button.
  - Checks: `35/35` Vitest tests passed (all 6 CSV fixtures + Excel `.xlsx` + rules priority + dedup + post + undo TB balance check), `tsc --noEmit` 0 errors, `next build` clean across 39 routes.

## Next Up
- **Phase 4:** Google Gemini API (server-side only via native `fetch` + Zod structured JSON): bill photos & PDF/scanned bank statements, DB-backed background worker queue (`jobs` table), confidence flags, code arithmetic verification, stock updates, fuzzy matching, password-protected PDF support, daily cost guard.

## Not Built Yet (Scheduled in Later Phases)
- Gemini extraction, background worker queue, PDF/bill photo reading & cost guard (Phase 4)
- Full V1 reports with drill-down, Excel/PDF exports, GST summary, Tally XML export (Phase 5)
- Global search (`Ctrl+K`), undo, backup/restore, settings, wizard, roles enforcement (Phase 6)

## Known Bugs
- None.
