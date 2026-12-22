import type Database from "better-sqlite3";
import type { AppDb } from "@/db/index.ts";
import { getAccountByCode, newId } from "../accounting/engine.ts";
import { assertValidIsoDate } from "../accounting/dates.ts";
import { NotFoundError, ValidationError } from "../accounting/errors.ts";
import { formatINR } from "../accounting/money.ts";
import { createParty } from "./parties.ts";
import { createItemVoucher, createReceiptOrPayment, type VoucherLineInput } from "./vouchers.ts";

/**
 * Counter billing: a fast sale that is posted as an ordinary sales invoice plus one receipt for
 * each way the customer paid (cash, card, UPI). Nothing here has its own accounting.
 */

function client(db: AppDb): Database.Database {
  return (db as unknown as { $client: Database.Database }).$client;
}

const SETTINGS_KEY = "counter_settings";
export const WALK_IN_PARTY_NAME = "Counter Sale (Walk-in)";

export interface CounterSettings {
  /** Ledger that card money is received into; cash in hand when not set. */
  cardAccountId: string | null;
  upiAccountId: string | null;
  counters: string[];
}

export function getCounterSettings(db: AppDb, businessId: string): CounterSettings {
  const row = client(db).prepare("SELECT value_json AS v FROM settings WHERE business_id = ? AND key = ?").get(businessId, SETTINGS_KEY) as
    | { v: string }
    | undefined;
  const base: CounterSettings = { cardAccountId: null, upiAccountId: null, counters: ["Counter 1"] };
  if (!row) return base;
  try {
    const p = JSON.parse(row.v) as Partial<CounterSettings>;
    const counters = Array.isArray(p.counters) ? p.counters.map((c) => String(c).trim()).filter(Boolean).slice(0, 20) : [];
    return {
      cardAccountId: typeof p.cardAccountId === "string" ? p.cardAccountId : null,
      upiAccountId: typeof p.upiAccountId === "string" ? p.upiAccountId : null,
      counters: counters.length > 0 ? counters : base.counters,
    };
  } catch {
    return base;
  }
}

function assertMoneyAccount(db: AppDb, businessId: string, accountId: string | null, label: string) {
  if (!accountId) return;
  const row = client(db)
    .prepare(
      `SELECT g.code AS groupCode FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE a.id = ? AND a.business_id = ?`
    )
    .get(accountId, businessId) as { groupCode: string } | undefined;
  if (!row || (row.groupCode !== "BANK_ACCOUNTS" && row.groupCode !== "CASH_IN_HAND")) {
    throw new ValidationError(`${label} must go into a bank or cash ledger.`);
  }
}

export function saveCounterSettings(db: AppDb, businessId: string, input: Partial<CounterSettings>): CounterSettings {
  const current = getCounterSettings(db, businessId);
  const next: CounterSettings = {
    cardAccountId: input.cardAccountId !== undefined ? input.cardAccountId : current.cardAccountId,
    upiAccountId: input.upiAccountId !== undefined ? input.upiAccountId : current.upiAccountId,
    counters:
      input.counters !== undefined
        ? [...new Set(input.counters.map((c) => c.trim().slice(0, 30)).filter(Boolean))].slice(0, 20)
        : current.counters,
  };
  if (next.counters.length === 0) throw new ValidationError("Keep at least one counter.");
  assertMoneyAccount(db, businessId, next.cardAccountId, "Card money");
  assertMoneyAccount(db, businessId, next.upiAccountId, "UPI money");
  const sqlite = client(db);
  const now = new Date().toISOString();
  const existing = sqlite.prepare("SELECT id FROM settings WHERE business_id = ? AND key = ?").get(businessId, SETTINGS_KEY) as { id: string } | undefined;
  if (existing) sqlite.prepare("UPDATE settings SET value_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(next), now, existing.id);
  else sqlite.prepare("INSERT INTO settings (id, business_id, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?)").run(newId("set"), businessId, SETTINGS_KEY, JSON.stringify(next), now);
  return next;
}

/** The customer used when a counter bill is not for a named party. Created the first time it is needed. */
export function ensureWalkInParty(db: AppDb, businessId: string): { id: string; name: string } {
  const row = client(db).prepare("SELECT id, name FROM parties WHERE business_id = ? AND name = ?").get(businessId, WALK_IN_PARTY_NAME) as
    | { id: string; name: string }
    | undefined;
  if (row) return row;
  const state = (client(db).prepare("SELECT state_code AS s FROM businesses WHERE id = ?").get(businessId) as { s: string } | undefined)?.s ?? "07";
  const p = createParty(db, businessId, {
    type: "customer",
    name: WALK_IN_PARTY_NAME,
    gstin: null,
    pan: null,
    gstRegistrationType: "consumer",
    stateCode: state,
    creditLimitPaise: 0,
    creditDays: 0,
    openingBalancePaise: 0,
    openingBalanceSide: "dr",
    isActive: true,
  });
  return { id: p.id, name: p.name };
}

export interface CounterSaleInput {
  counterName: string;
  saleDate: string;
  /** Leave empty for a walk-in customer. */
  partyId?: string | null;
  lines: readonly VoucherLineInput[];
  cashPaise: number;
  cardPaise: number;
  upiPaise: number;
  idempotencyKey?: string | null;
}

/**
 * Posts a counter bill: one sales invoice and one receipt per way of paying, each settled against
 * that invoice. A walk-in bill must be paid in full; a named customer may leave a balance on credit.
 */
export function postCounterSale(db: AppDb, businessId: string, input: CounterSaleInput) {
  assertValidIsoDate(input.saleDate, "Date");
  const counterName = (input.counterName ?? "").trim();
  if (!counterName) throw new ValidationError("Choose a counter.");
  if (input.lines.length === 0) throw new ValidationError("Add at least one item.");
  for (const [k, v] of [["Cash", input.cashPaise], ["Card", input.cardPaise], ["UPI", input.upiPaise]] as const) {
    if (!Number.isInteger(v) || v < 0) throw new ValidationError(`${k} amount cannot be negative.`);
  }
  const settings = getCounterSettings(db, businessId);
  const cashAccountId = getAccountByCode(db, businessId, "CASH").id;
  const isWalkIn = !input.partyId;
  const partyId = input.partyId || ensureWalkInParty(db, businessId).id;

  // Plain queries below run on the same connection, so they are part of the transaction too.
  const sqlite = client(db);
  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
    if (input.idempotencyKey) {
      const done = sqlite
        .prepare("SELECT id FROM vouchers WHERE idempotency_key = ? AND status <> 'cancelled'")
        .get(`counter_${input.idempotencyKey}`) as { id: string } | undefined;
      if (done) return { voucherId: done.id, repeated: true as const };
    }
    const { voucher } = createItemVoucher(tdb, {
      businessId,
      voucherType: "sales",
      voucherDate: input.saleDate,
      partyId,
      narration: `Counter bill · ${counterName}`,
      idempotencyKey: input.idempotencyKey ? `counter_${input.idempotencyKey}` : null,
      lines: input.lines,
    });
    const paid = input.cashPaise + input.cardPaise + input.upiPaise;
    if (paid > voucher.grandTotalPaise) {
      throw new ValidationError(
        `The payment (${formatINR(paid)}) is more than the bill (${formatINR(voucher.grandTotalPaise)}). Give the change in cash and enter the bill amount.`
      );
    }
    const credit = voucher.grandTotalPaise - paid;
    if (credit > 0 && isWalkIn) {
      throw new ValidationError(
        `${formatINR(credit)} is still to be paid. A counter bill without a named customer must be paid in full.`
      );
    }
    const bill = sqlite.prepare("SELECT id FROM bill_references WHERE voucher_id = ?").get(voucher.id) as { id: string } | undefined;
    const modes: Array<[string, number, string]> = [
      ["Cash", input.cashPaise, cashAccountId],
      ["Card", input.cardPaise, settings.cardAccountId ?? cashAccountId],
      ["UPI", input.upiPaise, settings.upiAccountId ?? cashAccountId],
    ];
    for (const [label, amountPaise, accountId] of modes) {
      if (amountPaise <= 0) continue;
      createReceiptOrPayment(tdb, {
        businessId,
        voucherType: "receipt",
        voucherDate: input.saleDate,
        cashBankAccountId: accountId,
        partyId,
        amountPaise,
        narration: `${label} · ${voucher.voucherNumber} · ${counterName}`,
        allocations: bill ? [{ allocationType: "against_ref", billReferenceId: bill.id, amountPaise }] : [],
      });
    }
    sqlite
      .prepare(
        `INSERT INTO counter_sales (voucher_id, business_id, counter_name, sale_date, cash_paise, card_paise, upi_paise, credit_paise, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(voucher.id, businessId, counterName, input.saleDate, input.cashPaise, input.cardPaise, input.upiPaise, credit, new Date().toISOString());
    return { voucherId: voucher.id, voucherNumber: voucher.voucherNumber, grandTotalPaise: voucher.grandTotalPaise, creditPaise: credit, repeated: false as const };
  });
}

/* --------------------------------- Hold and recall -------------------------------- */

export interface HeldBill {
  id: string;
  counterName: string;
  label: string;
  payload: unknown;
  createdAt: string;
}

export function holdCounterBill(db: AppDb, businessId: string, input: { counterName: string; label?: string; payload: unknown }): HeldBill {
  const json = JSON.stringify(input.payload ?? {});
  if (json.length > 200_000) throw new ValidationError("This bill is too large to hold. Save it instead.");
  const sqlite = client(db);
  const count = (sqlite.prepare("SELECT COUNT(*) AS n FROM counter_held_bills WHERE business_id = ?").get(businessId) as { n: number }).n;
  if (count >= 50) throw new ValidationError("50 bills are already on hold. Recall or remove some first.");
  const id = newId("hold");
  const now = new Date().toISOString();
  const label = (input.label ?? "").trim().slice(0, 40) || `Held at ${now.slice(11, 16)}`;
  sqlite
    .prepare("INSERT INTO counter_held_bills (id, business_id, counter_name, label, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(id, businessId, input.counterName.trim() || "Counter 1", label, json, now);
  return { id, counterName: input.counterName, label, payload: input.payload, createdAt: now };
}

export function listHeldBills(db: AppDb, businessId: string): HeldBill[] {
  return (
    client(db)
      .prepare("SELECT id, counter_name AS counterName, label, payload_json AS payloadJson, created_at AS createdAt FROM counter_held_bills WHERE business_id = ? ORDER BY created_at")
      .all(businessId) as Array<{ id: string; counterName: string; label: string; payloadJson: string; createdAt: string }>
  ).map((r) => {
    let payload: unknown = {};
    try {
      payload = JSON.parse(r.payloadJson);
    } catch {
      payload = {};
    }
    return { id: r.id, counterName: r.counterName, label: r.label, payload, createdAt: r.createdAt };
  });
}

/** Takes a held bill off the list (when it is recalled or thrown away). */
export function removeHeldBill(db: AppDb, businessId: string, id: string): void {
  const res = client(db).prepare("DELETE FROM counter_held_bills WHERE id = ? AND business_id = ?").run(id, businessId);
  if (res.changes === 0) throw new NotFoundError("That held bill is no longer there.");
}

/* -------------------------------- End-of-day summary ------------------------------ */

export interface CounterDayRow {
  counterName: string;
  billCount: number;
  salesPaise: number;
  cashPaise: number;
  cardPaise: number;
  upiPaise: number;
  creditPaise: number;
}

/** Counter bills of one day by counter. Cancelled bills are left out. */
export function getCounterDaySummary(db: AppDb, businessId: string, date: string): { rows: CounterDayRow[]; total: CounterDayRow } {
  assertValidIsoDate(date, "Date");
  const rows = client(db)
    .prepare(
      `SELECT c.counter_name AS counterName, COUNT(*) AS billCount, COALESCE(SUM(v.grand_total_paise), 0) AS salesPaise,
              COALESCE(SUM(c.cash_paise), 0) AS cashPaise, COALESCE(SUM(c.card_paise), 0) AS cardPaise,
              COALESCE(SUM(c.upi_paise), 0) AS upiPaise, COALESCE(SUM(c.credit_paise), 0) AS creditPaise
       FROM counter_sales c JOIN vouchers v ON v.id = c.voucher_id
       WHERE c.business_id = ? AND c.sale_date = ? AND v.status = 'posted'
       GROUP BY c.counter_name ORDER BY c.counter_name COLLATE NOCASE`
    )
    .all(businessId, date) as CounterDayRow[];
  const total = rows.reduce<CounterDayRow>(
    (t, r) => ({
      counterName: "All counters",
      billCount: t.billCount + Number(r.billCount),
      salesPaise: t.salesPaise + Number(r.salesPaise),
      cashPaise: t.cashPaise + Number(r.cashPaise),
      cardPaise: t.cardPaise + Number(r.cardPaise),
      upiPaise: t.upiPaise + Number(r.upiPaise),
      creditPaise: t.creditPaise + Number(r.creditPaise),
    }),
    { counterName: "All counters", billCount: 0, salesPaise: 0, cashPaise: 0, cardPaise: 0, upiPaise: 0, creditPaise: 0 }
  );
  return { rows: rows.map((r) => ({ ...r, billCount: Number(r.billCount) })), total };
}
