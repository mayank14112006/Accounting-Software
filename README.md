# Upload and Done — Accounting, Billing & Stock (V1)

A local-first accounting, GST billing, inventory, and AI-assisted document import web app for small Indian businesses (traders, wholesalers, retailers, and their CAs).

## Features (V1 Complete — Phases 0–6)
- **Exact Integer Accounting Engine:** Money stored as integer paise, quantities as thousandths, rates as ten-thousandths, GST/Cess rates as basis points; single BigInt half-up rounding helper; atomic double-entry enforcement; period locking; immutable audit log; April–March FY; Indian formatting (`₹1,23,456.00 Dr/Cr`) & words (lakh/crore).
- **Parties & Items:** Dedicated party ledgers with GSTIN format + mod-36 checksum validation, WhatsApp `wa.me` reminders, HSN/SAC, weighted-average stock valuation with deterministic back-dated COGS recalculation, and manual stock adjustments.
- **Shared Voucher Engine (9 types):** Sales Invoice, Bill of Supply, Purchase Invoice, Credit Note, Debit Note, Receipt, Payment, Journal, Contra — keyboard-first (`Tab`/`Enter`, `Ctrl+S`, `Ctrl+N`, `Ctrl+D`, `Esc`, `Alt+S/P/R`), non-blocking warnings, bill-wise settlement (`against_ref`, `new_ref`, `advance`, `on_account`), and safe cancellation keeping voucher numbers.
- **Invoice Print Templates:** `A4 GST Classic`, `A4 Modern`, and `Thermal 80mm` with offline pure-TS UPI QR, bank details, amount in words, show/hide toggles, header/footer, and watermark.
- **Upload & Review (Hero Feature):**
  - Bank statements (CSV/Excel via `papaparse` & `exceljs`, plus PDF) for SBI, HDFC, ICICI, Axis, Kotak style formats with saved header mappings, priority rules engine (`rule` → `fuzzy_party` → `ai` → `suspense`), duplicate detection, balance check (`opening + credits - debits = closing`), and `Undo import`.
  - Bill photos & PDFs (multi-file + mobile camera capture) via server-side Google Gemini API (`GEMINI_API_KEY`), DB-backed background `jobs` queue, Zod validation with retry-once fallback, code-side arithmetic recomputation & total mismatch alerts, password-protected PDF support (never stored), fuzzy party/item matching, one-tap Create party/item, and daily AI cost guard.
- **Reports & Exports:** Day Book, Cash/Bank Book, Trial Balance, Profit & Loss, Balance Sheet, Receivables/Payables Aging (`0–30 / 31–60 / 61–90 / 90+`), Sales & Purchase Registers, Stock Summary, GST Summary (`GSTR-1`, `GSTR-3B`, `HSN`), general ledger drill-down, Excel (`.xlsx`), Print/PDF, and **Tally-importable XML**.
- **Foundations:** Live `Ctrl+K` global search, Business Profile & Settings, Period Locking UI, Audit Log viewer, Opening Balances CSV import, and one-click `.zip` Backup & Restore (`app.db` + `uploads/`).

## Prerequisites
- Node.js 22+
- npm

## Setup
```bash
npm install
cp .env.example .env.local
```

Add your `GEMINI_API_KEY` (only needed for AI bill/PDF extraction) in `.env.local`. Never commit `.env.local` or `./data/`.

## Database Migrations & Chart of Accounts Seed
```bash
npm run db:generate   # generate SQL migration from src/db/schema
npm run db:migrate    # apply migrations to ./data/app.db
npm run db:seed       # seed default business, FY, Tally-style CoA & voucher series
```

## Run the App
```bash
npm run dev
```
Open `http://localhost:3000`. Use **Load demo data** on the Dashboard to explore 15 customers, 10 suppliers, 50 items, and 3 months of realistic vouchers (removable anytime with **Clear demo data**).

## Run Tests & Build
```bash
npm test
npm run typecheck
npm run build
```

## Backup & Restore
Go to **Settings → Backup & Restore** to download or restore a standard `.zip` containing `./data/app.db` (WAL-checkpointed) and `./data/uploads/`. When more than one company is kept, the backup also holds each other company's data file from `./data/companies/`, and a restore brings every company back. Backup and restore are for the owner only.

## Reset Owner Password (Local Machine)
If you forget the owner password, run this command on the computer holding `./data/app.db`:
```bash
npm run reset-password -- "YourNewPassword"
```
This resets the owner password, clears all sign-in lockouts, and signs out all existing sessions.

## Documentation
- `DECISIONS.md` — architectural & domain assumptions
- `ACCOUNTING_RULES.md` — double-entry, GST, rounding, and stock rules
- `PROGRESS.md` — phase-by-phase build log
