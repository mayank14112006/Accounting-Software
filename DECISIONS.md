# DECISIONS.md

Architectural and domain assumptions made during development. One line per decision, with date.

- 2026-12-19: Single-business default workspace with `business_id` on all core tables so multi-client (CA) support can be added later without schema rewrites.
- 2026-12-19: Money stored as SQLite `INTEGER` in paise (`₹1 = 100 paise`); JS `number` is exact up to ±₹90,071 crore (`Number.MAX_SAFE_INTEGER`).
- 2026-12-19: Quantities stored as `INTEGER` thousandths (`1.000 = 1000`, 3 decimal places).
- 2026-12-19: Item unit rates stored as `INTEGER` ten-thousandths of a rupee (`₹1.0000 = 10000`, 4 decimal places).
- 2026-12-19: GST and Cess percentage rates stored as `INTEGER` basis points (`18% = 1800`, `2.5% = 250`, `0.25% = 25`) to avoid floating-point math.
- 2026-12-19: Dates stored in SQLite as ISO `YYYY-MM-DD` strings for indexing/sorting; formatted as `DD/MM/YYYY` in UI, reports, and exports.
- 2026-12-19: Timestamps stored as ISO-8601 UTC strings (`YYYY-MM-DDTHH:mm:ss.sssZ`).
- 2026-12-19: Primary accent color is deep slate-teal (`#0F5C6E`) with neutral greys and semantic green/red/amber only for status meaning.
- 2026-12-19: Font family is `Inter` loaded via `next/font/google`, using `tabular-nums` for all monetary amounts, quantities, and balances.
- 2026-12-19: All UI copy is sourced from `src/lib/i18n/en.ts` (English first) so Hindi translation in V2 requires no component rewrites.
- 2026-12-19: SQLite runs in WAL mode with `foreign_keys = ON` and `busy_timeout = 5000`; migrations stored in `./drizzle/`.
- 2026-12-19: Rounding rule defaults to half-up (`Math.floor(x + 0.5)` on absolute value with original sign) implemented in a single rounding helper in Phase 1.
- 2026-12-19: GST computed per voucher line, rounded to paise per tax component (CGST, SGST, IGST, Cess), then summed; invoice-level round-off posted to the `Round-off` ledger.
- 2026-12-19: Bill-of-Supply voucher type uses the same voucher engine with zero tax and `supply_type` exempt/nil_rated/composition.
- 2026-12-19: `party` records link 1:1 to a dedicated `account` ledger under `Sundry Debtors` (customers) or `Sundry Creditors` (suppliers); parties marked `both` use one ledger with Dr/Cr balance indicator.
- 2026-12-19: `bank_accounts` link 1:1 to a dedicated `account` ledger under `Bank Accounts`.
- 2026-12-19: Stock ledger tracks deterministic ordering via `(item_id, movement_date, movement_seq, id)` and stores running quantity, value, weighted-average cost, and COGS so back-dated entries can trigger exact recalculation.
- 2026-12-19: Cancelled vouchers retain their voucher number and status `cancelled`; reversing entries are stored as linked journal lines rather than deleting posted records.
- 2026-12-19: `is_demo` integer flag (0/1) on transactional and master tables supports safe one-click Load/Clear demo data.
- 2026-12-19: Gemini API will be called server-side via native `fetch` against the official REST endpoint in Phase 4 (no extra SDK dependency needed unless requested).
- 2026-12-19: For running TypeScript CLI scripts (seed/migrate), use Node v22 native TypeScript support or `drizzle-kit` without adding `tsx` or extra dependencies beyond Section 2.
- 2026-12-19: PDF output will use print-optimized HTML/CSS (`@media print`) by default (and `@react-pdf/renderer` only if needed later); no Puppeteer/Playwright.
- 2026-12-19: `package.json` scripts invoke CLI entrypoints via `node node_modules/...` directly because `cmd.exe` splits on `&` in the Windows folder path `d:\accounting & billing` when running `.bin\*.cmd` shims.
- 2026-12-20: Single rounding helper `roundHalfUpDiv` uses BigInt exact rational division (`2 * remainder >= denominator`) to eliminate all IEEE-754 floating-point drift across money, GST, and stock calculations.
- 2026-12-20: On tax-inclusive lines, `taxableValue = round(netInclusive * 10000 / (10000 + gstBps + cessBps))` and `totalTax = netInclusive - taxableValue`; intra-state CGST = `round(gst / 2)` and SGST = `gst - cgst` so `taxable + taxes === netInclusive` holds to the exact paisa.
- 2026-12-20: Stock adjustments with monetary value automatically post a balanced journal voucher (`Dr/Cr Stock-in-Hand` ↔ `Inventory Adjustment`) inside the same transaction as the movement and recalculation.
- 2026-12-20: Back-dated purchases or returns deterministically recalculate stock movements and automatically synchronize existing COGS/Stock journal lines for affected sales vouchers inside the same transaction.
- 2026-12-20: UPI QR codes on invoice print templates are generated offline in pure TypeScript (`src/lib/print/upi-qr.ts`, ISO 18004 Byte mode ECC-L Versions 1–6) to avoid adding external QR packages.
- 2026-12-20: Demo data creates a dedicated `HDFC Bank - Current A/c` (`is_demo = 1`) and initial capital introduction so cash/bank balances are realistic and the Trial Balance stays balanced at all times; clearing demo data removes only `is_demo = 1` rows.
- 2026-12-20: Bank statement column mappings are keyed by normalized SHA-256 header signature so re-uploads of the same bank format auto-map silently without manual re-entry.
- 2026-12-20: Bank account numbers are masked (`XXXXXXXX5678`) immediately on storage; raw full account numbers are never stored in `bank_accounts` or sent to AI.
- 2026-12-20: Duplicate bank rows are flagged via SHA-256 of `(txnDate | debitPaise | creditPaise | normalizedNarration | balancePaise)` across all previous batches for the same bank account.
- 2026-12-20: Gemini extraction calls use native `fetch` server-side only (no extra SDK), validate strictly with Zod, retry once on invalid structured JSON, and otherwise mark the upload `needs_manual_entry` or `failed_retry` without losing the file.
- 2026-12-20: Password-protected PDFs are unlocked in memory via `pdfjs-dist`; PDF passwords are never written to SQLite, logs, or disk.
- 2026-12-20: Daily AI document limit defaults to `50` docs/day in `settings` (`ai_daily_doc_limit`); estimated cost is tracked in integer micro-USD inside `ai_usage_logs`.
