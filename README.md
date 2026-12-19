# Upload and Done — Accounting, Billing & Stock

A local-first accounting, GST billing, and inventory web app for small Indian businesses (traders, wholesalers, retailers, and their CAs).

## Tech Stack
- Next.js (App Router) + TypeScript (strict)
- Tailwind CSS + shadcn/ui style primitives + Lucide icons
- SQLite (`./data/app.db`, WAL mode) via Drizzle ORM + migrations
- Zod validation, TanStack Table, Vitest
- Server-side Google Gemini API (Phase 4) for bill & statement extraction

## Prerequisites
- Node.js 22+
- npm

## Setup
```bash
npm install
cp .env.example .env.local
```

Add your `GEMINI_API_KEY` (only needed starting Phase 4) in `.env.local`. Never commit `.env.local` or `./data/`.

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
Open `http://localhost:3000`.

## Run Tests
```bash
npm test
```

## Demo Data
Demo business/transaction seeding ("Load demo data" / "Clear demo data") will be added as the voucher engine comes online in Phases 1–2.

## Documentation
- `DECISIONS.md` — architectural & domain assumptions
- `ACCOUNTING_RULES.md` — double-entry, GST, rounding, and stock rules
- `PROGRESS.md` — phase-by-phase build log
