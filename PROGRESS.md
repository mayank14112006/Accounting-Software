# PROGRESS.md

Project build status across phases.

## Current Phase
- **Phase 1: Accounting Engine, Money/GST/Stock Helpers, Parties & Items CRUD** — Complete (awaiting approval to begin Phase 2)

## Completed
- Connected workspace directly to `https://github.com/mayank14112006/Accounting-Software.git` on branch `main` (git identity `mayank14112006 <mayankgoel1411@gmail.com>`).
- **Phase 0 (`2ae7b97`):** Project setup, Drizzle SQLite schema (29 tables, WAL mode, FK enforcement), migration `0000_awesome_hairball.sql`, idempotent Tally-style Chart of Accounts seed (21 groups, 44 ledgers, 12 units, 9 voucher series), design system, `en.ts`, and responsive `AppShell`.
- **Phase 1:**
  - Exact integer math helpers (`src/lib/accounting/money.ts`): BigInt `roundHalfUpDiv`, `roundToNearestRupee`, `qtyTimesRateToPaise`, decimal parsers without floats, Indian grouping (`₹1,23,456.00 Dr/Cr`), `formatQty`, `formatRate`, `formatBps`, `formatDateDDMMYYYY`, and Indian `amountInWordsINR` (Thousand/Lakh/Crore).
  - GST helpers (`src/lib/accounting/gst.ts`): GSTIN format + official mod-36 checksum, PAN validation, inter/intra-state supply check, per-line exclusive & inclusive GST (CGST+SGST, IGST, Cess, exempt/nil-rated/non-GST/Bill-of-Supply), and invoice-level round-off.
  - Weighted-average stock timeline engine (`src/lib/accounting/stock.ts`): deterministic ordering, COGS calculation, back-dated insertion recalculation, and negative-stock warning/hold-cost logic.
  - Accounting engine (`src/lib/accounting/engine.ts`): `writeAuditLog`, period locks (`assertPeriodOpen`, `lockPeriod`, `unlockPeriod`), `ensureDefaultWorkspace`, FY resolver, `validateBalancedJournal`, voucher series numbering, atomic `postJournalVoucher` (idempotent, double-entry enforced), `cancelVoucher` (keeps number, reversing journal lines + stock reversal + audit), `getAccountLedger`, `getTrialBalance`, and `recalculateAndPersistItemStock`.
  - Services & REST API routes: `/api/health`, `/api/units`, `/api/parties` (CRUD + ledger), `/api/items` (CRUD + stock ledger + manual stock adjustment with balanced journal entry).
  - UI: Live Dashboard summary tiles (`/`), Parties list (TanStack Table, live GSTIN checksum feedback, Add/Edit modal) + Party Ledger (`/parties/[id]` with date filter, Dr/Cr running balance, WhatsApp `wa.me` reminder), Items list (TanStack Table, low-stock filter/badge, Add/Edit modal) + Stock Ledger & Adjustment screen (`/items/[id]`).
  - Tests: `22/22` passed across 5 test files (including randomized 40-voucher + 5-reversal Trial Balance invariant test, back-dated stock recalculation, GSTIN checksum, tax-inclusive exact identity, period locks, Parties/Items CRUD & adjustment).
  - `tsc --noEmit`: 0 errors; `next build`: clean build across all 14 routes.

## Next Up
- **Phase 2:** Sales Invoice completely (entry screen, GST, stock, COGS, numbering, register, print templates, tests). Then copy the same pattern to Purchase, Credit/Debit Notes, Receipt, Payment, Journal, Contra, and Bill of Supply with bill-wise settlement.

## Not Built Yet (Scheduled in Later Phases)
- Voucher entry UI, Sales/Purchase/Notes/Receipt/Payment/Journal/Contra/Bill of Supply & bill-wise settlement (Phase 2)
- Invoice print templates (A4 classic, A4 modern, thermal 80mm) & UPI QR (Phase 2)
- Demo data loader ("Load demo data" / "Clear demo data") (Phase 2)
- Bank statement import & rules engine (Phase 3)
- Gemini extraction, background worker queue & cost guard (Phase 4)
- Full reports, drill-down, GST summary & Tally XML export (Phase 5)
- Global search (`Ctrl+K`), undo, backup/restore, settings, wizard (Phase 6)

## Known Bugs
- None. (Note: `node --experimental-strip-types` prints an expected Node 22 experimental warning when running CLI `db:migrate` / `db:seed`; harmless and both exit 0.)
