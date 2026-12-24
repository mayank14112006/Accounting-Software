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
6. For every item, the sum of its tracked balances (stock kept by lot, number, kind and place)
   equals the item's stock quantity, and the Stock-in-Hand ledger still equals the stock summary.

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

## The gate every stage must pass before it is called done
1. `npm test`, `npm run typecheck` and `npm run build` are clean.
2. The five accounting invariants hold in a random test of at least 500 mixed operations
   that includes the new feature, bank imports, edits and cancellations.
3. Invariant 3 is checked per party, not only in total: for every party, ledger balance =
   open receivable bills - open payable bills +/- advances and on-account amounts.
4. Every screen is usable in under 1 second with 10,000 vouchers.
5. The feature was used end to end in a browser on a production build, on desktop and at
   390 px width, and the result is written down in `PROGRESS.md` with what was not tested.
6. New features sit behind a feature switch that defaults to off for existing data.

## Settings-driven design (customisation)
- Columns, labels, extra fields, charges, numbering, templates and feature switches are read
  from saved settings. Nothing of this kind is hard-coded in a screen or a print layout.
- Defaults give a new business a clean 5-column bill with no setup.
- Customisation never changes accounting unless it is a calculated quantity or a charge with
  a ledger. Old vouchers always open and print as they were entered.
- A hidden feature or column disappears from entry, print, reports, exports and search.

## Wording and errors
- No technical text reaches the user: no "JS safe integer", "code-recomputed", table names
  or stack traces. Limits are stated in plain words with the allowed range.

## The app does the bookkeeping (round 5)
1. The app does the bookkeeping; the user answers plain questions. No screen in the upload
   flows may require the user to pick a ledger, a voucher type or "Dr/Cr" to finish. Those stay
   available behind "Show accounting details" for people who want them.
2. Ask once per payee, not once per line. Lines from the same person or business are shown as
   one group with one question. The answer is remembered for every later statement.
3. Parties, items and ledgers are suggested by the app and created when the user approves.
   Nothing is created silently, and nothing the user did not approve stays behind if they cancel.
4. A match on a name alone is a suggestion, never a decision. Only a GSTIN, a remembered payee,
   or a user's own rule may fill a party in as "sure".
5. A statement that does not add up cannot be posted until the user has seen exactly which
   lines are missing or wrong and chosen to continue.
6. Invariant 5 stays: nothing is posted without the user's approval. Approving a group is the
   approval for every line in it.

## The server decides (round 6)
A check that exists only as a warning on the screen, or only in one of several ways to save the
same thing, does not count. Every rule below is enforced in the save itself, whichever screen,
upload, import or address sends it.

The random test that guards the five invariants must also try, and see refused or still
balanced:
- opening balances on ledgers and bank accounts;
- sales, returns, cancels and counter bills beyond stock under each stock policy (Block, Warn,
  Allow);
- returns beyond the bill, and against another party's bill;
- journals and contras into Stock-in-Hand, Cost of Goods Sold and party accounts;
- serial number and batch misuse;
- twenty saves of the last unit at the same instant.

A "nonsense input" test sends every save route zero, negative, fractional, huge, missing and
made-up-id values, and fails on any server error or any save that breaks an invariant.

## Speed budget at 500,000 vouchers (round 6)
Measured with 500,000 vouchers, 20,000 parties and 5,000 items (`scripts/seed-10k.ts` with
`SEED_VOUCHERS=500000 SEED_PARTIES=20000 SEED_ITEMS=5000`, timed with `scripts/bench-big.ts`):
saving a bill stays under 0.1 second; with 8 people billing at once, 95% of saves finish under
0.5 second; search answers in under 0.3 second; reports, exports, backup and big uploads never
hold up billing.

A save may not read every voucher, every bill or every entry: anything it needs for all the books
is kept by the database as it goes (the next number, the search index, the month totals).

## Tracked fields
A bill-line field has a job (information, works out the quantity, one number = one piece, lot,
kind, place, second measure, use once, issue then use). Batch, expiry, serial number and godown
are fields with jobs like any other. The rules for every job live in one place,
`src/lib/accounting/tracked.ts`, and run inside every save that moves stock or uses a number: no
screen, upload or import may write stock around it, and no trade gets code of its own.
