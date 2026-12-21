# AGENTS.md

Standing rules for this repository. Read before every change.

## Project
Accounting, GST billing and stock for small Indian traders. Next.js 15, React 19, SQLite via
Drizzle, Vitest. Keep this stack. Read `ACCOUNTING_RULES.md` and `DECISIONS.md` before any
change and update them when a rule changes.

## How to work
- Fix, do not rewrite. Change the smallest amount of code that makes the checks pass.
- For every bug: first add a Vitest test that reproduces it with the exact numbers given and
  fails; then fix; then show the test passing. No fix is accepted without its test.
- After each prompt run `npm test`, `npm run typecheck` and `npm run build`, start the app,
  click through every screen you touched, and report what you ran and what you saw. Never
  write "done" or "no known bugs" for something you did not run.
- Record every remaining problem honestly under "Known Bugs" in `PROGRESS.md`.
- No dead controls: a button, switch or shortcut either works or is removed.
- No developer wording on screen: no "Phase 4", "SQLite", ".env.local", table or field names,
  or amounts in paise. Errors are plain sentences in rupees.

## Accounting invariants
Every invariant below must hold after every voucher, cancel, edit, import and undo:
1. Trial Balance debit total equals credit total.
2. The Stock-in-Hand ledger balance equals the Stock Summary total value.
3. For every party, the ledger balance equals the sum of that party's open bills minus
   unallocated advances and on-account amounts.
4. Gross profit equals sales minus sales returns minus cost of goods sold.
5. Nothing from a bank statement or bill is posted without the user confirming it, and no
   confirmed row is ever marked posted unless a live (not cancelled) voucher exists for it.

## Interface
Professional finance software: dense, calm tables, one accent colour, right-aligned tabular
numbers, Indian number format, DD/MM/YYYY dates, keyboard first. Every list is paged on the
server. Every picker of parties, items or ledgers is a type-to-search box.

## Speed budget (measured with 10,000 vouchers, 500 parties, 300 items)
Any screen usable in under 1 second. A keystroke in any search box responds in under
100 milliseconds. Saving a voucher takes the same time at 10,000 vouchers as at 100.

## Customisation rules
- A business decides what its bill looks like. Nothing about columns, labels, extra fields or
  layout is hard-coded in a screen or a print template; all of it is read from saved settings.
- Every customisation has a sensible default, so a new user sees a clean 5-column bill
  without setting anything up.
- Customisation never changes accounting. Custom fields and extra columns are information
  only, unless they are explicitly a calculated quantity or a bill-level charge with a ledger.
  The five accounting invariants must hold whatever the user configures.
- Hidden means hidden everywhere: a switched-off feature or column disappears from entry,
  print, reports, exports and search.
- Old vouchers stay printable exactly as they were entered after any settings change.

## Interface rules (additions)
- One invoice line is one row. Rarely used inputs sit behind an expand control on the row.
- All confirmations use the app's own dialog. Never `window.confirm`, `alert` or `prompt`.
- Every action that takes more than 300 ms shows a busy state on the control that started it.
  Never show an empty-state message while data is still loading.
