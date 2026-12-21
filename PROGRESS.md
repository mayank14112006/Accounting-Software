# PROGRESS.md

Project build status across phases.

## Current Phase
- **Stage 0: Repairs (P1–P12, N6)** — Complete (21/21 test files / 101/101 tests passing across runs including 500-op mixed invariant check, `tsc --noEmit` 0 errors, `next build` clean across 77 routes, live desktop + `390×844` browser checks on `localhost:3020`). Next: **Stage 1: Customisation core**.
- **R1 (`caf077f`):** Close retest gaps (N1 to N13) — Complete.
- **Fix 7 (`8f91f5d`):** Interface clean-up — Complete.
- **Fix 6 (`d087dfb`):** Speed (10,000 vouchers / 500 parties / 300 items) — Complete.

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
- **Fix 2: Bills, settlements and opening balances (C4, C7, S6):**
  - Credit Notes (`credit_note`) and Debit Notes (`debit_note`) now allocate `against_ref` against a referenced open/partial bill (partial or full; excess or unlinked recorded `on_account`) so Invariant 3 holds for every party.
  - Added "Against Sales Invoice (optional)" / "Against Purchase Bill (optional)" picker in `/vouchers/new` for Credit Notes and Debit Notes.
  - `cancelVoucherWithSettlements` blocks cancelling invoices with live allocated receipts/notes (HTTP 409 naming those vouchers) unless `detachAllocations: true` explicitly moves them to `on_account` in the same step (with audit log and UI checkbox).
  - Party opening balances (in `createParty`, `updateParty`, and opening-balance CSV import) now post a balanced `opening` journal voucher against `Opening Balance Equity`, keep `accounts.opening_balance_paise = 0` (`listParties` reads `accounts.opening_balance_paise`), and create an opening `bill_references` row (`is_opening = 1`) so Trial Balance balances and opening balances appear in receivables, payables, and ageing.
  - `postConfirmedBankRows` now wraps each confirmed row in its own SQLite savepoint (`db.transaction`) so one over-allocated/invalid row is skipped and reported (in API response and review banner) while valid rows post cleanly.
  - Added `src/lib/services/fix2-bills-settlements.test.ts` (all 6 tests reproduced exact failures before fix; 6/6 pass after fix including Invariant 3 on demo company).
  - Verified live on `http://localhost:3019`: Credit Note dropdown shows `INV/0022 · 19/11/2026 · Pending ₹13,070.00` etc.; Debit Note dropdown renders; cancelling `INV/0001` blocked with HTTP 409 naming `RCP/0002` + showing detach checkbox; `/parties`, `/reports/outstanding-receivable` (`₹1,14,378.00` pending on pre-Fix-2 demo DB where `CN/0001` of `₹296.00` was loaded before Fix 2), `/settings`, and `/reports/trial-balance` (Balanced: `₹21,80,993.34`) loaded cleanly.
  - Checks: `59/59` Vitest tests passed across 13 test files, `tsc --noEmit` 0 errors, `next build` clean across 61 routes.
- **Fix 3: Import safety (C5, S7, S8):**
  - Idempotency lookups in `postJournalVoucher`, `createItemVoucher`, and `createReceiptOrPayment` ignore `cancelled` vouchers; `cancelVoucher` clears `idempotency_key = null` (archiving the previous key in `audit_logs`) so re-posting after undo/cancel creates live vouchers cleanly without violating `uq_voucher_idempotency`.
  - Duplicate bank row detection joins `vouchers` and compares ONLY against rows with `review_status = 'posted'` and live `vouchers.status = 'posted'` (never pending, skipped, confirmed, or undone rows).
  - Statement parser (`src/lib/bank/parser.ts`) accepts `01/Nov/26`, `01.11.2026`, Excel Date cells, Excel serial date numbers, and richText; validates real calendar dates; reverses newest-first statements BEFORE inferring opening/closing balances and checking the running balance; never drops unreadable rows silently (persisted in `<storagePath>.unreadable.json` and shown in the review screen's "Could not read" panel).
  - Non-AI bank matcher (`src/lib/bank/matcher.ts`) suggests `Bank Charges`, `Interest Received` / `Interest Paid`, and `Cash` (contra withdrawal/deposit) after user rules and fuzzy party matches.
  - Added `src/lib/bank/fix3-import-safety.test.ts` (6/6 failed before fixes; 6/6 pass after). Updated `bank-import.test.ts` line 205 to match Fix 3 duplicate rule.
  - Verified live on `http://localhost:3019/uploads` with `fix3-test.csv`: showed amber `Could not read 1 row(s)` panel for `BADDATE | UNREADABLE SAMPLE ROW`, non-AI suggestions (`Rule 84%` Bank Charges, `Rule 85%` Cash deposit/withdrawal), balanced summary (`Opening ₹1,000.00 + Credits ₹500.00 - Debits ₹300.00 = ₹1,200.00`), Post all 3 → Undo import → re-confirm 1 → live `Posted` voucher (`PMT/0014`) → final Undo import cleanly cancelled it.
  - Checks: `65/65` Vitest tests passed across 14 test files, `tsc --noEmit` 0 errors, `next build` clean across 61 routes.
- **Fix 4: Data safety (C8, C9, S3, S4, S5, S14, S15):**
  - Backup Restore (`src/lib/backup/restore.ts`, `src/app/api/backup/route.ts`): verifies SQLite 3 magic header, runs `PRAGMA integrity_check`, confirms required tables exist, creates a timestamped `.pre-restore-*.bak` safety copy before replacing live DB. Upload paths stored relative to `uploads/` (`resolveAttachmentPath` handles both relative and legacy absolute paths).
  - Owner login (`src/lib/auth.ts`, `src/middleware.ts`, `src/app/login/page.tsx`, `src/app/api/auth/*`): `scryptSync` + `timingSafeEqual` + HMAC-SHA256 `HttpOnly` cookie (`acc_session`) stored in `settings` (`owner_auth`). Gates every page and API route (unauthenticated APIs return HTTP 401; unauthenticated pages redirect to `/login`; `RootLayout` verifies the HMAC signature server-side).
  - Dates (`src/lib/accounting/dates.ts`): rejects impossible calendar dates (e.g. `2026-02-31`) at API & engine boundaries; uses `Asia/Kolkata` (IST) for default "today" and ageing calculations.
  - Clear Demo Data (`src/lib/services/demo-data.ts`, `src/app/api/demo/route.ts`, `src/components/dashboard/demo-controls.tsx`): detects user-added records referencing demo parties/items/bank accounts and returns a plain-English HTTP 409 explaining what blocks clearing (or clears everything cleanly when `includeUserEntries=true` is confirmed).
  - Background jobs (`src/lib/jobs/worker.ts`, `src/db/index.ts`): resets jobs stuck in `processing` back to `pending` automatically on server restart.
  - AI Key in Settings (`src/app/api/settings/ai/route.ts`, `src/lib/ai/gemini.ts`, `src/components/settings/settings-client.tsx`): enter Gemini API key, model, and daily limit in Settings (masked `••••xxxx`, preferred over env).
  - Added `src/app/not-found.tsx` to resolve Next.js 15 build invariant with `await cookies()` in `RootLayout`.
  - Added `src/lib/services/fix4-data-safety.test.ts` (6/6 passing).
  - Checks: `71/71` Vitest tests passed across 15 test files, `tsc --noEmit` 0 errors, `next build` clean across 67 routes (+ `Middleware 34.1 kB`).
  - Live browser verification:
    - On `http://localhost:3019` (existing `./data/app.db`, untouched): unauthenticated `/` and `/settings` redirected to `/login`, `/api/vouchers` returned `HTTP 401`, wrong password returned `HTTP 401 {"error":"Incorrect password."}`. (Note: `./data/app.db` already contained an `owner_auth` entry whose password did not match either test password, so it was left untouched.)
    - On isolated migrated temp DB (`http://localhost:3020`): first-run `"Set Owner Password"` set `OwnerTest#123` (`POST /api/auth/setup` 200), Dashboard loaded with sidebar, `/settings` → `"AI & Security"` saved `AIzaTest1234` and showed `"Status: Configured (••••1234)"` (never exposing `AIzaTest`), Sign Out showed `"Sign In"`, wrong password showed `"Incorrect password."`, valid sign-in loaded Dashboard cleanly.
- **Fix 5: Everyday accounting gaps (S1, S2, S9, S10, S11, S12, S13):**
  - Pre-post warning confirmation dialog (`previewItemVoucherWarnings` dry-run via `POST /api/vouchers` with `previewWarnings: true`): displays stock, credit-limit, and below-cost warnings in a `"Review warnings before posting"` dialog (`Review & Fix` / `Post Anyway`) instead of navigating away before warnings can be seen.
  - Edit posted vouchers (`editPostedVoucher`, `PUT /api/vouchers/[id]`, `/vouchers/[id]/edit`, `Edit` button on voucher detail): preserves voucher number, validates period locks for old and new dates, blocks cancelled or allocated bills, replaces lines/journal/stock/bill refs atomically, recalculates & re-syncs stock for old and new items, and records full before/after snapshots in `audit_logs` (`action: "alter"`).
  - Masters CRUD (`src/lib/services/masters.ts`, `/settings/masters`, `/api/accounts`, `/api/accounts/[id]`, `/api/groups`, `/api/groups/[id]`, `/api/units`, `/api/units/[id]`): create/edit screens for Ledgers, Account Groups, and Units with audit logging.
  - Journal lines can now pick an optional party (`Party (optional)` column, restricted to `journal` voucher type) and allow selecting party ledgers.
  - Per-line Ledger and Taxability posting for `sales`, `bill_of_supply`, and `purchase` vouchers (plus `confirmAndPostExtractedBill` in bill import) so expense bills (rent, freight, etc.) can be booked line-by-line with custom ledgers and tax types.
  - Editable GST rates in Settings (`GST Rates` tab, `/api/settings/gst-rates`, `settings.key = "gst_rates"`): defaults to `0, 0.25, 3, 5, 18, 40` active with `12` and `28` kept selectable as `(legacy)` for old documents.
  - Non-blocking duplicate party name warning on `/parties`, singular/plural grammar fix in cancel-guard error message (`"is"` vs `"are"`), and `Place of Supply` + per-line `Taxable` and `Tax Amt` columns on A4 Classic and A4 Modern tax invoice print templates.
  - Added `src/lib/services/fix5-everyday-accounting.test.ts` (5/5 passing tests covering S1, S2, S9, S10, S11).
  - Live browser verification on isolated migrated temp DB (`http://localhost:3020`): verified GST Rates settings, Masters CRUD (created `CTN`/`Carton`), duplicate party name warning, pre-post warning confirmation dialog, Purchase per-line ledger/taxability, editing `INV/0024`, and printing `INV/0024` (Place of Supply + Taxable + Tax Amt). Caught and fixed a duplicate `Party (optional)` `<td>` cell in the Journal table (`voucher-entry-client.tsx`); rebuilt and re-verified `/vouchers/new?type=journal` (5 `<th>` headers = 5 `<td>` cells) and `/vouchers/new?type=contra` (4 `<th>` headers = 4 `<td>` cells).
  - Checks: `76/76` Vitest tests passed across 16 test files, `tsc --noEmit` 0 errors, `next build` clean across 74 routes (+ `Middleware 34.1 kB`).
- **Fix 6: Speed (10,000 vouchers / 500 parties / 300 items):**
  - Added standalone benchmark seed script `scripts/seed-10k.ts` (seeds 500 parties, 300 items, 10,000 valid double-entry vouchers in ~1.3s into a temp DB) and timing tests (`src/lib/services/fix6-bench.test.ts`, `src/lib/services/fix6-speed.test.ts`).
  - Added idempotent covering SQLite indexes (`ensurePerformanceIndexes` in `src/db/index.ts`, called on server boot and in `seed10k`).
  - Replaced full-table JS scans with SQL aggregates (`SUM` / `GROUP BY` / `COUNT`) in `getTrialBalance`, `getAccountLedger`, `listParties`, `listItems`, `getProfitAndLoss`, `getCashBankBookPaged`, `getOutstandingAgingPaged`, `getGstSummary`, `getMonthSalesAndPurchases`, and `getDashboardSummary`.
  - Optimized `recalculateAndPersistItemStock` to accept `fromDate` (seeded from the single preceding snapshot), skip unchanged row updates, and return `changedVoucherIds` so `syncStockJournalLinesForItem` updates only affected vouchers (wired into `createItemVoucher`, `editPostedVoucher`, `cancelVoucher`, and `adjustStock`).
  - Added server-side paging (50 rows max per screen), sorting, and search (`PaginationBar`) across `/vouchers`, `/sales`, `/purchases`, `/parties`, `/items`, `/parties/[id]`, `/reports/ledger/[accountId]`, `/reports/day-book`, `/reports/cash-bank`, `/reports/sales-register`, `/reports/purchase-register`, `/reports/outstanding-receivable`, `/reports/outstanding-payable`, and `/reports/stock-summary`.
  - Added reusable server-backed `SearchCombobox` (`role="combobox"`, 100ms debounce, Arrow/Enter/Esc keyboard support) and replaced party, item, and ledger `<select>` dropdowns in `VoucherEntryClient` (SSR sends only initial 25 rows plus referenced entities in edit mode).
  - Before → After (standalone 10,000-voucher benchmark): `getTrialBalance` `87.9 ms → 11.2 ms`, `getDashboardSummary` `96.0 ms → 16.7 ms`, `listParties` `64.2 ms → 10.6 ms`, `listItems` `18.7 ms → 7.3 ms`, `listVouchers` `178.7 ms (10,000 rows) → 6.6 ms (50 rows)`, `search 'INV/04'` `148.8 ms → 27.0 ms`, `getGstSummary` `52.1 ms → 16.4 ms`, `createItemVoucher (10k)` `34.9 ms → 22.4 ms`.
  - Live browser verification caught an RSC error (`PaginationBar` received a function `buildHref` prop from Server Components); replaced with serializable `basePath` + `query` props, rebuilt, and re-verified all 4 SSR pages HTTP 200 with zero errors.
  - Live browser results on 10,000-voucher DB (`localhost:3020`): `/vouchers` `346 ms` (50/10,000), `/parties` `289 ms` (50/500), `/items` `261 ms` (50/300), `/reports/trial-balance` Balanced (`₹1,57,56,632.00`), `/parties/pty_b10k_2` (27/27), `/reports/day-book` (50/10,000, Page 2 verified), `/reports/outstanding-receivable` (50/4,700), `/reports/ledger/acc_biz_default_STOCK` (50/7,180, Closing `₹82,16,000.00 Dr`), `/vouchers/new?type=sales` `SearchCombobox` picked `Customer Trader 250` & `Product Item 299` (`₹570.00`).
  - Checks: `79/79` Vitest tests passed across 18 test files (`fix1` fixed `-0 === +0` normalization in `ledgerNetCr`), `tsc --noEmit` 0 errors, `next build` clean across 74 routes.
- **Fix 7: Interface clean-up:**
  - Removed the non-functional `Simple / Pro` toggle and hid the incomplete `हिं / EN` language switch in `src/components/layout/app-shell.tsx` (kept `hi.ts` key parity passing in `phase7.test.ts`).
  - Replaced the floating bottom-right `Upload` button with a top-bar `Upload` button so it never overlaps totals, action buttons, or table rows.
  - Added a mobile `"More"` drawer in the `390px` bottom bar exposing **Upload & Review, Purchases, Vouchers, Reports, and Settings**.
  - Updated global search (`Ctrl+K`) so pressing `Enter` navigates directly to the first matching result (with subtle highlight on the first item).
  - Replaced `Ctrl+N` with `Alt+N` in voucher entry and shortcut sheet/labels; added unsaved-changes confirmation on `Escape` and `Cancel` in `src/components/vouchers/voucher-entry-client.tsx`.
  - Removed all developer wording (`"Local-first"`, `"SQLite"`, `"app.db"`, `"Phase 3/4/6"`, `"Workspace Modules"`, `"Roles & Coming Soon"` tab) across `en.ts`, `hi.ts`, `src/app/page.tsx`, `src/components/settings/settings-client.tsx`, `src/components/onboarding/onboarding-client.tsx`, and `src/app/api/uploads/route.ts`. Added visible `<label>` elements on Backup & Opening Balances file inputs.
  - Added `src/lib/accounting/audit-format.ts` formatting Audit Log entries in plain English (`Created`, `Edited`, `Cancelled`, `Voucher`, `Party`, etc.) and Indian Standard Time (`Asia/Kolkata`, `DD/MM/YYYY hh:mm AM/PM`), removing raw internal IDs from the Audit Log table.
  - Added `src/app/icon.svg` favicon (served cleanly at `/icon.svg`, HTTP 200).
  - Added `src/lib/accounting/fix7-ui-cleanup.test.ts` (3/3 passing tests).
  - Live browser verification on isolated migrated temp DB (`http://localhost:3020`): verified `/icon.svg` HTTP 200, no `Local-first` / `Simple/Pro` / `हिं/EN` / floating Upload / `Workspace Modules` / `SQLite` / `Phase` / `Coming Soon`, `Ctrl+K` `"Kaveri"` + `Enter` opened `Kaveri Retail Store`, Audit Log rendered IST timestamps and plain words with 0 raw IDs, Backup file input labeled cleanly, `/vouchers/new?type=sales` showed `Alt+N` and fired `"Discard unsaved changes to this voucher?"` on `Escape`, mobile `390×844` `"More"` drawer exposed all 5 remaining sections.
  - Checks: `82/82` Vitest tests passed across 19 test files (`phase7.test.ts` re-run green after removing `localFirstBadge` from `hi.ts`), `tsc --noEmit` 0 errors, `next build` clean across 75 routes (including prerendered `/icon.svg`).
- **R1: Close gaps from retest (N1 to N13):**
  - Updated `AGENTS.md` with Part A (`Customisation rules` and `Interface rules (additions)`).
  - **N1 (Login bypass):** Added `requireApiAuth(req)` in `src/lib/api-utils.ts` and applied it to all 46 protected `/api/*` route files (leaving only `/api/auth/*` and `/api/health` public). Live probe with `Cookie: acc_session=anything` returned `HTTP 401` on every tested protected route (`/api/health` returned `200`).
  - **N2 (Password safety):** Added 5-attempt / 15-minute sign-in lockout with progressive delay (`src/lib/auth.ts`, `/api/auth/login`) and Change Password (`/api/auth/change-password` + `Settings > AI & Security`), rotating `sessionSecret` to sign out all open sessions immediately.
  - **N3 (Duplicate names):** Refused duplicate ledger names case-insensitively in `createLedgerAccount` / `updateLedgerAccount`; checked party names across the entire database in `createParty` (`HTTP 409`) requiring explicit `"Create anyway"` (`allowDuplicateName: true`) in the in-app dialog.
  - **N4 (Line ledger picker):** Restricted `sales_line` to income ledgers and `purchase_line` to expense/purchase/fixed-asset ledgers (excluding cash/bank/party/tax/stock), ranked exact → starts-with → word-starts-with → contains so `"rent"` lists `"Rent"` first.
  - **N5 (Ageing default date):** Receivables and payables ageing default `toDate` to today (`Asia/Kolkata`) instead of FY end.
  - **N7 (Loading state):** Receipt/payment and note forms show `"Loading bills..."` while `/api/parties/[id]/open-bills` is in flight (never `"No open bills..."` while loading).
  - **N8 (On-account credits):** `listOpenBillsForParty` and `getOutstandingAgingPaged` include unallocated advances and on-account credits as negative rows so totals equal the ledger balance (`₹1,14,082.00` exact match on demo data).
  - **N9 & N10 (Grouped statements & supplier advances):** Added collapsible `GroupedTrialBalanceTable` and `GroupedBalanceSheetSide` grouping `Sundry Debtors` and `Sundry Creditors`; suppliers with debit balances appear under Assets as `Advances to Suppliers`.
  - **N11, N12, N13 (Dialogs & plain messages):** Replaced all 5 `window.confirm` calls across 4 files with reusable `ConfirmDialog`; non-zip restore files throw `ValidationError` (HTTP 400 plain message); renamed `Grand Total (code)`, `Taxable Value (recomputed)`, and `AI GSTIN` in bill review.
  - Added `src/lib/services/r1-retest-fixes.test.ts` (7/7 failed before fixes; 7/7 pass after). Updated `vouchers.test.ts` line 278 to assert the N8 `₹200` on-account credit row.
  - Live browser verification on isolated temp DB (`localhost:3020`): Dashboard `Clear demo data` opened in-app `ConfirmDialog`; Trial Balance (`₹21,80,993.34` balanced) & Balance Sheet (`₹19,74,161.70` balanced) grouped & expanded `Sundry Debtors (12)`; Receivables Ageing defaulted to `2026-12-21` with exact `₹1,14,082.00`; duplicate `"Apex Enterprises"` returned `409 Conflict` and opened `"Create anyway"` dialog; `Settings > AI & Security` showed Change Password form.
  - Checks: `89/89` Vitest tests passed across 20 test files, `tsc --noEmit` 0 errors, `next build` clean across 76 routes.
- **Stage 0: Repairs (P1–P12, N6):**
  - Updated `AGENTS.md` with Round 4 Part A (gate rules, settings-driven design, wording/errors).
  - **P1:** Bank-imported party receipts/payments now go through `createReceiptOrPayment`; any unallocated remainder on party receipts/payments (manual or bank import, create or edit) creates an `on_account` allocation so Invariant 3 holds per every party. Added `scripts/repair-party-allocations.ts` (checked `./data/app.db`: `0` unallocated party receipts/payments found; ran cleanly on temp DB).
  - **P2:** Refused wrong-direction settlements (`receipt` against payable or `payment` against receivable) in `createReceiptOrPayment` and `editPostedVoucher`; filtered `/api/parties/[id]/open-bills` by `direction` & `excludeCredits` in receipt/payment/note forms.
  - **P3:** Removed hard-coded `2027-03-31` / `2026-04-01` fallbacks from `/api/reports/[key]/export`, `/reports/[key]`, and `/reports` (using `getCurrentFyDatesIST()` and `getTodayIST()` for ageing).
  - **P4:** FY-scoped voucher numbering (`resetPolicy = "fy"`) queries the max sequence in `(businessId, voucherType, financialYearId)` so FY 2027-28 restarts at `INV/0001`.
  - **P5:** Added `booksBeginFrom` setting in Settings > Business Profile; blocks earlier dates and requires explicit confirmation (`DATE_CONFIRM_REQUIRED` HTTP 409) for dates outside the current FY or >60 days ahead of today (UI `ConfirmDialog`).
  - **P6:** Stock adjustments enforce `negativeStockPolicy` (`block`, `warn` with `ConfirmDialog` + `confirmNegativeStock`, `allow`).
  - **P7:** Changing an item's base unit after stock movements exist is blocked unless a positive `unitConversionFactor` is provided to scale history and voucher lines atomically (UI input shown on edit when changing unit).
  - **P8:** Print preferences (template, show/hide toggles, header/footer/watermark) persist per voucher type via `/api/settings/print-prefs`.
  - **P9:** Replaced ledger `<select>` in Bank Review (`bank-review-client.tsx`) with `SearchCombobox`; filtered bill dropdown to same-direction open bills only and showed credits separately as `"Available credit: ..."`.
  - **P10:** Sign-in lockout tracks attempts per source IP (`locksBySource`) so existing sessions and other sources are unaffected; added `npm run reset-password` (`scripts/reset-password.ts`, documented in `README.md`).
  - **P11:** Added `src/lib/accounting/limits.ts` with plain-rupee max limits (`₹99,99,99,999` / qty `1,00,00,000`) and replaced `"JS safe integer"` wording in `money.ts`.
  - **P12:** Zero-value bills skip `bill_references` / `new_ref` creation and are filtered out of open bills and ageing.
  - **N6:** Rebuilt `src/components/uploads/bill-review-client.tsx` (headed line table, add/delete line, `SearchCombobox` pickers for party/item/ledger, inline Create Supplier & Create Item modals, zoom/rotate/pan image viewer with highlight boxes, confidence outlines, Next/Previous queue, removed `"code-recomputed total"`, and refused repeated supplier bill numbers per party).
  - Added `src/lib/services/stage0-repairs.test.ts` (11/11 failed before fixes; 12/12 pass after including P3 source check and 500-operation mixed invariant check across all 5 invariants per party).
  - Test & build checks: 15/21 files passed in parallel run (including `stage0-repairs.test.ts` 12/12); after adding `confirmNegativeStock: true` to the random adj in `fix1-perpetual-inventory.test.ts`, the remaining 6 files passed sequentially (`29/29`), `tsc --noEmit` exit `0`, `next build` exit `0` across **77 routes**.
  - Live browser verification on production build (`localhost:3020`, isolated temp DB):
    - Login (`/login`), Load demo data (`Goyal Trading Company`, Money to collect `₹1,14,082.00 Dr`), Settings `Books Begin From` saved `2026-04-01`.
    - P5: `2099-01-01` sales invoice blocked with HTTP 409 `"Confirm unusual date"` dialog; cancelled without saving.
    - P8: Print preferences (`A4 Modern`, HSN unchecked) persisted across reload (`PUT /api/settings/print-prefs` HTTP 200) and restored cleanly.
    - P3: Receivables ageing defaulted to `2026-04-01` – `2026-12-21` (not `2027-03-31`).
    - P2: Payment form for `Kaveri Retail Store` requested `direction=payable&excludeCredits=true` and hid sales invoices.
    - N6: Image viewer Zoom (`100%→125%`), Rotate (`90°`), Reset, queue Next/Previous (`bill2.svg` 1/2 ↔ `bill1.svg` 2/2), inline Create Supplier (`Bharat Hardware Supply`), manual 6-line bill (`₹1,500.00` taxable + `₹270.00` GST = `₹1,770.00` posted as `PUR/0016`), duplicate `BHS/2026/001` refused with HTTP 400 plain message; `"code-recomputed total"` absent.
    - Mobile `390×844`: `/uploads/bills/ubt_s0_2` and `/` rendered cleanly with no overlapping controls; `"More"` menu drawer opened and closed cleanly.
  - **Not tested in browser (covered by Vitest only):** P10 multi-IP header lockout, individual browser clicks for P1 bank receipt import, P4 FY 2027-28 numbering rollover, P6 negative-stock adjustment warning dialog, P7 base unit conversion UI, P11 oversized-amount error UI, P12 zero-value bill UI, and Excel file download cell comparison for P3.

## Remaining V2 / V3 Ideas (After Fixes 1–7)
- Bank reconciliation statement, Quotations → Sales Orders → Delivery Challans, Year-end closing, GSTR-1/3B portal exports & e-invoice/e-way bill data export, TDS/TCS, Godowns/batches/alternate units, Roles & multi-company, Customisation.

## Known Bugs
### Minor polish from Fix 2 verification
- Demo DB loaded during Fix 1 has pre-Fix-2 `CN/0001` (`₹296.00`) without an `on_account` allocation; reloading demo data clears that drift.

### Pending in Round 4
- **Stage 1:** Customisation core (configurable entry columns, custom fields + calculated qty, bill-level charges, voucher behaviour & series, F11 feature switches).
- **Stage 2:** Print designer (named templates, live preview, branding, blocks, paper sizes, copy labels, party default).
- **Stage 3+:** Bill/statement learning & GSTR-2B matching, sales/purchase cycle, stock depth, compliance, getting paid, team/companies, insight/automation, trade packs.

### Minor notes
- N6 bill queue orders uploads newest-first (`bill2.svg` = `1 / 2`, `bill1.svg` = `2 / 2`).
- `bill-review-client.tsx` currently uses a fixed 10-column line table; reading column settings from customisation arrives in Stage 1.
