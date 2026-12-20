# PROGRESS.md

Project build status across phases.

## Current Phase
- **Fix 1: Stock and Profit Accounting (C1, C2, C3, C6)** — Complete (Invariants 1, 2, and 4 verified by unit tests, 200-op fuzz test, repair script migration/idempotency test, and live browser check on demo data). Next: **Fix 2: Bills, settlements and opening balances (C4, C7, S6)**.

## Completed
- Connected workspace directly to `https://github.com/mayank14112006/Accounting-Software.git` on branch `main` (git identity `mayank14112006 <mayankgoel1411@gmail.com>`).
- **Phase 0 (`2ae7b97`):** Project setup, Drizzle SQLite schema (29 tables, WAL mode, FK enforcement), migration, Tally-style Chart of Accounts seed, design system, `en.ts`, and `AppShell`.
- **Phase 1 (`a136d6f`):** Exact integer math/rounding/GST/stock helpers, accounting engine (double-entry, audit log, period lock, ledgers, Trial Balance), Parties & Items CRUD + ledgers + stock adjustments, live dashboard shell.
- **Phase 2 (`f7a7a8d`):** Shared voucher engine (all 9 types), GST + stock/COGS + back-dated COGS sync, bill-wise settlement, offline UPI QR + 3 print templates, demo data loader/clearer, keyboard-first entry & registers.
- **Phase 3 (`0e2203e`):** CSV/Excel bank statement import (`papaparse`, `exceljs`), 5 bank fixtures + sample CSV, auto-detect & saved column mapping, priority rules engine, duplicate detection, balance check, batch posting, undo import.
- **Phase 4 (`3ef0ded`):** Gemini REST client (Zod + retry once + fallback), `pdfjs-dist` password-protected PDF detection, DB-backed `jobs` worker queue, bill arithmetic check & mismatch alert, fuzzy party/item matching, cost guard, side-by-side bill review UI.
- **Phase 5 (`6c296db`):** All V1 reports with Tally-style drill-down, GST summary (`GSTR-1`, `GSTR-3B`, HSN), Tally XML & Excel exports, Dashboard Top Overdue Customers & Recent Uploads wiring.
- **Phase 6 (`5a6e6d9`):** Live `Ctrl+K` search, Settings hub (Business Profile, Period Locks, Audit Log, Opening Balances CSV, pure-TS `.zip` Backup & Restore, Roles groundwork), finalized `README.md`.
- **Phase 7 (`4bf4a8c`):** Dark Mode, Hindi i18n (`hi.ts` + live toggle), Simple/Pro UI mode toggle, 3-step `/onboarding` wizard, bank reconciliation against open invoices.
- **Fix 1: Stock and Profit Accounting (C1, C2, C3, C6):**
  - Moved to perpetual inventory everywhere: goods purchases debit `Stock-in-Hand` (`STOCK`), service/non-goods lines debit their own ledger or Purchases fallback; purchase returns (debit notes) credit `Stock-in-Hand` for goods lines.
  - Sales returns (`credit_note`) re-enter stock at the original sale's cost (when referencing an invoice) or current weighted-average cost — never selling price (`Dr Stock-in-Hand / Cr COGS`).
  - Item opening stock posts `Dr Stock-in-Hand / Cr Opening Balance Equity` dated at current FY start (removed hardcoded `2026-04-01`).
  - `Stock Summary` sums exact active (`is_reversed = 0`) `stock_movements` so Stock Summary matches `Stock-in-Hand` ledger to the exact paisa.
  - `cancelVoucher` now calls `syncStockJournalLinesForItem` so cancelling a back-dated purchase re-syncs later live sales' COGS, return, and stock-adjustment journals.
  - Added `scripts/repair-perpetual-inventory.ts` (pure relative imports, runnable via `node --experimental-strip-types`) with migration & idempotency tests.
  - Added `src/lib/accounting/fix1-perpetual-inventory.test.ts` (reproduced all 6 bugs before fix; 7/7 pass after fix including repair script test).
  - Verified live on `http://localhost:3019` with demo data loaded: TB Dr `₹21,80,993.34` = Cr `₹21,80,993.34`, Stock-in-Hand / Stock Summary / Balance Sheet / Dashboard = `₹3,25,034.00`, Gross Profit = `₹36,839.00` (`₹1,68,669.00 - ₹264.00 - ₹1,31,566.00`), Balance Sheet balanced at `₹19,74,161.70`.
  - Checks: `52/53` on parallel run + `7/7` on re-run after repair test update (`53/53` passing total across 12 test files), `tsc --noEmit` 0 errors, `next build` clean across 61 routes.

## Remaining V2 / V3 Ideas (After Fixes 1–7)
- Bank reconciliation statement, Quotations → Sales Orders → Delivery Challans, Year-end closing, GSTR-1/3B portal exports & e-invoice/e-way bill data export, TDS/TCS, Godowns/batches/alternate units, Roles & multi-company, Customisation.

## Known Bugs
### Fix 2 (Pending) — Bills, settlements & opening balances (C4, C7, S6)
- Credit notes and debit notes do not yet allocate against/reduce open bills (`against_ref` or `on_account`).
- Cancelling an invoice with allocated receipts or notes is not yet blocked (or converted to on-account).
- Party opening balance and opening-balance CSV import do not yet create an opening bill or post against `Opening Balance Equity`.
- A single over-allocated bank row fails the entire import batch instead of skipping and reporting it.

### Fix 3 (Pending) — Import safety (C5, S7, S8)
- Idempotency checks (`bankrow_<id>`) still match cancelled vouchers after "Undo import", preventing re-posting.
- Duplicate bank row detection compares against skipped/pending/undone rows instead of only currently posted rows.
- Unreadable bank statement rows are silently dropped; `01/Nov/26`, `01.11.2026`, Excel date cells, and newest-first ordering need handling.
- Non-AI suggestions for bank charges, interest, cash withdrawal/deposit are missing.

### Fix 4 (Pending) — Data safety (C8, C9, S3, S4, S5, S14, S15)
- Backup Restore does not yet validate SQLite magic/schema tables, make a timestamped safety copy first, or store relative upload paths.
- No owner login/password protecting pages and API routes yet.
- Impossible dates (e.g. `2026-02-31`) are not rejected at API level; default dates/ageing use UTC instead of `Asia/Kolkata`.
- "Clear demo data" fails when user-added entries exist alongside demo rows.
- Bill-reading jobs left in `processing` on restart are not resumed; AI key cannot be entered in Settings.

### Fix 5 (Pending) — Everyday accounting gaps (S1, S2, S9, S10, S11, S12, S13)
- Stock, credit-limit, and below-cost warnings navigate away before showing a confirmation dialog.
- No Edit screen for posted vouchers with full before/after audit log.
- Missing CRUD screens for ledgers, groups, and units; journal lines cannot pick a party.
- Invoice lines do not yet post to individual per-line ledgers and tax types for expense bills in Purchase / bill import.
- GST rates are not yet editable in Settings (default 0, 0.25, 3, 5, 18, 40 with 12 & 28 selectable for old docs).
- No duplicate party name warning; print template should show place of supply and per-line taxable value/tax.

### Fix 6 (Pending) — Speed
- Lists (`Vouchers`, `Sales`, `Purchases`, `Day Book`, registers, aging, parties, items) lack server-side paging/sorting/search (max 50 rows).
- Balance calculations load full journal lines instead of SQL sums with indexes.
- Stock recalculation replays from the beginning instead of from the changed date forward.
- Party, item, and ledger pickers are full drop-downs instead of server-backed type-to-search boxes.

### Fix 7 (Pending) — Interface clean-up
- Floating bottom-right `Upload` button slightly overlaps `Clear demo data` on `/` and bottom-right table cells when not scrolled past.
- Mobile menu needs full access to Reports, Purchases, Upload & Review, and Settings.
- Unsaved-changes confirmation on `Esc`, replace `Ctrl+N` with `Alt+N`, `Enter` opens first search result.
- Remove remaining developer wording, dashboard "Workspace Modules" list, "Coming Soon" notes; plain-word audit entries in IST; add favicon.
- Hindi translation currently covers navigation/core labels only (forms/reports still English).
- Simple/Pro switch needs complete functional differentiation or removal.
