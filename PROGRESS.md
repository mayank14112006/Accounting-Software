# PROGRESS.md

Project build status across phases.

## Current Phase
- **Phase 5: Reports, GST Summary, Tally XML, Excel/PDF Export & Dashboard Wiring** — Complete (awaiting approval to begin Phase 6)

## Completed
- Connected workspace directly to `https://github.com/mayank14112006/Accounting-Software.git` on branch `main` (git identity `mayank14112006 <mayankgoel1411@gmail.com>`).
- **Phase 0 (`2ae7b97`):** Project setup, Drizzle SQLite schema (29 tables, WAL mode, FK enforcement), migration, Tally-style Chart of Accounts seed, design system, `en.ts`, and `AppShell`.
- **Phase 1 (`a136d6f`):** Exact integer math/rounding/GST/stock helpers, accounting engine (double-entry, audit log, period lock, ledgers, Trial Balance), Parties & Items CRUD + ledgers + stock adjustments, live dashboard shell, 22/22 tests.
- **Phase 2 (`f7a7a8d`):** Shared voucher engine (all 9 types), GST + stock/COGS + back-dated COGS sync, bill-wise settlement, offline UPI QR + 3 print templates, demo data loader/clearer, keyboard-first entry & registers, 26/26 tests.
- **Phase 3 (`0e2203e`):** CSV/Excel bank statement import (`papaparse`, `exceljs`), 5 bank fixtures + sample CSV, auto-detect & saved column mapping, priority rules engine, duplicate detection, balance check, batch posting, undo import, 35/35 tests.
- **Phase 4 (`3ef0ded`):** Gemini REST client (Zod + retry once + fallback), `pdfjs-dist` password-protected PDF detection, DB-backed `jobs` worker queue, bill arithmetic check & mismatch alert, fuzzy party/item matching, cost guard, side-by-side bill review UI, 40/40 tests.
- **Phase 5:**
  - Reports service (`src/lib/services/reports.ts`): Day Book, Cash/Bank Book, Trial Balance, Profit & Loss (Direct/Indirect, Gross/Net Profit), Balance Sheet (reconciles `Assets === Liabilities + Equity + Net Profit`), Outstanding Aging (`0–30 / 31–60 / 61–90 / 90+`), Sales & Purchase Registers, Stock Summary, GST Summary (`GSTR-1` B2B/B2C/Credit Notes, `GSTR-3B` Output vs ITC vs Net Payable, HSN Summary).
  - Accountant exports: Tally Prime / ERP 9 importable XML envelope (`buildTallyXmlExport`) and Excel `.xlsx` workbooks (`buildExcelBuffer` via `exceljs`) served from `/api/reports/[key]/export`.
  - UI: Reports Hub (`/reports`), unified Report Viewer (`/reports/[key]`) with date-range filter, print-to-PDF button, Excel export, Tally XML download, and General Ledger drill-down (`/reports/ledger/[accountId]`).
  - Dashboard (`/`): wired live **Top Overdue Customers** and **Recent Uploads** panels alongside all KPI tiles and quick actions.
  - Checks: `41/41` Vitest tests passed, `tsc --noEmit` 0 errors, `next build` clean across 52 routes.

## Next Up
- **Phase 6:** Global search (`Ctrl+K`), settings page (business profile, bank/UPI details, invoice defaults, period locking, audit log viewer, negative stock policy), CSV opening balance import, one-click backup/restore zip (DB + uploads), first-run setup wizard, roles groundwork, README polish.

## Not Built Yet (Scheduled in Later Phases)
- Global search (`Ctrl+K`), settings, backup/restore, audit log viewer, period locks UI, CSV opening balances import, wizard (Phase 6)
- V2 / V3 features (only after V1 is complete and approved)

## Known Bugs
- None.
