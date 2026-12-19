# PROGRESS.md

Project build status across phases.

## Current Phase
- **Phase 7 (V2 Wave 1): Dark Mode, Hindi i18n, Simple/Pro Mode, Onboarding Wizard & Bank Recon vs Invoices** — Complete (ready for next V2 wave selection)

## Completed
- Connected workspace directly to `https://github.com/mayank14112006/Accounting-Software.git` on branch `main` (git identity `mayank14112006 <mayankgoel1411@gmail.com>`).
- **Phase 0 (`2ae7b97`):** Project setup, Drizzle SQLite schema (29 tables, WAL mode, FK enforcement), migration, Tally-style Chart of Accounts seed, design system, `en.ts`, and `AppShell`.
- **Phase 1 (`a136d6f`):** Exact integer math/rounding/GST/stock helpers, accounting engine (double-entry, audit log, period lock, ledgers, Trial Balance), Parties & Items CRUD + ledgers + stock adjustments, live dashboard shell, 22/22 tests.
- **Phase 2 (`f7a7a8d`):** Shared voucher engine (all 9 types), GST + stock/COGS + back-dated COGS sync, bill-wise settlement, offline UPI QR + 3 print templates, demo data loader/clearer, keyboard-first entry & registers, 26/26 tests.
- **Phase 3 (`0e2203e`):** CSV/Excel bank statement import (`papaparse`, `exceljs`), 5 bank fixtures + sample CSV, auto-detect & saved column mapping, priority rules engine, duplicate detection, balance check, batch posting, undo import, 35/35 tests.
- **Phase 4 (`3ef0ded`):** Gemini REST client (Zod + retry once + fallback), `pdfjs-dist` password-protected PDF detection, DB-backed `jobs` worker queue, bill arithmetic check & mismatch alert, fuzzy party/item matching, cost guard, side-by-side bill review UI, 40/40 tests.
- **Phase 5 (`6c296db`):** All V1 reports with Tally-style drill-down, GST summary (`GSTR-1`, `GSTR-3B`, HSN), Tally XML & Excel exports, Dashboard Top Overdue Customers & Recent Uploads wiring, 41/41 tests.
- **Phase 6 (`5a6e6d9`):** Live `Ctrl+K` search, Settings hub (Business Profile, Period Locks, Audit Log, Opening Balances CSV, pure-TS `.zip` Backup & Restore, Roles groundwork), finalized `README.md`, 43/43 tests.
- **Phase 7 (V2 Wave 1):**
  - Calm **Dark Mode** CSS tokens (`[data-theme="dark"]`) + top-bar Light/Dark toggle persisted in SQLite.
  - **Hindi translation** (`src/lib/i18n/hi.ts`) + `EN/हिं` switcher in `AppShell` (navigation & core labels).
  - **Simple / Pro mode** toggle persisted in `businesses.ui_mode`.
  - **3-step Onboarding Wizard** (`/onboarding`): Business & GSTIN → Bank & UPI → Clean books or Demo data.
  - **Bank Reconciliation Against Open Invoices**: inline `"Settle bill"` picker on `/uploads/[batchId]` posts receipts/payments with `against_ref` bill settlement and restores bills cleanly on `Undo import`.
  - Checks: `46/46` Vitest tests passed, `tsc --noEmit` 0 errors, `next build` clean across 61 routes.

## Remaining V2 / V3 Ideas (Pick Next)
- Quotations / Sales Orders / Delivery Challans with document linking
- Recurring invoices, price lists & slab pricing, scheme/free qty, transport block
- Batch/serial/expiry tracking & godowns / stock journal
- POS counter mode
- TDS/TCS ledgers, fixed assets & depreciation
- Full Hindi coverage for inner form fields & reports
- Role-based login enforcement (V3) / e-invoice / e-way bill / live bank feeds (V3)

## Known Bugs
- None.
