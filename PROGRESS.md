# PROGRESS.md

Project build status across phases.

## Current Phase
- **Phase 2: Full Voucher Engine, Bill-wise Settlement, Print Templates & Demo Data** — Complete (awaiting Phase 3 wireframe approval + "continue")

## Completed
- Connected workspace directly to `https://github.com/mayank14112006/Accounting-Software.git` on branch `main` (git identity `mayank14112006 <mayankgoel1411@gmail.com>`).
- **Phase 0 (`2ae7b97`):** Project setup, Drizzle SQLite schema (29 tables, WAL mode, FK enforcement), migration `0000_awesome_hairball.sql`, idempotent Tally-style Chart of Accounts seed (21 groups, 44 ledgers, 12 units, 9 voucher series), design system, `en.ts`, and responsive `AppShell`.
- **Phase 1 (`a136d6f`):** Exact integer math/rounding/GST/stock helpers, accounting engine (double-entry, audit log, period lock, ledgers, Trial Balance), Parties & Items CRUD + ledgers + stock adjustments, live dashboard shell, 22/22 unit tests.
- **Phase 2:**
  - Shared voucher engine (`src/lib/services/vouchers.ts`) covering all 9 types: `sales`, `bill_of_supply`, `purchase`, `credit_note`, `debit_note`, `receipt`, `payment`, `journal`, `contra`.
  - Live GST (CGST+SGST/IGST/Cess/RCM/inclusive/round-off), automatic stock movements & COGS posting, back-dated COGS journal line synchronization, duplicate voucher number blocking, idempotency keys, non-blocking warnings (negative stock, credit limit, rate below cost, overdue party).
  - Tally-style bill-wise settlement (`against_ref`, `new_ref`, `advance`, `on_account`), partial/full payments, due dates, overdue flags, aging buckets (`0–30`, `31–60`, `61–90`, `90+`), and atomic cancellation restoring settled bill references.
  - Offline pure-TypeScript UPI QR SVG generator (`src/lib/print/upi-qr.ts`, zero extra dependencies) and 3 fixed invoice print templates (`A4 GST Classic`, `A4 Modern`, `Thermal 80mm`) with column/bank/QR/header/footer/watermark toggles (`/vouchers/[id]/print`).
  - Demo data loader/clearer (`src/lib/services/demo-data.ts`, `/api/demo`, dashboard buttons): 15 customers, 10 suppliers, 50 items, demo HDFC bank account, 3 months of purchases, sales, receipts, payments, rent, contra, and credit note (`is_demo = 1` isolated). Sample bank CSV written to `fixtures/sample-bank-statement.csv`.
  - UI & keyboard-first navigation: Sales/Purchase/All Vouchers registers, shared `/vouchers/new` entry (`Tab`/`Enter`, `Ctrl+S`, `Ctrl+N`, `Ctrl+D`, `Esc`, global `Alt+S`/`Alt+P`/`Alt+R`), `+ New` top-bar menu, voucher detail view with journal impact, WhatsApp `wa.me` share, and `Cancel voucher` modal.
  - Checks: `26/26` Vitest tests passed, `tsc --noEmit` 0 errors, `next build` clean across 26 routes.

## Next Up
- **Phase 3:** Bank statement import (CSV/Excel, no AI) — column auto-detect & saved mapping, priority rules engine, duplicate detection, review screen, batch posting, opening+credits-debits=closing balance check. (*Requires screen list + wireframe approval before coding.*)

## Not Built Yet (Scheduled in Later Phases)
- Bank statement import & rules engine (Phase 3)
- Gemini bill photos & PDF/scanned statements extraction, background queue, cost guard (Phase 4)
- Full V1 reports with drill-down, Excel/PDF exports, GST summary, Tally XML export (Phase 5)
- Global search (`Ctrl+K`), undo, backup/restore, settings, wizard, roles enforcement (Phase 6)

## Known Bugs
- None.
