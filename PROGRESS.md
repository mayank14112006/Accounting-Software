# PROGRESS.md

Project build status across phases.

## Current Phase
- **Phase 0: Setup, Schema, Migrations, Seed, Design System** — Complete (awaiting approval to begin Phase 1)

## Completed
- Connected workspace directly to `https://github.com/mayank14112006/Accounting-Software.git` on branch `main` (git identity `mayank14112006 <mayankgoel1411@gmail.com>`).
- **Phase 0:**
  - Created tracking docs (`DECISIONS.md`, `ACCOUNTING_RULES.md`, `PROGRESS.md`), `README.md`, `.gitignore`, `.env.example`, `fixtures/.gitkeep`.
  - Installed approved dependencies (`next`, `react`, `react-dom`, `typescript`, `tailwindcss`, `drizzle-orm`, `better-sqlite3`, `drizzle-kit`, `zod`, `@tanstack/react-table`, `lucide-react`, `clsx`, `tailwind-merge`, `class-variance-authority`, `vitest`).
  - Configured `package.json` scripts to invoke CLI entrypoints via `node node_modules/...` so Windows `&` in the workspace path works reliably.
  - Created Drizzle SQLite schema with 29 tables across `src/db/schema/{core,accounting,inventory,imports}.ts` using integer paise / thousandths / ten-thousandths / basis points, WAL mode, FK enforcement, and indexes.
  - Generated migration `drizzle/0000_awesome_hairball.sql`, applied to `./data/app.db`, and ran idempotent Chart of Accounts seed (21 Tally-style groups, 44 system ledgers, 12 units, 9 voucher series).
  - Built design system (`src/app/globals.css`), centralized i18n file (`src/lib/i18n/en.ts`), UI primitives (`src/components/ui/*`), and responsive `AppShell` (`src/components/layout/app-shell.tsx`) with desktop sidebar, mobile bottom nav, top bar, floating Upload button, and `?` keyboard shortcut modal.
  - Verified Vitest smoke test (2/2 pass), `tsc --noEmit` (0 errors), and `next build` (pass).

## Next Up
- **Phase 1:** Accounting engine (journal posting, double-entry enforcement, ledgers, audit log, period lock, money/rounding/GSTIN/Indian formatting helpers) with comprehensive unit tests; Parties and Items CRUD with ledger screens; navigation and dashboard shell wiring.

## Not Built Yet (Scheduled in Later Phases)
- Accounting engine / voucher posting (Phase 1–2)
- Parties & Items CRUD screens (Phase 1)
- Bank statement import & rules engine (Phase 3)
- Gemini extraction, background worker queue & cost guard (Phase 4)
- Full reports, drill-down, GST summary & Tally XML export (Phase 5)
- Global search (`Ctrl+K`), backup/restore, settings, wizard (Phase 6)

## Known Bugs
- None. (Note: `node --experimental-strip-types` prints an expected Node 22 experimental warning and `MODULE_TYPELESS_PACKAGE_JSON` notice when running `db:migrate` / `db:seed`; harmless and both exit 0.)
