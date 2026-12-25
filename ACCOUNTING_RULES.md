# ACCOUNTING_RULES.md

Non-negotiable accounting, GST, and inventory rules enforced by the application. Written for CA / accountant review.

## 1. Precision & Numeric Storage

| Quantity | Storage Unit | Example |
|---|---|---|
| Money (INR) | Integer **paise** (`10^-2` ₹) | ₹1,234.56 → `123456` |
| Stock Quantity | Integer **thousandths** (`10^-3` unit) | 2.500 kg → `2500` |
| Unit Rate | Integer **ten-thousandths** (`10^-4` ₹) | ₹12.3456 → `123456` |
| Tax Rate (GST/Cess) | Integer **basis points** (`10^-2` %) | 18.00% → `1800` |

- Floating-point arithmetic is **never** stored or persisted for money, tax, or balances.
- **Single rounding helper**: half-up rounding to nearest integer paise, used uniformly across all calculations.

## 2. Double-Entry Bookkeeping

- Every **posted** voucher produces `journal_lines` inside a single SQLite database transaction.
- Invariant: `SUM(debit_paise) === SUM(credit_paise)` for every posted voucher. Any imbalance rejects the entire transaction (atomic rollback).
- A voucher, its `voucher_lines`, `journal_lines`, `stock_movements`, `bill_allocations`, and `audit_logs` record are committed together or not at all.
- Draft vouchers do **not** create `journal_lines` or `stock_movements`.

## 3. Chart of Accounts (Tally-Style Hierarchy)

Primary groups and standard ledgers seeded automatically:

- **Capital Account** (Equity): Owner's Capital, Drawings
- **Loans (Liability)**: Secured Loans, Unsecured Loans, Bank OD/CC
- **Current Liabilities**:
  - Sundry Creditors (party sub-ledgers)
  - Duties & Taxes: GST Output CGST, GST Output SGST, GST Output IGST, GST Output Cess, TDS Payable
  - Provisions / Other Current Liabilities
- **Fixed Assets**: Furniture & Fixtures, Office Equipment, Computers, Vehicles, Accumulated Depreciation
- **Current Assets**:
  - Cash-in-Hand: Cash
  - Bank Accounts (one ledger per bank account)
  - Sundry Debtors (party sub-ledgers)
  - Stock-in-Hand (Inventory asset)
  - Deposits / Advances / Other Current Assets: GST Input CGST, GST Input SGST, GST Input IGST, GST Input Cess, TDS Receivable
- **Sales Accounts**: Sales (Taxable / Exempt / Nil-rated / Non-GST), Sales Returns
- **Purchase Accounts**: Purchases (Taxable / Exempt / Nil-rated / Non-GST), Purchase Returns
- **Direct Income**: Freight Collected, Service Income
- **Direct Expenses**: Freight Inward, Cost of Goods Sold (COGS)
- **Indirect Income**: Discount Received, Interest Received, Miscellaneous Income
- **Indirect Expenses**: Bank Charges, Interest Paid, Discount Allowed, Rent, Salaries, Electricity, Office Expenses, Round-off
- **Suspense A/c**: Suspense (for unmatched imported bank entries pending classification)

## 4. Party Ledgers & Bill-Wise Settlement

- Every customer/supplier has a dedicated ledger with opening balance (Dr/Cr), running balance, and explicit **Dr / Cr** indicator.
- Indian formatting: `₹1,23,456.00 Dr` / `₹1,23,456.00 Cr`.
- Amount in words uses the Indian system (`Thousand`, `Lakh`, `Crore`).
- Settlement reference types:
  - **New Reference** (`new_ref`): created by Sales/Purchase Invoice or Opening Balance bill.
  - **Against Reference** (`against_ref`): Receipt, Payment, Credit Note, or Debit Note settled against a specific bill (full or partial). Unlinked Credit/Debit Notes (or amounts exceeding the bill's pending balance) are recorded **On Account** so every party's ledger balance always matches open bills minus unallocated advances/on-account amounts (Invariant 3).
  - **Advance** (`advance`): Payment/Receipt received before an invoice exists.
  - **On Account** (`on_account`): Lump-sum settlement or unlinked note not tied to a specific bill.
- **Party opening balances**: creating/updating a party opening balance (or importing via CSV) posts a balanced opening voucher against `Opening Balance Equity` (`source_type = opening`) AND creates an opening bill (`is_opening = 1`) so it appears in receivables, payables, and ageing while keeping Trial Balance balanced.
- **Cancelling settled invoices**: cancelling a Sales/Purchase invoice that has live receipts or notes allocated against it is blocked with a message naming those vouchers, unless the user explicitly moves those allocations to `on_account` in the same step.
- Aging buckets computed from due date (or voucher date when no credit days): `0–30`, `31–60`, `61–90`, `90+` days.

## 5. Immutability, Corrections & Audit Trail

- Posted records are **never silently deleted**.
- Every `create`, `alter`, `cancel`, `delete` (draft only), `lock`, `unlock`, `import`, and `undo` writes an `audit_logs` record with actor, timestamp, old JSON snapshot, new JSON snapshot, and optional reason.
- Corrections to posted vouchers:
  - **Alter**: updates voucher and atomically replaces journal/stock/bill impact while logging full before/after JSON snapshots.
  - **Cancel**: sets voucher status to `cancelled`, retains its original voucher number (blocks silent reuse), and posts reversing entries so net ledger and stock effect becomes zero.

## 6. Financial Year & Dates

- Financial year runs **1 April to 31 March** (e.g., `FY 2026-27`: `2026-04-01` to `2027-03-31`).
- Voucher numbering series support prefix, suffix, zero-padding, and automatic FY reset. Duplicate numbers within `(business, voucher_type, financial_year)` are blocked.
- All UI and report dates display as `DD/MM/YYYY`.

## 7. GST Rules (India)

- **Place of Supply**:
  - Same state (`business.state_code === place_of_supply_state_code`) → **CGST + SGST** (50% / 50% split of tax rate).
  - Different state (`business.state_code !== place_of_supply_state_code`) → **IGST** (100% of tax rate).
- **Per-line calculation**:
  - Taxable value computed from `qty × rate − line_discount`.
  - If **tax-inclusive**, taxable value is back-calculated from inclusive amount: `inclusive × 10000 / (10000 + gst_rate_bps + cess_rate_bps)` rounded to paise, with tax derived cleanly so `taxable + taxes === inclusive`.
  - CGST, SGST, IGST, and Cess are computed per line, rounded to paise, then summed at invoice level.
  - Note: for intra-state split, CGST = `round(tax / 2)` and SGST = `tax - cgst` when ensuring exact sum for odd paise on inclusive amounts, or each rounded half-up from half rate on exclusive amounts (documented and tested in Phase 1).
- **Invoice Round-off**: Net grand total rounded to nearest whole rupee (`₹1.00 = 100 paise`); difference posted to the `Round-off` ledger.
- **Supported treatments**: HSN/SAC, per-item GST rate, Cess, Reverse Charge (RCM), Composition (Bill of Supply, no tax collected), Exempt, Nil-rated, Non-GST.
- **GSTIN validation**: 15-character Indian format check AND official mod-36 checksum verification.

## 8. Inventory & Weighted Average Cost (Perpetual Inventory)

- **Perpetual inventory** is used everywhere:
  - **Purchase of goods**: debits **Stock-in-Hand** (`taxableValuePaise`), never the Purchases expense ledger. Service and non-goods expense lines debit their own ledger (or Purchases fallback).
  - **Purchase return (Debit Note)**: credits **Stock-in-Hand** at the value leaving stock for goods lines.
  - **Sale / Bill of Supply**: posts `Dr Cost of Goods Sold` / `Cr Stock-in-Hand` at the item's weighted-average cost.
  - **Sales return (Credit Note)**: goods re-enter stock at the original sale's cost (when referencing an invoice) or the current weighted-average cost — **never** at the selling price (`Dr Stock-in-Hand` / `Cr COGS`).
  - **Opening stock on an item**: dated at the current Financial Year start (when not explicitly given) and posts a balanced opening voucher (`Dr Stock-in-Hand` / `Cr Opening Balance Equity`).
  - **Stock Summary valuation**: computed from the exact net value of active (`is_reversed = 0`) stock movements so Stock Summary always equals the Stock-in-Hand ledger balance to the exact paisa (Invariant 2).
- **Gross Profit**: under perpetual inventory, `Gross Profit = Sales - Sales Returns - COGS` (Invariant 4).
- Formula for new weighted average cost after an inward movement:
  `new_avg_cost_ten_k = round((prev_value_paise + inward_value_paise) * 100000 / (prev_qty_milli + inward_qty_milli))`
  (Scaling: `(value_paise / 100) / (qty_milli / 1000) * 10000 = value_paise * 100000 / qty_milli`.)
- **Back-dated entries and cancellations**: inserting, altering, or cancelling a stock movement (including cancelling a back-dated purchase) triggers deterministic recalculation of all subsequent movements for that item (in order of `movement_date, movement_seq, id`) and re-syncs the corresponding COGS, sales-return, and stock-adjustment journal lines for all live vouchers.
- **Negative stock**: configurable warning (non-blocking by default). `runningValuePaise` strictly conserves `SUM(inward) - SUM(outward)` without clamping to zero; average cost is held at last known non-negative average cost while quantity is negative.

## 9. Period Locking

- Closed accounting periods (`period_locks.is_locked = 1`) reject any create, alter, or cancel of vouchers dated inside `[from_date, to_date]`.

## 10. AI Rules

- AI only extracts and suggests; it never posts directly to the books.
- Every AI output is validated with Zod schemas and lands in the review queue.
- Code always recomputes line amounts, taxes, and totals; discrepancies against AI-extracted totals are explicitly flagged for human review.
- Bank row classification priority: (1) saved user rules → (2) exact/fuzzy party match in code → (3) Gemini AI for remainder.
- Account numbers masked before sending to Gemini; PDF passwords are never persisted.

## 11. Customisation Rules (Stage 1)

- Custom fields and extra columns are information only. They never change a journal, a stock value or a tax amount.
- Two things may change numbers, and only in the ways below:
  - **Calculated quantity:** the line quantity is the result of the saved formula over the line's number fields, rounded half-up to three decimals. The formula is stored with the bill. A result of zero or less is refused.
  - **Bill-level charges:** each charge posts to its own ledger. On a sale, bill of supply or debit note an added charge is credited and a deducted charge debited; on a purchase or credit note the reverse. A before-tax charge is part of the bill's taxable value and may carry GST at its own rate (CGST+SGST or IGST by place of supply, posted to the GST ledgers); an after-tax charge is worked out on the bill value including tax and never carries GST. Deductions larger than the bill are refused. Round-off is applied after all charges.
- **Free quantity** moves stock in or out together with the billed quantity and adds nothing to the bill value. Stock-in-Hand still equals the Stock Summary afterwards.
- **Discount %** is converted to a rupee discount on the line (rounded to the paisa) and then treated exactly like a typed discount.
- **Numbering:** each voucher type may have several series; each series counts on its own and, when set to restart yearly, restarts at its start number in each financial year.
- The five invariants hold whatever is configured; the Stage 1 gate test runs 500 mixed operations with random custom fields, calculated quantities, charges and free quantities and checks every invariant per party.

## 12. Reading Bills and Statements (Stage 3)

- A bank line split into parts posts vouchers that together equal the line exactly: one receipt or payment per party (each bill part settles that bill; any other party part is kept on account) and one voucher for the ledger parts. Parts must add up to the bank line before the split can be saved.
- A PDF statement read without AI is accepted only when opening balance plus credits minus debits equals the closing balance and every line moves the balance by its own amount.
- GSTR-2B matching, learned mappings and the bill review queue never post to the books.

## 13. Sales and Purchase Cycle (Stage 4)

- Quotations, sales orders, delivery challans, purchase orders and goods receipts never post journal lines or stock movements. Only the sales invoice or the purchase bill does.
- A document made from another may not carry forward more of an item than is still pending on it.
- A counter bill posts a sales invoice and one receipt per way of paying, each settled against that invoice; the receipts can never exceed the bill, and a bill without a named customer must be fully paid.
- Scheme free quantity is ordinary free quantity: it leaves stock with the billed quantity and adds nothing to the bill value.

## 14. Stock Depth (Stage 5)

- Batch, godown and serial number are details of where and which stock; they never change a stock value or a journal. Stock by batch and stock by godown each add up to the Stock Summary and the Stock-in-Hand ledger.
- A godown transfer posts nothing: quantity and value of the item are unchanged.
- A physical stock count posts a stock adjustment for each difference at the item's average cost (increase: Dr Stock-in-Hand, Cr Stock Adjustment; decrease the reverse).
- A sale (sales invoice or bill of supply) of a batch dated after the batch's expiry is refused unless the user confirms it. Purchase returns of expired stock are allowed.

## 15. Compliance (Stage 6)

- GSTR-1 for a month equals the sales register (sales and bills of supply less credit notes) in value and in tax; GSTR-3B tax payable equals the movement in the GST output ledgers and its input tax credit equals the movement in the GST input ledgers and the purchase register tax, all to the paisa.
- TDS we deduct: Dr supplier, Cr TDS Payable. TDS a customer deducts: Dr TDS Receivable, Cr customer. Either settles the chosen bill by the tax amount or is kept on account. TDS is rounded to the nearest rupee.
- TCS collected on a sale is credited to TCS Payable and is part of what the customer owes.
- A closed financial year is locked: nothing dated in it can be added, changed or cancelled until it is reopened. Balances and stock are carried forward unchanged.
- The edit log is written for every create, change, cancel, lock, import and undo, and can never be changed, deleted or switched off.

## 16. Getting Paid (Stage 7)

- Reminders, PDFs and customer links never post to the books.
- A recurring invoice is an ordinary sales invoice dated on its due date; it is created only when the user asks, once per due date.
- Interest on an overdue bill = amount still to receive x yearly rate x days / 365, to the nearest paisa, from the due date or the day up to which interest was last charged. It is invoiced to the customer (Dr customer, Cr Interest Received) and becomes an open bill of its own, which carries no further interest.

## 17. Team and Companies (Stage 8)

- Roles and permissions decide who may enter, change or see something. They never change how an entry is posted: a voucher saved by any person goes through the same posting rules and the five invariants.
- An entry waiting for approval is not a voucher. It has no number, no journal lines, no stock movement and no bill, and it appears in no report. Approving it posts an ordinary voucher on the date entered, through every normal check; refusing it posts nothing.
- Approval can never be side-stepped: while a kind of voucher needs approval, only an approver may post it in any other way (counter billing, uploads, recurring invoices, interest, TDS, stock counts) or change or cancel a posted one.
- Each company is a separate set of books. Nothing is shared between companies except the people who may sign in. The invariants hold within each company on its own; there are no inter-company entries.
- The edit log records the signed-in person for every entry, change and cancellation, and still cannot be changed or switched off.

## 18. Insight and Automation (Stage 9)

- The home-screen figures, reports from the report builder, alerts and budgets only read the books. None of them posts anything.
- Sales in the trend, top customers and the report builder = sales invoices + bills of supply - credit notes; purchases = purchase bills - debit notes; posted vouchers only.
- A cost centre is a label on a voucher. It never changes the voucher's journal lines, stock or bills. For any dates, the cost centres (with "Not assigned") add up to the Profit & Loss net profit.
- Budget actual for an income ledger = credits less debits in the year to date; for an expense ledger = debits less credits. An expense is over budget when its actual is more than its budget.
- A rule never sends anything and never posts anything. The most it does is place a reminder in the Getting Paid list, once per bill, for the user to send.

## 19. Trade Packs (Stage 10)

- Applying a trade pack posts nothing and changes no existing voucher. It only changes set-up: feature switches, the business's own fields, units, bill columns, a calculated quantity and a print layout.
- A calculated quantity from a pack follows the Stage 1 rule: the formula in force when a bill is saved is stored with the bill, so later changes never alter an old bill.
- Fields a pack adds are information only (drug schedule, salesman, route, size, colour, project). The only ones that affect an amount are the number fields that feed a calculated quantity.

## 20. Ledger of a bill line (review pass 3)
- A line on a sales invoice, bill of supply or credit note may post only to an income ledger. A line on a purchase bill or debit note may post only to an expense or fixed asset ledger.
- A party, cash, bank, stock or tax ledger is never accepted on a bill line, whether it comes from the line, from the usual ledger of the voucher type, or from an edit. A ledger an old bill already carries is left as it is when that bill is edited.
- While GST is switched off, a charge on a new bill carries no GST. Bills entered earlier keep what they had.

## 21. Uploads that do the bookkeeping (Round 5)
- Money received from a named party is a receipt in that party's account. It settles the party's oldest open bills first; what is left stays on the account as an advance. It is never posted to Sales unless the user chose walk-in sales.
- Money moving the unusual way (paid to a customer, received from a supplier) is entered only as a refund the user confirmed, and is kept on the party's account.
- A bill paid on the spot posts the bill and then a payment (or receipt) allocated to that bill, in one save.
- A line on a purchase bill that is not goods posts to the expense or fixed asset ledger of its plain category, with no item and no stock movement.
- Cash withdrawn, cash deposited and transfers between the user's own accounts are contra entries. A transfer seen in both accounts' statements is entered once.
- A returned or reversed payment and the line it cancels both post to "Returned and Reversed Payments", which nets to zero; neither is income or expense.
- GST, TDS and PF or ESI payments post to their own ledgers, not to general expenses.
- One GSTIN belongs to one party.
- A statement whose opening balance, lines and closing balance do not agree is not posted without the user's confirmation.


## 22. The server decides (Round 6)
- Every opening balance has its other side in Opening Balance Equity. The trial balance never shows a difference.
- Stock may go below zero only as the business's policy allows: Block never, Warn with the user's yes, Allow always. The rule is applied to every entry that takes stock out, on the entry's date and today.
- A return against a bill cannot exceed, per item, what that bill holds less earlier returns, and the bill must be the same party's. A return with no bill needs a reason and cannot exceed what the party bought or sold.
- Stock-in-Hand and Cost of Goods Sold change only through stock movements.
- A journal line on a party's ledger carries that party and is recorded on account, as an advance, as a new reference, or against one of the party's bills.
- A contra moves money between two different cash or bank accounts.
- CGST always equals SGST on a line.
- A serial number is in stock once and leaves once; one piece per serial number.

- Cash in hand does not go below zero without the user's yes (or not at all, where the owner chose Block). Bank accounts may be overdrawn.
- A business that is not registered for GST, is under composition, or has not entered its GSTIN charges no GST on what it sells. Its purchases are entered as billed.
- A bill that takes a customer over their credit limit is saved with a warning, or refused where the owner chose Block; an approver can let it through.
- Month totals kept for the reports always equal the sum of the entries of that ledger and month.

## 23. Tracked fields
- A bill-line field has one job. Information and "works out the quantity" never touch stock. One number = one piece, lot, kind, place and second measure sort the item's stock; use once and issue-then-use guard a document number and work for services too.
- For every item, the sum of its tracked balances equals its stock quantity (invariant 6). Tracked fields never change a ledger entry: valuation stays the item's weighted average on its main quantity, and a second measure is carried beside it without value.
- One number = one piece: the quantity of a line is the count of its numbers; a number comes in only when it is not in stock and goes out only when it is; a return puts it back. These are refused whatever the negative-stock setting.
- Lot, kind and place: a line can take only what the named lot, kind or place holds, under the same Block / Warn / Allow setting as stock as a whole. A kind must be named. A lot's expiry must be after its manufacture date; buying or selling an expired lot asks first.
- Use once: a value is billed once; cancelling the bill frees it. Issue, then use: the value must be in the register and free.
- A field's job cannot be changed once a posted bill has used it.
- A service item is offered document-number fields only.
- All of this runs in `src/lib/accounting/tracked.ts` inside the save; no screen, upload or import writes stock around it.
