import { assertBillLineLedger } from "./line-ledger.ts";
import { assertReturnAllowed } from "./returns-guard.ts";
import { assertBillHeader, assertBillLine, assertBillTotal } from "./bill-sanity.ts";
import { assertNotStockLedger, checkManualJournalLines, recordJournalPartyChoices } from "./journals.ts";
import { and, asc, desc, eq, gte, inArray, lte, ne } from "drizzle-orm";
import { flushSearchIndex, hasAccountTotals, hasSearchIndex, searchIndexTick, searchPhrase, sqliteOf, type AppDb } from "@/db/index.ts";
import { businesses } from "@/db/schema/core.ts";
import {
  accountGroups,
  accounts,
  billAllocations,
  billReferences,
  journalLines,
  parties,
  voucherLines,
  vouchers,
} from "@/db/schema/accounting.ts";
import { items, stockMovements, units } from "@/db/schema/inventory.ts";
import {
  allocateNextVoucherNumber,
  noteTypedVoucherNumber,
  assertPeriodOpen,
  assertVoucherDateAllowed,
  cancelVoucher,
  getAccountByCode,
  getAccountLedger,
  newId,
  postJournalVoucher,
  recalculateAndPersistItemStock,
  stockFloorMilli,
  resolveFinancialYearForDate,
  syncStockJournalLinesForItem,
  writeAuditLog,
  type JournalLineInput,
  type VoucherType,
} from "../accounting/engine.ts";
import {
  computeInvoiceTotals,
  computeLineGst,
  isInterstateSupply,
  type Taxability,
} from "../accounting/gst.ts";
import {
  formatINR,
  qtyTimesRateToPaise,
  roundHalfUpDiv,
  splitDrCr,
  toSignedDrMinusCr,
} from "../accounting/money.ts";
import {
  assertValidIsoDate,
  getTodayIST,
} from "../accounting/dates.ts";
import {
  assertAmountInRange,
  assertQtyInRange,
  assertRateInRange,
} from "../accounting/limits.ts";
import {
  ConflictError,
  DuplicateError,
  NotFoundError,
  ValidationError,
} from "../accounting/errors.ts";
import { serializeLineCustom, type LineExtras } from "../customisation/meta.ts";
import {
  applyQtyFormula,
  buildChargeJournalLines,
  buildVoucherMetaJson,
  buildVoucherSearchText,
  computeChargesForVoucher,
  customisationFromStoredMeta,
  type VoucherCustomisationInput,
} from "./voucher-extras.ts";
import { assertNoExpiredBatchSold, assertStockDepth } from "./batch-guard.ts";
import { getFeatureSwitches } from "./customisation.ts";
import { assertCashNotBelowZero } from "./cash-guard.ts";
import { chargesNoGstOnSales } from "../print/roles.ts";
import { LimitError, getCreditLimitPolicy } from "./role-limits.ts";

export interface VoucherLineInput {
  itemId?: string | null;
  accountId?: string | null;
  description?: string | null;
  hsnSac?: string | null;
  qtyMilli: number;
  unitId?: string | null;
  rateTenK: number;
  discountPaise?: number;
  taxability?: Taxability;
  gstRateBps: number;
  cessRateBps?: number;
  isTaxInclusive?: boolean;
  /** The business's own line fields (information only, unless used by the quantity formula). */
  customValues?: Record<string, unknown> | null;
  /** Optional built-in details: free quantity (moves stock), MRP, batch, expiry, serial number, godown. */
  extras?: LineExtras | null;
}

export interface BillAllocationInput {
  allocationType: "against_ref" | "new_ref" | "advance" | "on_account";
  billReferenceId?: string | null;
  amountPaise: number;
  refNumber?: string | null;
  dueDate?: string | null;
}

export interface CreateItemVoucherInput {
  businessId: string;
  voucherType: "sales" | "bill_of_supply" | "purchase" | "credit_note" | "debit_note";
  voucherDate: string; // YYYY-MM-DD
  voucherNumber?: string;
  dueDate?: string | null;
  partyId: string;
  placeOfSupplyStateCode?: string;
  isReverseCharge?: boolean;
  supplyType?: Taxability;
  partyBillNo?: string | null;
  partyBillDate?: string | null;
  referenceVoucherId?: string | null;
  narration?: string | null;
  applyRoundOff?: boolean;
  idempotencyKey?: string | null;
  actorName?: string;
  isDemo?: boolean;
  enforceDateGuard?: boolean;
  confirmUnusualDate?: boolean;
  /** "Yes, go negative": for a business whose negative-stock policy is Warn. */
  confirmNegativeStock?: boolean;
  /** "Yes, this bill is free of charge": for a bill whose total is zero. */
  confirmFreeOfCharge?: boolean;
  /** Numbering series to use; the default series of the voucher type when left out. */
  seriesId?: string | null;
  /** Custom fields, charges, calculated quantity and the column layout this bill is entered with. */
  customisation?: VoucherCustomisationInput | null;
  /** Stage 5: set when the user has confirmed selling a batch that is past its expiry date. */
  /** Someone who may approve has let this bill go over the customer's credit limit. */
  allowOverCreditLimit?: boolean;
  allowExpiredBatch?: boolean;
  lines: readonly VoucherLineInput[];
}

export interface CreatePaymentReceiptInput {
  /** The user's yes to Cash going below zero (where the business asks). */
  confirmCashBelowZero?: boolean;
  businessId: string;
  voucherType: "receipt" | "payment";
  voucherDate: string;
  voucherNumber?: string;
  seriesId?: string | null;
  cashBankAccountId: string;
  counterAccountId?: string | null;
  partyId?: string | null;
  amountPaise: number;
  narration?: string | null;
  allocations?: readonly BillAllocationInput[];
  sourceType?: "manual" | "bank_import" | "bill_import" | "opening";
  sourceBatchId?: string | null;
  idempotencyKey?: string | null;
  actorName?: string;
  isDemo?: boolean;
  enforceDateGuard?: boolean;
  confirmUnusualDate?: boolean;
  /** "Yes, go negative": for a business whose negative-stock policy is Warn. */
  confirmNegativeStock?: boolean;
  /** "Yes, this bill is free of charge": for a bill whose total is zero. */
  confirmFreeOfCharge?: boolean;
}

export interface VoucherWarning {
  code: "NEGATIVE_STOCK" | "CREDIT_LIMIT" | "RATE_BELOW_COST" | "OVERDUE_PARTY";
  message: string;
}

function addDaysIso(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function diffDaysIso(fromIso: string, toIso: string): number {
  const a = new Date(`${fromIso}T00:00:00Z`).getTime();
  const b = new Date(`${toIso}T00:00:00Z`).getTime();
  return Math.floor((b - a) / (24 * 60 * 60 * 1000));
}

/**
 * Evaluate non-blocking business warnings (negative stock, credit limit, rate below cost, overdue party).
 */
function collectPartyAndLineWarnings(
  db: AppDb,
  businessId: string,
  params: {
    voucherType: CreateItemVoucherInput["voucherType"];
    voucherDate: string;
    party: typeof parties.$inferSelect;
    grandTotalPaise: number;
    lineItemChecks: Array<{
      itemName: string;
      currentQtyMilli: number;
      qtyMilli: number;
      avgCostTenK: number;
      rateTenK: number;
    }>;
  }
): VoucherWarning[] {
  const warnings: VoucherWarning[] = [];
  if (params.voucherType !== "sales" && params.voucherType !== "bill_of_supply") {
    return warnings;
  }

  for (const check of params.lineItemChecks) {
    if (check.currentQtyMilli - check.qtyMilli < 0) {
      warnings.push({
        code: "NEGATIVE_STOCK",
        message: `${check.itemName} will go into negative stock.`,
      });
    }
    if (check.avgCostTenK > 0 && check.rateTenK < check.avgCostTenK) {
      warnings.push({
        code: "RATE_BELOW_COST",
        message: `${check.itemName} is billed below weighted-average cost.`,
      });
    }
  }

  // B4: looked up only for a party that has a limit, and from the kept month totals, so a busy
  // customer's whole ledger is not read on every bill.
  let currentDr = 0;
  if (params.party.creditLimitPaise > 0) {
    const sq = sqliteOf(db);
    const acc = sq.prepare("SELECT opening_balance_paise AS o, opening_balance_side AS s FROM accounts WHERE id = ?").get(params.party.accountId) as { o: number; s: string } | undefined;
    const moved = sq
      .prepare(`SELECT COALESCE(SUM(debit_paise - credit_paise), 0) AS n FROM ${hasAccountTotals(sq) ? "account_month_totals" : "journal_lines"} WHERE business_id = ? AND account_id = ?`)
      .get(businessId, params.party.accountId) as { n: number };
    currentDr = (acc ? (acc.s === "cr" ? -acc.o : acc.o) : 0) + moved.n;
  }
  if (params.party.creditLimitPaise > 0 && currentDr + params.grandTotalPaise > params.party.creditLimitPaise) {
    warnings.push({
      code: "CREDIT_LIMIT",
      message: `${params.party.name} will exceed their credit limit.`,
    });
  }

  // B4: counted through the index on the party, so it reads this customer's bills only. (Left to
  // itself the database could pick the index on direction and read every open bill in the books.)
  const overdueBills = {
    length: (
      sqliteOf(db)
        .prepare("SELECT COUNT(*) AS c FROM bill_references INDEXED BY idx_bill_refs_party_status WHERE business_id = ? AND party_id = ? AND direction = 'receivable' AND status IN ('open', 'partial') AND due_date < ?")
        .get(businessId, params.party.id, params.voucherDate) as { c: number }
    ).c,
  };

  if (overdueBills.length > 0) {
    warnings.push({
      code: "OVERDUE_PARTY",
      message: `${params.party.name} has ${overdueBills.length} overdue bill(s).`,
    });
  }

  return warnings;
}

/**
 * Shared atomic posting engine for Sales Invoice, Bill of Supply, Purchase Invoice,
 * Credit Note (sales return), and Debit Note (purchase return).
 */
export function createItemVoucher(
  db: AppDb,
  input: CreateItemVoucherInput
): { voucher: typeof vouchers.$inferSelect; warnings: VoucherWarning[] } {
  if (input.lines.length === 0) {
    throw new ValidationError("Add at least one line item.");
  }

  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;

    // Idempotency check (cancelled vouchers never satisfy an idempotency key)
    if (input.idempotencyKey) {
      const existing = tdb
        .select()
        .from(vouchers)
        .where(
          and(
            eq(vouchers.idempotencyKey, input.idempotencyKey),
            ne(vouchers.status, "cancelled")
          )
        )
        .get();
      if (existing) return { voucher: existing, warnings: [] };
    }

    assertValidIsoDate(input.voucherDate, "Voucher date");
    if (input.dueDate) assertValidIsoDate(input.dueDate, "Due date");
    if (input.partyBillDate) assertValidIsoDate(input.partyBillDate, "Party bill date");
    assertVoucherDateAllowed(tdb, input.businessId, input.voucherDate, {
      enforceUnusualDate: input.enforceDateGuard,
      confirmUnusualDate: input.confirmUnusualDate,
    });
    assertPeriodOpen(tdb, input.businessId, input.voucherDate);

    const biz = tdb
      .select()
      .from(businesses)
      .where(eq(businesses.id, input.businessId))
      .get();
    if (!biz) throw new NotFoundError("Business not found");

    const party = tdb
      .select()
      .from(parties)
      .where(and(eq(parties.id, input.partyId), eq(parties.businessId, input.businessId)))
      .get();
    if (!party) throw new NotFoundError("Choose the party from the list.");
    assertBillHeader(tdb, input.businessId, { voucherType: input.voucherType, voucherDate: input.voucherDate, dueDate: input.dueDate, voucherNumber: input.voucherNumber, placeOfSupplyStateCode: input.placeOfSupplyStateCode, lineCount: input.lines.length }, party);

    const placeOfSupply = input.placeOfSupplyStateCode ?? party.stateCode ?? biz.stateCode;
    const isInterstate = isInterstateSupply(biz.stateCode, placeOfSupply);
    // B11: on a sale under reverse charge the customer pays the tax to the government, so none is charged on the bill.
    const isTaxExemptDoc =
      input.voucherType === "bill_of_supply" || biz.gstRegistrationType === "composition" || ((input.voucherType === "sales" || input.voucherType === "credit_note") && (Boolean(input.isReverseCharge) || chargesNoGstOnSales(biz)));
    const isReverseCharge =
      (input.voucherType === "purchase" || input.voucherType === "debit_note") &&
      Boolean(input.isReverseCharge);

    const fy = resolveFinancialYearForDate(tdb, input.businessId, input.voucherDate);

    let seriesId: string | null = null;
    let voucherNumber = input.voucherNumber?.trim();
    if (!voucherNumber) {
      const allocated = allocateNextVoucherNumber(
        tdb,
        input.businessId,
        input.voucherType,
        fy.id,
        input.seriesId
      );
      seriesId = allocated.seriesId;
      voucherNumber = allocated.voucherNumber;
    } else {
      const dup = tdb
        .select({ id: vouchers.id })
        .from(vouchers)
        .where(
          and(
            eq(vouchers.businessId, input.businessId),
            eq(vouchers.voucherType, input.voucherType),
            eq(vouchers.financialYearId, fy.id),
            eq(vouchers.voucherNumber, voucherNumber)
          )
        )
        .get();
      if (dup) {
        throw new DuplicateError(`Voucher number "${voucherNumber}" already exists in FY ${fy.label}.`);
      }
      noteTypedVoucherNumber(tdb, input.businessId, input.voucherType, fy.id, voucherNumber);
    }

    // Compute per-line GST using Phase 1 integer engine
    const linesIn = applyQtyFormula(input.lines, input.customisation?.qtyFormula);
    // A line may post only to a ledger meant for bill lines (never stock, cash, bank, a party or GST).
    for (const l of linesIn) if (l.accountId) assertBillLineLedger(tdb, input.businessId, input.voucherType, l.accountId);
    // A3: a return is limited to what was sold or bought, on the bill it names or by that party.
    assertReturnAllowed(tdb, input.businessId, { voucherType: input.voucherType, partyId: input.partyId, referenceVoucherId: input.referenceVoucherId, reason: input.narration, lines: linesIn });
    assertNoExpiredBatchSold(
      tdb,
      input.businessId,
      { voucherType: input.voucherType, voucherDate: input.voucherDate, lines: linesIn },
      Boolean(input.allowExpiredBatch)
    );
    // A5: batches, godowns and serial numbers must exist and hold what the bill takes from them.
    {
      const f = getFeatureSwitches(tdb, input.businessId);
      assertStockDepth(tdb, input.businessId, { voucherType: input.voucherType, voucherDate: input.voucherDate, lines: linesIn }, { batchesOn: f.batches, godownsOn: f.godowns, allowExpired: Boolean(input.allowExpiredBatch), confirmNegativeStock: input.confirmNegativeStock });
    }
    const computedLines = linesIn.map((line, idx) => {
      if (line.qtyMilli <= 0) {
        throw new ValidationError(`Line ${idx + 1}: quantity must be greater than zero.`);
      }
      assertQtyInRange(line.qtyMilli, `Line ${idx + 1} quantity`);
      assertRateInRange(line.rateTenK, `Line ${idx + 1} rate`);
      if (line.discountPaise) {
        assertAmountInRange(line.discountPaise, `Line ${idx + 1} discount`);
      }

      const itemRow = line.itemId
        ? tdb
            .select()
            .from(items)
            .where(and(eq(items.id, line.itemId), eq(items.businessId, input.businessId)))
            .get()
        : undefined;
      assertBillLine(tdb, line, itemRow, idx + 1);

      const taxability: Taxability = isTaxExemptDoc
        ? "exempt"
        : line.taxability ?? (itemRow?.taxability as Taxability | undefined) ?? "taxable";

      const gst = computeLineGst({
        qtyMilli: line.qtyMilli,
        rateTenK: line.rateTenK,
        discountPaise: line.discountPaise ?? 0,
        gstRateBps: line.gstRateBps,
        cessRateBps: line.cessRateBps ?? 0,
        taxability,
        isTaxInclusive: Boolean(line.isTaxInclusive),
        isInterstate,
        isTaxExemptDocument: isTaxExemptDoc,
      });

      return { line, itemRow, taxability, gst };
    });

    const baseTotals = computeInvoiceTotals(
      computedLines.map((c) => c.gst),
      input.applyRoundOff ?? true
    );
    const { totals, headerTaxablePaise, chargeCalc } = computeChargesForVoucher(
      baseTotals,
      input.customisation?.charges,
      isInterstate,
      isTaxExemptDoc,
      input.applyRoundOff ?? true
    );
    assertAmountInRange(totals.grandTotalPaise, "Voucher total");
    assertBillTotal(totals.grandTotalPaise, input.confirmFreeOfCharge);

    const warnings = collectPartyAndLineWarnings(tdb, input.businessId, {
      voucherType: input.voucherType,
      voucherDate: input.voucherDate,
      party,
      grandTotalPaise: totals.grandTotalPaise,
      lineItemChecks: computedLines
        .filter((c) => c.itemRow && c.itemRow.itemType === "goods")
        .map((c) => ({
          itemName: c.itemRow!.name,
          currentQtyMilli: c.itemRow!.currentQtyMilli,
          qtyMilli: c.line.qtyMilli + (c.line.extras?.freeQtyMilli ?? 0),
          avgCostTenK: c.itemRow!.avgCostTenK,
          rateTenK: c.line.rateTenK,
        })),
    });

    // B7: where the owner chose Block, a bill that takes a customer over their credit limit is
    // refused unless someone who may approve let it through.
    if (!input.allowOverCreditLimit && warnings.some((w) => w.code === "CREDIT_LIMIT") && getCreditLimitPolicy(tdb, input.businessId) === "block") {
      throw new LimitError("CREDIT_LIMIT_BLOCK", `This bill would take ${party.name} over their credit limit of ${formatINR(party.creditLimitPaise)}. Bills over the limit are blocked in Settings.`);
    }

    const now = new Date().toISOString();
    const voucherId = newId("vch");
    const dueDate =
      input.dueDate ??
      (party.creditDays > 0 ? addDaysIso(input.voucherDate, party.creditDays) : input.voucherDate);

    // For RCM purchases, tax is self-assessed (liability + ITC), not billed by party
    const partyBillTotalPaise = isReverseCharge
      ? totals.grandTotalPaise -
        (totals.cgstTotalPaise + totals.sgstTotalPaise + totals.igstTotalPaise + totals.cessTotalPaise)
      : totals.grandTotalPaise;

    tdb
      .insert(vouchers)
      .values({
        id: voucherId,
        businessId: input.businessId,
        financialYearId: fy.id,
        seriesId,
        voucherType: input.voucherType,
        voucherNumber,
        voucherDate: input.voucherDate,
        dueDate,
        partyId: party.id,
        placeOfSupplyStateCode: placeOfSupply,
        isInterstate: isInterstate ? 1 : 0,
        isReverseCharge: isReverseCharge ? 1 : 0,
        supplyType: isTaxExemptDoc ? (input.supplyType ?? "exempt") : (input.supplyType ?? "taxable"),
        partyBillNo: input.partyBillNo ?? null,
        partyBillDate: input.partyBillDate ?? null,
        referenceVoucherId: input.referenceVoucherId || null,
        subtotalPaise: totals.subtotalPaise,
        discountTotalPaise: totals.discountTotalPaise,
        taxableTotalPaise: headerTaxablePaise,
        cgstTotalPaise: totals.cgstTotalPaise,
        sgstTotalPaise: totals.sgstTotalPaise,
        igstTotalPaise: totals.igstTotalPaise,
        cessTotalPaise: totals.cessTotalPaise,
        roundOffPaise: totals.roundOffPaise,
        grandTotalPaise: isReverseCharge ? partyBillTotalPaise : totals.grandTotalPaise,
        status: "posted",
        narration: input.narration ?? null,
        metadataJson: buildVoucherMetaJson(input.customisation, chargeCalc.lines),
        customSearchText: buildVoucherSearchText(input.customisation, linesIn),
        sourceType: "manual",
        idempotencyKey: input.idempotencyKey ?? null,
        isDemo: input.isDemo ? 1 : 0,
        createdBy: input.actorName ?? "Owner",
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // Insert voucher lines & stock movements
    const affectedItemIds = new Set<string>();
    const insertedLineRows: Array<{ id: string; itemId: string | null; taxableValuePaise: number; qtyMilli: number; rateTenK: number; isGoods: boolean }> = [];

    for (let i = 0; i < computedLines.length; i++) {
      const { line, itemRow, taxability, gst } = computedLines[i]!;
      const lineId = newId("vln");
      const isGoods = itemRow?.itemType === "goods";

      tdb
        .insert(voucherLines)
        .values({
          id: lineId,
          voucherId,
          lineNo: i + 1,
          itemId: line.itemId ?? null,
          accountId: line.accountId ?? null,
          description: line.description ?? itemRow?.name ?? null,
          hsnSac: line.hsnSac ?? itemRow?.hsnSac ?? null,
          qtyMilli: line.qtyMilli,
          unitId: line.unitId ?? itemRow?.baseUnitId ?? null,
          rateTenK: line.rateTenK,
          isTaxInclusive: line.isTaxInclusive ? 1 : 0,
          grossAmountPaise: gst.grossAmountPaise,
          discountPaise: gst.discountPaise,
          taxableValuePaise: gst.taxableValuePaise,
          taxability,
          gstRateBps: isTaxExemptDoc ? 0 : line.gstRateBps,
          cessRateBps: isTaxExemptDoc ? 0 : (line.cessRateBps ?? 0),
          cgstPaise: gst.cgstPaise,
          sgstPaise: gst.sgstPaise,
          igstPaise: gst.igstPaise,
          cessPaise: gst.cessPaise,
          lineTotalPaise: gst.lineTotalPaise,
          cogsPaise: 0,
          customValuesJson: serializeLineCustom(line.customValues, line.extras),
        })
        .run();

      insertedLineRows.push({
        id: lineId,
        itemId: itemRow?.id ?? null,
        taxableValuePaise: gst.taxableValuePaise,
        qtyMilli: line.qtyMilli,
        rateTenK: line.rateTenK,
        isGoods,
      });

      if (isGoods && itemRow) {
        const isOutward =
          input.voucherType === "sales" ||
          input.voucherType === "bill_of_supply" ||
          input.voucherType === "debit_note";
        const movType =
          input.voucherType === "purchase"
            ? "purchase"
            : input.voucherType === "credit_note"
              ? "sales_return"
              : input.voucherType === "debit_note"
                ? "purchase_return"
                : "sale";

        const existingSameDate = tdb
          .select({ seq: stockMovements.movementSeq })
          .from(stockMovements)
          .where(
            and(
              eq(stockMovements.businessId, input.businessId),
              eq(stockMovements.itemId, itemRow.id),
              eq(stockMovements.movementDate, input.voucherDate)
            )
          )
          .all();
        const nextSeq = existingSameDate.reduce((max, r) => Math.max(max, r.seq), 0) + 1;

        // For sales returns (credit_note), NEVER use selling price.
        // If referencing an original sale invoice, return at that sale's unit cost;
        // otherwise pass 0 so recalculateStockTimeline uses current weighted-average cost.
        let movementUnitRateTenK = 0;
        let movementValuePaise = gst.taxableValuePaise;
        if (movType === "purchase" || movType === "purchase_return") {
          movementUnitRateTenK = line.rateTenK;
          movementValuePaise = gst.taxableValuePaise;
        } else if (movType === "sales_return") {
          movementValuePaise = 0;
          if (input.referenceVoucherId) {
            const origSaleMov = tdb
              .select({
                qtyMilli: stockMovements.qtyMilli,
                unitRateTenK: stockMovements.unitRateTenK,
                cogsPaise: stockMovements.cogsPaise,
              })
              .from(stockMovements)
              .where(
                and(
                  eq(stockMovements.businessId, input.businessId),
                  eq(stockMovements.voucherId, input.referenceVoucherId),
                  eq(stockMovements.itemId, itemRow.id),
                  eq(stockMovements.movementType, "sale"),
                  eq(stockMovements.isReversed, 0)
                )
              )
              .get();
            if (origSaleMov) {
              if (origSaleMov.unitRateTenK > 0) {
                movementUnitRateTenK = origSaleMov.unitRateTenK;
              } else if (Math.abs(origSaleMov.qtyMilli) > 0 && origSaleMov.cogsPaise > 0) {
                movementUnitRateTenK = roundHalfUpDiv(
                  BigInt(origSaleMov.cogsPaise) * 100000n,
                  BigInt(Math.abs(origSaleMov.qtyMilli))
                );
              }
            }
          }
        }

        tdb
          .insert(stockMovements)
          .values({
            id: newId("smv"),
            businessId: input.businessId,
            itemId: itemRow.id,
            voucherId,
            voucherLineId: lineId,
            movementType: movType,
            movementDate: input.voucherDate,
            movementSeq: nextSeq,
            // Free quantity moves stock but carries no value of its own
            qtyMilli:
              (isOutward ? -1 : 1) * (line.qtyMilli + (line.extras?.freeQtyMilli ?? 0)),
            unitRateTenK: movementUnitRateTenK,
            valuePaise: movementValuePaise,
            runningQtyMilli: 0,
            runningValuePaise: 0,
            runningAvgCostTenK: 0,
            cogsPaise: 0,
            isReversed: 0,
            isDemo: input.isDemo ? 1 : 0,
            createdAt: now,
          })
          .run();

        affectedItemIds.add(itemRow.id);
      }
    }

    // Recalculate stock incrementally from this voucher's date forward for all touched items
    const changedByItem = new Map<string, string[]>();
    for (const itemId of affectedItemIds) {
      const recalc = recalculateAndPersistItemStock(tdb, input.businessId, itemId, {
        fromDate: input.voucherDate,
        confirmNegativeStock: input.confirmNegativeStock,
      });
      changedByItem.set(
        itemId,
        recalc.changedVoucherIds.filter((id) => id !== voucherId)
      );
    }

    // Gather COGS for sales / sales returns created by THIS voucher
    const thisVoucherMovs = tdb
      .select()
      .from(stockMovements)
      .where(and(eq(stockMovements.voucherId, voucherId), eq(stockMovements.isReversed, 0)))
      .all();

    let totalCogsPaise = 0;
    let totalReturnStockValuePaise = 0;
    for (const m of thisVoucherMovs) {
      if (m.movementType === "sale") {
        totalCogsPaise += m.cogsPaise;
        if (m.voucherLineId) {
          tdb
            .update(voucherLines)
            .set({ cogsPaise: m.cogsPaise })
            .where(eq(voucherLines.id, m.voucherLineId))
            .run();
        }
      } else if (m.movementType === "sales_return") {
        totalReturnStockValuePaise += m.valuePaise;
      }
    }

    // Build balanced double-entry journal lines
    const jl: JournalLineInput[] = [];
    const roundOffAcc = getAccountByCode(tdb, input.businessId, "ROUND_OFF");
    const cogsAcc = getAccountByCode(tdb, input.businessId, "COGS");
    const stockAcc = getAccountByCode(tdb, input.businessId, "STOCK");

    if (input.voucherType === "sales" || input.voucherType === "bill_of_supply") {
      const salesAcc = getAccountByCode(
        tdb,
        input.businessId,
        isTaxExemptDoc ? "SALES_EXEMPT" : "SALES_TAXABLE"
      );
      jl.push({
        accountId: party.accountId,
        partyId: party.id,
        debitPaise: totals.grandTotalPaise,
        creditPaise: 0,
      });
      const creditsByAccount = new Map<string, number>();
      for (const c of computedLines) {
        if (c.gst.taxableValuePaise <= 0) continue;
        const targetAccId = c.line.accountId ?? salesAcc.id;
        creditsByAccount.set(
          targetAccId,
          (creditsByAccount.get(targetAccId) ?? 0) + c.gst.taxableValuePaise
        );
      }
      for (const [accountId, amountPaise] of creditsByAccount) {
        jl.push({ accountId, debitPaise: 0, creditPaise: amountPaise });
      }
      if (totals.cgstTotalPaise > 0) {
        jl.push({
          accountId: getAccountByCode(tdb, input.businessId, "GST_OUT_CGST").id,
          debitPaise: 0,
          creditPaise: totals.cgstTotalPaise,
        });
      }
      if (totals.sgstTotalPaise > 0) {
        jl.push({
          accountId: getAccountByCode(tdb, input.businessId, "GST_OUT_SGST").id,
          debitPaise: 0,
          creditPaise: totals.sgstTotalPaise,
        });
      }
      if (totals.igstTotalPaise > 0) {
        jl.push({
          accountId: getAccountByCode(tdb, input.businessId, "GST_OUT_IGST").id,
          debitPaise: 0,
          creditPaise: totals.igstTotalPaise,
        });
      }
      if (totals.cessTotalPaise > 0) {
        jl.push({
          accountId: getAccountByCode(tdb, input.businessId, "GST_OUT_CESS").id,
          debitPaise: 0,
          creditPaise: totals.cessTotalPaise,
        });
      }
      if (totals.roundOffPaise > 0) {
        jl.push({ accountId: roundOffAcc.id, debitPaise: 0, creditPaise: totals.roundOffPaise });
      } else if (totals.roundOffPaise < 0) {
        jl.push({ accountId: roundOffAcc.id, debitPaise: -totals.roundOffPaise, creditPaise: 0 });
      }
      if (totalCogsPaise > 0) {
        jl.push({ accountId: cogsAcc.id, debitPaise: totalCogsPaise, creditPaise: 0 });
        jl.push({ accountId: stockAcc.id, debitPaise: 0, creditPaise: totalCogsPaise });
      }
    } else if (input.voucherType === "purchase") {
      // Perpetual inventory: goods lines debit Stock-in-Hand; services/expenses debit their own ledger
      const purchAcc = getAccountByCode(
        tdb,
        input.businessId,
        isTaxExemptDoc ? "PURCHASE_EXEMPT" : "PURCHASE_TAXABLE"
      );
      let goodsTaxablePaise = 0;
      const nonGoodsByAccount = new Map<string, number>();
      for (const c of computedLines) {
        if (c.gst.taxableValuePaise <= 0) continue;
        if (c.itemRow?.itemType === "goods") {
          goodsTaxablePaise += c.gst.taxableValuePaise;
        } else {
          const targetAccId = c.line.accountId ?? purchAcc.id;
          nonGoodsByAccount.set(
            targetAccId,
            (nonGoodsByAccount.get(targetAccId) ?? 0) + c.gst.taxableValuePaise
          );
        }
      }
      if (goodsTaxablePaise > 0) {
        jl.push({ accountId: stockAcc.id, debitPaise: goodsTaxablePaise, creditPaise: 0 });
      }
      for (const [accountId, amountPaise] of nonGoodsByAccount) {
        jl.push({ accountId, debitPaise: amountPaise, creditPaise: 0 });
      }
      if (totals.cgstTotalPaise > 0) {
        jl.push({
          accountId: getAccountByCode(tdb, input.businessId, "GST_IN_CGST").id,
          debitPaise: totals.cgstTotalPaise,
          creditPaise: 0,
        });
        if (isReverseCharge) {
          jl.push({
            accountId: getAccountByCode(tdb, input.businessId, "GST_OUT_CGST").id,
            debitPaise: 0,
            creditPaise: totals.cgstTotalPaise,
          });
        }
      }
      if (totals.sgstTotalPaise > 0) {
        jl.push({
          accountId: getAccountByCode(tdb, input.businessId, "GST_IN_SGST").id,
          debitPaise: totals.sgstTotalPaise,
          creditPaise: 0,
        });
        if (isReverseCharge) {
          jl.push({
            accountId: getAccountByCode(tdb, input.businessId, "GST_OUT_SGST").id,
            debitPaise: 0,
            creditPaise: totals.sgstTotalPaise,
          });
        }
      }
      if (totals.igstTotalPaise > 0) {
        jl.push({
          accountId: getAccountByCode(tdb, input.businessId, "GST_IN_IGST").id,
          debitPaise: totals.igstTotalPaise,
          creditPaise: 0,
        });
        if (isReverseCharge) {
          jl.push({
            accountId: getAccountByCode(tdb, input.businessId, "GST_OUT_IGST").id,
            debitPaise: 0,
            creditPaise: totals.igstTotalPaise,
          });
        }
      }
      if (totals.cessTotalPaise > 0) {
        jl.push({
          accountId: getAccountByCode(tdb, input.businessId, "GST_IN_CESS").id,
          debitPaise: totals.cessTotalPaise,
          creditPaise: 0,
        });
        if (isReverseCharge) {
          jl.push({
            accountId: getAccountByCode(tdb, input.businessId, "GST_OUT_CESS").id,
            debitPaise: 0,
            creditPaise: totals.cessTotalPaise,
          });
        }
      }
      if (totals.roundOffPaise > 0) {
        jl.push({ accountId: roundOffAcc.id, debitPaise: totals.roundOffPaise, creditPaise: 0 });
      } else if (totals.roundOffPaise < 0) {
        jl.push({ accountId: roundOffAcc.id, debitPaise: 0, creditPaise: -totals.roundOffPaise });
      }
      jl.push({
        accountId: party.accountId,
        partyId: party.id,
        debitPaise: 0,
        creditPaise: partyBillTotalPaise,
      });
    } else if (input.voucherType === "credit_note") {
      // Sales return: Dr Sales Returns + Output GST, Cr Party; Dr Stock / Cr COGS
      jl.push({
        accountId: getAccountByCode(tdb, input.businessId, "SALES_RETURN").id,
        debitPaise: totals.taxableTotalPaise,
        creditPaise: 0,
      });
      if (totals.cgstTotalPaise > 0) {
        jl.push({
          accountId: getAccountByCode(tdb, input.businessId, "GST_OUT_CGST").id,
          debitPaise: totals.cgstTotalPaise,
          creditPaise: 0,
        });
      }
      if (totals.sgstTotalPaise > 0) {
        jl.push({
          accountId: getAccountByCode(tdb, input.businessId, "GST_OUT_SGST").id,
          debitPaise: totals.sgstTotalPaise,
          creditPaise: 0,
        });
      }
      if (totals.igstTotalPaise > 0) {
        jl.push({
          accountId: getAccountByCode(tdb, input.businessId, "GST_OUT_IGST").id,
          debitPaise: totals.igstTotalPaise,
          creditPaise: 0,
        });
      }
      if (totals.cessTotalPaise > 0) {
        jl.push({
          accountId: getAccountByCode(tdb, input.businessId, "GST_OUT_CESS").id,
          debitPaise: totals.cessTotalPaise,
          creditPaise: 0,
        });
      }
      if (totals.roundOffPaise > 0) {
        jl.push({ accountId: roundOffAcc.id, debitPaise: totals.roundOffPaise, creditPaise: 0 });
      } else if (totals.roundOffPaise < 0) {
        jl.push({ accountId: roundOffAcc.id, debitPaise: 0, creditPaise: -totals.roundOffPaise });
      }
      jl.push({
        accountId: party.accountId,
        partyId: party.id,
        debitPaise: 0,
        creditPaise: totals.grandTotalPaise,
      });
      if (totalReturnStockValuePaise > 0) {
        jl.push({ accountId: stockAcc.id, debitPaise: totalReturnStockValuePaise, creditPaise: 0 });
        jl.push({ accountId: cogsAcc.id, debitPaise: 0, creditPaise: totalReturnStockValuePaise });
      }
    } else if (input.voucherType === "debit_note") {
      // Purchase return: Dr Party, Cr Stock-in-Hand (goods) / Purchase Returns (services) + Input GST
      const purchReturnAcc = getAccountByCode(tdb, input.businessId, "PURCHASE_RETURN");
      jl.push({
        accountId: party.accountId,
        partyId: party.id,
        debitPaise: totals.grandTotalPaise,
        creditPaise: 0,
      });
      let goodsReturnPaise = 0;
      const nonGoodsByAccount = new Map<string, number>();
      for (const c of computedLines) {
        if (c.gst.taxableValuePaise <= 0) continue;
        if (c.itemRow?.itemType === "goods") {
          goodsReturnPaise += c.gst.taxableValuePaise;
        } else {
          const targetAccId = c.line.accountId ?? purchReturnAcc.id;
          nonGoodsByAccount.set(
            targetAccId,
            (nonGoodsByAccount.get(targetAccId) ?? 0) + c.gst.taxableValuePaise
          );
        }
      }
      if (goodsReturnPaise > 0) {
        jl.push({ accountId: stockAcc.id, debitPaise: 0, creditPaise: goodsReturnPaise });
      }
      for (const [accountId, amountPaise] of nonGoodsByAccount) {
        jl.push({ accountId, debitPaise: 0, creditPaise: amountPaise });
      }
      if (totals.cgstTotalPaise > 0) {
        jl.push({
          accountId: getAccountByCode(tdb, input.businessId, "GST_IN_CGST").id,
          debitPaise: 0,
          creditPaise: totals.cgstTotalPaise,
        });
      }
      if (totals.sgstTotalPaise > 0) {
        jl.push({
          accountId: getAccountByCode(tdb, input.businessId, "GST_IN_SGST").id,
          debitPaise: 0,
          creditPaise: totals.sgstTotalPaise,
        });
      }
      if (totals.igstTotalPaise > 0) {
        jl.push({
          accountId: getAccountByCode(tdb, input.businessId, "GST_IN_IGST").id,
          debitPaise: 0,
          creditPaise: totals.igstTotalPaise,
        });
      }
      if (totals.cessTotalPaise > 0) {
        jl.push({
          accountId: getAccountByCode(tdb, input.businessId, "GST_IN_CESS").id,
          debitPaise: 0,
          creditPaise: totals.cessTotalPaise,
        });
      }
      if (totals.roundOffPaise > 0) {
        jl.push({ accountId: roundOffAcc.id, debitPaise: 0, creditPaise: totals.roundOffPaise });
      } else if (totals.roundOffPaise < 0) {
        jl.push({ accountId: roundOffAcc.id, debitPaise: -totals.roundOffPaise, creditPaise: 0 });
      }
    }

    // Bill-level charges post to their own ledgers
    jl.push(...buildChargeJournalLines(input.voucherType, chargeCalc.lines));

    // Double-entry invariant check before inserting journal lines
    let totalDr = 0;
    let totalCr = 0;
    for (const line of jl) {
      totalDr += line.debitPaise;
      totalCr += line.creditPaise;
    }
    if (totalDr !== totalCr) {
      throw new ValidationError(
        `Internal balancing mismatch on ${input.voucherType}: Dr ${totalDr} != Cr ${totalCr}`
      );
    }

    for (const line of jl) {
      tdb
        .insert(journalLines)
        .values({
          id: newId("jnl"),
          businessId: input.businessId,
          voucherId,
          accountId: line.accountId,
          partyId: line.partyId ?? null,
          lineDate: input.voucherDate,
          debitPaise: line.debitPaise,
          creditPaise: line.creditPaise,
          narration: input.narration ?? `${input.voucherType.replace("_", " ")} ${voucherNumber}`,
          isReversal: 0,
          createdAt: now,
        })
        .run();
    }

    // Sync COGS / Stock-in-Hand journal lines ONLY for OTHER vouchers whose cost changed
    for (const itemId of affectedItemIds) {
      const changedIds = changedByItem.get(itemId) ?? [];
      syncStockJournalLinesForItem(tdb, input.businessId, itemId, changedIds);
    }

    // Create Tally-style Bill Reference (new_ref) for Sales / BOS / Purchase (skip zero-value bills per P12)
    if (
      input.voucherType === "sales" ||
      input.voucherType === "bill_of_supply" ||
      input.voucherType === "purchase"
    ) {
      const refAmount = input.voucherType === "purchase" ? partyBillTotalPaise : totals.grandTotalPaise;
      if (refAmount > 0) {
        const billRefId = newId("bref");
        tdb
          .insert(billReferences)
          .values({
            id: billRefId,
            businessId: input.businessId,
            partyId: party.id,
            voucherId,
            refNumber: input.partyBillNo?.trim() || voucherNumber,
            refDate: input.voucherDate,
            dueDate,
            direction: input.voucherType === "purchase" ? "payable" : "receivable",
            originalAmountPaise: refAmount,
            settledAmountPaise: 0,
            status: "open",
            isOpening: 0,
            isDemo: input.isDemo ? 1 : 0,
            createdAt: now,
            updatedAt: now,
          })
          .run();

        tdb
          .insert(billAllocations)
          .values({
            id: newId("bal"),
            businessId: input.businessId,
            voucherId,
            partyId: party.id,
            billReferenceId: billRefId,
            allocationType: "new_ref",
            amountPaise: refAmount,
            direction: input.voucherType === "purchase" ? "cr" : "dr",
            createdAt: now,
          })
          .run();
      }
    } else if (input.voucherType === "credit_note" || input.voucherType === "debit_note") {
      // Credit Note reduces a receivable bill (cr); Debit Note reduces a payable bill (dr).
      // If an invoice is referenced with open pending balance, allocate against_ref;
      // any excess (or unlinked note) is recorded on_account so Invariant 3 always holds.
      const noteDirection = input.voucherType === "credit_note" ? "cr" : "dr";
      const targetBillDirection = input.voucherType === "credit_note" ? "receivable" : "payable";
      let remainingToAllocate = totals.grandTotalPaise;

      if (input.referenceVoucherId && remainingToAllocate > 0) {
        const targetRef = tdb
          .select()
          .from(billReferences)
          .where(
            and(
              eq(billReferences.businessId, input.businessId),
              eq(billReferences.partyId, party.id),
              eq(billReferences.voucherId, input.referenceVoucherId),
              eq(billReferences.direction, targetBillDirection),
              inArray(billReferences.status, ["open", "partial"])
            )
          )
          .get();

        if (targetRef) {
          const pending = targetRef.originalAmountPaise - targetRef.settledAmountPaise;
          const allocAmt = Math.min(remainingToAllocate, pending);
          if (allocAmt > 0) {
            const newSettled = targetRef.settledAmountPaise + allocAmt;
            const newStatus =
              newSettled >= targetRef.originalAmountPaise ? "settled" : "partial";
            tdb
              .update(billReferences)
              .set({ settledAmountPaise: newSettled, status: newStatus, updatedAt: now })
              .where(eq(billReferences.id, targetRef.id))
              .run();

            tdb
              .insert(billAllocations)
              .values({
                id: newId("bal"),
                businessId: input.businessId,
                voucherId,
                partyId: party.id,
                billReferenceId: targetRef.id,
                allocationType: "against_ref",
                amountPaise: allocAmt,
                direction: noteDirection,
                createdAt: now,
              })
              .run();
            remainingToAllocate -= allocAmt;
          }
        }
      }

      if (remainingToAllocate > 0) {
        tdb
          .insert(billAllocations)
          .values({
            id: newId("bal"),
            businessId: input.businessId,
            voucherId,
            partyId: party.id,
            billReferenceId: null,
            allocationType: "on_account",
            amountPaise: remainingToAllocate,
            direction: noteDirection,
            createdAt: now,
          })
          .run();
      }
    }

    writeAuditLog(tdb, {
      businessId: input.businessId,
      entityType: "voucher",
      entityId: voucherId,
      action: "create",
      actorName: input.actorName ?? "Owner",
      newValue: {
        voucherNumber,
        voucherType: input.voucherType,
        voucherDate: input.voucherDate,
        partyId: party.id,
        grandTotalPaise: isReverseCharge ? partyBillTotalPaise : totals.grandTotalPaise,
        lineCount: insertedLineRows.length,
      },
    });

    const created = tdb.select().from(vouchers).where(eq(vouchers.id, voucherId)).get()!;
    searchIndexTick(sqliteOf(tdb));
    return { voucher: created, warnings };
  });
}

/**
 * Receipt or Payment with optional Tally-style bill-wise settlement:
 * - against_ref (full or partial)
 * - new_ref
 * - advance
 * - on_account
 * Also supports direct expense/income receipts & payments without a party.
 */
export function createReceiptOrPayment(
  db: AppDb,
  input: CreatePaymentReceiptInput
): typeof vouchers.$inferSelect {
  if (input.amountPaise <= 0) {
    throw new ValidationError("Amount must be greater than zero.");
  }
  assertAmountInRange(input.amountPaise, "Amount");

  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;

    if (input.idempotencyKey) {
      const existing = tdb
        .select()
        .from(vouchers)
        .where(
          and(
            eq(vouchers.idempotencyKey, input.idempotencyKey),
            ne(vouchers.status, "cancelled")
          )
        )
        .get();
      if (existing) return existing;
    }

    assertNotStockLedger(tdb, input.businessId, input.counterAccountId);
    // The money account must be one of this business's own accounts.
    const moneyAcc = input.cashBankAccountId
      ? tdb
          .select({ id: accounts.id, group: accountGroups.code })
          .from(accounts)
          .innerJoin(accountGroups, eq(accounts.groupId, accountGroups.id))
          .where(and(eq(accounts.id, input.cashBankAccountId), eq(accounts.businessId, input.businessId)))
          .get()
      : undefined;
    // (It is usually cash or a bank account; a TDS entry uses the TDS ledger in its place.)
    if (!moneyAcc) throw new ValidationError("Choose the cash or bank account the money went through.");
    let counterAccountId = input.counterAccountId ?? null;
    let partyId = input.partyId ?? null;

    if (partyId) {
      const party = tdb
        .select()
        .from(parties)
        .where(and(eq(parties.id, partyId), eq(parties.businessId, input.businessId)))
        .get();
      if (!party) throw new NotFoundError("Party not found");
      counterAccountId = party.accountId;
    } else if (!counterAccountId) {
      throw new ValidationError("Select either a party or a ledger account.");
    }

    const lines: JournalLineInput[] =
      input.voucherType === "receipt"
        ? [
            { accountId: input.cashBankAccountId, debitPaise: input.amountPaise, creditPaise: 0 },
            { accountId: counterAccountId, partyId, debitPaise: 0, creditPaise: input.amountPaise },
          ]
        : [
            { accountId: counterAccountId, partyId, debitPaise: input.amountPaise, creditPaise: 0 },
            { accountId: input.cashBankAccountId, debitPaise: 0, creditPaise: input.amountPaise },
          ];

    const voucher = postJournalVoucher(tdb, {
      businessId: input.businessId,
      voucherType: input.voucherType,
      voucherDate: input.voucherDate,
      voucherNumber: input.voucherNumber,
      seriesId: input.seriesId,
      partyId,
      narration: input.narration,
      sourceType: input.sourceType,
      sourceBatchId: input.sourceBatchId,
      idempotencyKey: input.idempotencyKey,
      actorName: input.actorName,
      isDemo: input.isDemo,
      enforceDateGuard: input.enforceDateGuard,
      confirmUnusualDate: input.confirmUnusualDate,
      lines,
    });

    // Apply Tally-style bill-wise allocations when linked to a party (P1: always allocate full amount; remainder = on_account)
    if (partyId) {
      const allocations = input.allocations ?? [];
      const expectedDirection: "receivable" | "payable" =
        input.voucherType === "receipt" ? "receivable" : "payable";
      let allocSum = 0;
      const now = new Date().toISOString();

      for (const alloc of allocations) {
        if (alloc.amountPaise <= 0) {
          throw new ValidationError("Allocation amount must be greater than zero.");
        }
        allocSum += alloc.amountPaise;

        if (alloc.allocationType === "against_ref") {
          if (!alloc.billReferenceId) {
            throw new ValidationError("Select a bill reference for Against Reference.");
          }
          const ref = tdb
            .select()
            .from(billReferences)
            .where(
              and(
                eq(billReferences.id, alloc.billReferenceId),
                eq(billReferences.businessId, input.businessId),
                eq(billReferences.partyId, partyId)
              )
            )
            .get();
          if (!ref) throw new NotFoundError("Referenced bill not found.");
          if (ref.status === "cancelled") {
            throw new ConflictError(`Bill ${ref.refNumber} is cancelled.`);
          }
          // P2: block wrong-direction settlements
          if (ref.direction !== expectedDirection) {
            throw new ValidationError(
              input.voucherType === "receipt"
                ? `A receipt can only settle a receivable bill. "${ref.refNumber}" is a payable bill.`
                : `A payment can only settle a payable bill. "${ref.refNumber}" is a receivable bill.`
            );
          }
          const remaining = ref.originalAmountPaise - ref.settledAmountPaise;
          if (alloc.amountPaise > remaining) {
            throw new ValidationError(
              `Allocation exceeds pending balance on bill ${ref.refNumber}.`
            );
          }

          const newSettled = ref.settledAmountPaise + alloc.amountPaise;
          const newStatus = newSettled >= ref.originalAmountPaise ? "settled" : "partial";
          tdb
            .update(billReferences)
            .set({ settledAmountPaise: newSettled, status: newStatus, updatedAt: now })
            .where(eq(billReferences.id, ref.id))
            .run();

          tdb
            .insert(billAllocations)
            .values({
              id: newId("bal"),
              businessId: input.businessId,
              voucherId: voucher.id,
              partyId,
              billReferenceId: ref.id,
              allocationType: "against_ref",
              amountPaise: alloc.amountPaise,
              direction: input.voucherType === "receipt" ? "cr" : "dr",
              createdAt: now,
            })
            .run();
        } else {
          // advance / on_account / new_ref
          let newRefId: string | null = null;
          if (alloc.allocationType === "new_ref") {
            newRefId = newId("bref");
            tdb
              .insert(billReferences)
              .values({
                id: newRefId,
                businessId: input.businessId,
                partyId,
                voucherId: voucher.id,
                refNumber: alloc.refNumber?.trim() || voucher.voucherNumber,
                refDate: input.voucherDate,
                dueDate: alloc.dueDate ?? input.voucherDate,
                direction: input.voucherType === "receipt" ? "payable" : "receivable",
                originalAmountPaise: alloc.amountPaise,
                settledAmountPaise: 0,
                status: "open",
                isOpening: 0,
                isDemo: input.isDemo ? 1 : 0,
                createdAt: now,
                updatedAt: now,
              })
              .run();
          }
          tdb
            .insert(billAllocations)
            .values({
              id: newId("bal"),
              businessId: input.businessId,
              voucherId: voucher.id,
              partyId,
              billReferenceId: newRefId,
              allocationType: alloc.allocationType,
              amountPaise: alloc.amountPaise,
              direction: input.voucherType === "receipt" ? "cr" : "dr",
              createdAt: now,
            })
            .run();
        }
      }

      if (allocSum > input.amountPaise) {
        throw new ValidationError("Bill allocations cannot exceed total voucher amount.");
      }
      // P1: any unallocated remainder becomes on_account so Invariant 3 always holds per party
      const remainder = input.amountPaise - allocSum;
      if (remainder > 0) {
        tdb
          .insert(billAllocations)
          .values({
            id: newId("bal"),
            businessId: input.businessId,
            voucherId: voucher.id,
            partyId,
            billReferenceId: null,
            allocationType: "on_account",
            amountPaise: remainder,
            direction: input.voucherType === "receipt" ? "cr" : "dr",
            createdAt: now,
          })
          .run();
      }
    }

    // B2: asked last, so a wrong bill or party is reported before the cash question.
    assertCashNotBelowZero(tdb, input.businessId, input.voucherDate, lines, input.confirmCashBelowZero);
    return voucher;
  });
}

/**
 * Cancels a voucher and cleanly reverses linked bill-reference settlements as well.
 * Blocks cancelling an invoice/bill that has live receipts or notes allocated against it
 * unless `detachAllocations` is true (in which case those allocations move to on-account).
 */
/**
 * A bank line marked "posted" must always have a live voucher behind it. When the voucher of a
 * bank line is cancelled, the line goes back to be reviewed. One part of a split line cannot be
 * cancelled on its own, because the line would then be half posted.
 */
function releaseBankLineOf(db: AppDb, businessId: string, voucherId: string): void {
  const sqlite = (db as unknown as { $client?: import("better-sqlite3").Database; session?: { client?: import("better-sqlite3").Database } });
  const conn = sqlite.$client ?? sqlite.session?.client;
  if (!conn) return;
  // An uploaded bill posted as this voucher goes back to be reviewed too, so it can be posted again.
  const bill = conn.prepare("SELECT id, batch_id AS batchId FROM extracted_documents WHERE business_id = ? AND posted_voucher_id = ? AND review_status = 'posted'").get(businessId, voucherId) as
    | { id: string; batchId: string }
    | undefined;
  if (bill) {
    const at = new Date().toISOString();
    conn.prepare("UPDATE extracted_documents SET review_status = 'pending', posted_voucher_id = NULL, updated_at = ? WHERE id = ?").run(at, bill.id);
    conn.prepare("UPDATE upload_batches SET status = 'ready_to_review', posted_rows = 0, updated_at = ? WHERE id = ? AND status = 'posted'").run(at, bill.batchId);
  }
  const row = conn
    .prepare(
      `SELECT id, batch_id AS batchId, posted_voucher_id AS v, raw_json AS m FROM bank_rows
       WHERE business_id = ? AND review_status = 'posted' AND (posted_voucher_id = ? OR raw_json LIKE ?) LIMIT 1`
    )
    .get(businessId, voucherId, `%${voucherId}%`) as { id: string; batchId: string; v: string | null; m: string | null } | undefined;
  if (!row) return;
  let parts: string[] = [];
  try {
    const meta = JSON.parse(row.m ?? "{}") as { postedVoucherIds?: unknown };
    parts = Array.isArray(meta.postedVoucherIds) ? meta.postedVoucherIds.filter((x): x is string => typeof x === "string") : [];
  } catch {
    parts = [];
  }
  const all = new Set<string>([...(row.v ? [row.v] : []), ...parts]);
  if (!all.has(voucherId)) return;
  if (all.size > 1) {
    throw new ValidationError("This entry is one part of a split bank line. Undo the import on the Upload screen to cancel all its parts together.");
  }
  const now = new Date().toISOString();
  conn.prepare("UPDATE bank_rows SET review_status = 'pending', posted_voucher_id = NULL, updated_at = ? WHERE id = ?").run(now, row.id);
  conn
    .prepare(
      `UPDATE upload_batches SET posted_rows = MAX(0, posted_rows - 1),
         status = CASE WHEN posted_rows <= 1 THEN 'ready_to_review' WHEN status = 'posted' THEN 'partial_posted' ELSE status END, updated_at = ? WHERE id = ?`
    )
    .run(now, row.batchId);
}

export function cancelVoucherWithSettlements(
  db: AppDb,
  input: {
    businessId: string;
    voucherId: string;
    reason?: string;
    actorName?: string;
    detachAllocations?: boolean;
    /** "Yes, go negative" when cancelling a purchase whose goods are already sold (policy Warn). */
    confirmNegativeStock?: boolean;
    /** Set by the bank-import undo, which resets its own lines. */
    fromBankUndo?: boolean;
  }
) {
  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
    if (!input.fromBankUndo) releaseBankLineOf(tdb, input.businessId, input.voucherId);
    const allocs = tdb
      .select()
      .from(billAllocations)
      .where(eq(billAllocations.voucherId, input.voucherId))
      .all();

    const now = new Date().toISOString();

    // Check whether any live receipts/notes are allocated against bills created by this voucher
    const newRefBillIds = allocs
      .filter((a) => a.allocationType === "new_ref" && a.billReferenceId)
      .map((a) => a.billReferenceId!);

    if (newRefBillIds.length > 0) {
      const liveAgainstAllocs = tdb
        .select({
          allocId: billAllocations.id,
          billReferenceId: billAllocations.billReferenceId,
          voucherId: billAllocations.voucherId,
          voucherNumber: vouchers.voucherNumber,
          amountPaise: billAllocations.amountPaise,
        })
        .from(billAllocations)
        .innerJoin(vouchers, eq(billAllocations.voucherId, vouchers.id))
        .where(
          and(
            inArray(billAllocations.billReferenceId, newRefBillIds),
            eq(billAllocations.allocationType, "against_ref"),
            eq(vouchers.status, "posted")
          )
        )
        .all()
        .filter((row) => row.voucherId !== input.voucherId);

      if (liveAgainstAllocs.length > 0) {
        if (!input.detachAllocations) {
          const uniqueNames = [...new Set(liveAgainstAllocs.map((a) => a.voucherNumber))];
          const names = uniqueNames.join(", ");
          const verb = uniqueNames.length === 1 ? "is" : "are";
          throw new ConflictError(
            `Cannot cancel this voucher because ${names} ${verb} allocated to it. Move ${uniqueNames.length === 1 ? "it" : "them"} to on-account to cancel, or cancel ${uniqueNames.length === 1 ? "it" : "them"} first.`
          );
        }

        for (const a of liveAgainstAllocs) {
          tdb
            .update(billAllocations)
            .set({ allocationType: "on_account", billReferenceId: null })
            .where(eq(billAllocations.id, a.allocId))
            .run();
        }
        writeAuditLog(tdb, {
          businessId: input.businessId,
          entityType: "voucher",
          entityId: input.voucherId,
          action: "alter",
          actorName: input.actorName ?? "Owner",
          reason: `Moved allocated vouchers (${[...new Set(liveAgainstAllocs.map((a) => a.voucherNumber))].join(", ")}) to on-account on cancellation`,
          oldValue: { allocatedVouchers: liveAgainstAllocs.map((a) => a.voucherNumber) },
          newValue: { movedToOnAccount: true },
        });
      }
    }

    for (const a of allocs) {
      if (!a.billReferenceId) continue;
      const ref = tdb
        .select()
        .from(billReferences)
        .where(eq(billReferences.id, a.billReferenceId))
        .get();
      if (!ref) continue;

      if (a.allocationType === "new_ref") {
        tdb
          .update(billReferences)
          .set({
            status: "cancelled",
            settledAmountPaise: input.detachAllocations ? 0 : ref.settledAmountPaise,
            updatedAt: now,
          })
          .where(eq(billReferences.id, ref.id))
          .run();
      } else if (a.allocationType === "against_ref" && ref.status !== "cancelled") {
        const nextSettled = Math.max(0, ref.settledAmountPaise - a.amountPaise);
        const nextStatus =
          nextSettled === 0 ? "open" : nextSettled >= ref.originalAmountPaise ? "settled" : "partial";
        tdb
          .update(billReferences)
          .set({ settledAmountPaise: nextSettled, status: nextStatus, updatedAt: now })
          .where(eq(billReferences.id, ref.id))
          .run();
      }
    }

    return cancelVoucher(tdb, input);
  });
}

export interface OpenBillRow {
  id: string;
  voucherId: string | null;
  refNumber: string;
  refDate: string;
  dueDate: string;
  direction: "receivable" | "payable";
  originalAmountPaise: number;
  settledAmountPaise: number;
  pendingAmountPaise: number;
  status: string;
  overdueDays: number;
  agingBucket: "not_due" | "0_30" | "31_60" | "61_90" | "90_plus";
}

export function getAgingBucket(
  dueDate: string,
  asOfDate: string
): { overdueDays: number; agingBucket: OpenBillRow["agingBucket"] } {
  const overdueDays = diffDaysIso(dueDate, asOfDate);
  if (overdueDays <= 0) return { overdueDays: 0, agingBucket: "not_due" };
  if (overdueDays <= 30) return { overdueDays, agingBucket: "0_30" };
  if (overdueDays <= 60) return { overdueDays, agingBucket: "31_60" };
  if (overdueDays <= 90) return { overdueDays, agingBucket: "61_90" };
  return { overdueDays, agingBucket: "90_plus" };
}

export function listOpenBillsForParty(
  db: AppDb,
  businessId: string,
  partyId: string,
  asOfDate = getTodayIST(),
  options?: { direction?: "receivable" | "payable"; excludeCredits?: boolean }
): OpenBillRow[] {
  const sqlite = (db as unknown as { $client: import("better-sqlite3").Database }).$client;
  const billRows: OpenBillRow[] = db
    .select()
    .from(billReferences)
    .where(
      and(
        eq(billReferences.businessId, businessId),
        eq(billReferences.partyId, partyId),
        inArray(billReferences.status, ["open", "partial"])
      )
    )
    .orderBy(asc(billReferences.dueDate), asc(billReferences.refDate))
    .all()
    .filter((r) => {
      // P12: zero-value bills never appear as open bills
      const pending = r.originalAmountPaise - r.settledAmountPaise;
      if (r.originalAmountPaise <= 0 || pending <= 0) return false;
      if (options?.direction && r.direction !== options.direction) return false;
      return true;
    })
    .map((r) => {
      const aging = getAgingBucket(r.dueDate, asOfDate);
      return {
        id: r.id,
        voucherId: r.voucherId ?? null,
        refNumber: r.refNumber,
        refDate: r.refDate,
        dueDate: r.dueDate,
        direction: r.direction as "receivable" | "payable",
        originalAmountPaise: r.originalAmountPaise,
        settledAmountPaise: r.settledAmountPaise,
        pendingAmountPaise: r.originalAmountPaise - r.settledAmountPaise,
        status: r.status,
        ...aging,
      };
    });

  if (options?.excludeCredits) {
    return billRows;
  }

  // Include unallocated advances & on-account credits from live posted vouchers so total === ledger balance (N8)
  const unallocRows = sqlite
    .prepare(
      `
      SELECT
        ba.id,
        ba.voucher_id AS voucherId,
        v.voucher_number AS refNumber,
        v.voucher_date AS refDate,
        ba.allocation_type AS allocationType,
        ba.direction,
        ba.amount_paise AS amountPaise
      FROM bill_allocations ba
      INNER JOIN vouchers v ON v.id = ba.voucher_id
      WHERE ba.business_id = ?
        AND ba.party_id = ?
        AND ba.allocation_type IN ('advance', 'on_account')
        AND v.status = 'posted'
      ORDER BY v.voucher_date ASC, ba.created_at ASC
      `
    )
    .all(businessId, partyId) as Array<{
    id: string;
    voucherId: string;
    refNumber: string;
    refDate: string;
    allocationType: "advance" | "on_account";
    direction: "dr" | "cr";
    amountPaise: number;
  }>;

  const partyRow = db
    .select({ type: parties.type })
    .from(parties)
    .where(eq(parties.id, partyId))
    .get();
  const isSupplierOnly = partyRow?.type === "supplier";

  for (const u of unallocRows) {
    // Credit reduces receivable; Debit reduces payable
    const signedPending = isSupplierOnly
      ? u.direction === "dr"
        ? -u.amountPaise
        : u.amountPaise
      : u.direction === "cr"
        ? -u.amountPaise
        : u.amountPaise;
    billRows.push({
      id: `unalloc_${u.id}`,
      voucherId: u.voucherId,
      refNumber: `${u.refNumber} (${u.allocationType === "advance" ? "Advance" : "On Account"})`,
      refDate: u.refDate,
      dueDate: u.refDate,
      direction: isSupplierOnly ? "payable" : "receivable",
      originalAmountPaise: signedPending,
      settledAmountPaise: 0,
      pendingAmountPaise: signedPending,
      status: u.allocationType,
      overdueDays: 0,
      agingBucket: "not_due",
    });
  }

  return billRows;
}

export function listVouchers(
  db: AppDb,
  businessId: string,
  filters?: {
    types?: VoucherType[];
    fromDate?: string;
    toDate?: string;
    search?: string;
    status?: "draft" | "posted" | "cancelled";
    limit?: number;
  }
) {
  return listVouchersPaged(db, businessId, {
    ...filters,
    page: 1,
    pageSize: filters?.limit ?? 10_000,
  }).rows;
}

export function listVouchersPaged(
  db: AppDb,
  businessId: string,
  filters?: {
    types?: VoucherType[];
    fromDate?: string;
    toDate?: string;
    search?: string;
    status?: "draft" | "posted" | "cancelled";
    page?: number;
    pageSize?: number;
    sort?: "date_desc" | "date_asc" | "amount_desc" | "amount_asc" | "number_asc" | "number_desc";
  }
) {
  const sqlite = (db as unknown as { $client: import("better-sqlite3").Database }).$client;
  const page = Math.max(1, filters?.page ?? 1);
  const pageSize = Math.max(1, Math.min(10_000, filters?.pageSize ?? 50));
  const offset = (page - 1) * pageSize;

  const whereParts: string[] = ["v.business_id = ?"];
  const params: unknown[] = [businessId];

  if (filters?.types && filters.types.length > 0) {
    whereParts.push(`v.voucher_type IN (${filters.types.map(() => "?").join(", ")})`);
    params.push(...filters.types);
  }
  if (filters?.status) {
    whereParts.push("v.status = ?");
    params.push(filters.status);
  }
  if (filters?.fromDate) {
    whereParts.push("v.voucher_date >= ?");
    params.push(filters.fromDate);
  }
  if (filters?.toDate) {
    whereParts.push("v.voucher_date <= ?");
    params.push(filters.toDate);
  }
  const q = filters?.search?.trim().toLowerCase() ?? "";
  // B4: three letters or more are answered from the search index; fewer are looked for in the records.
  // The vouchers found (by their own text, or by their party's) are listed first and the rest of
  // the filters applied to those, so a search with few or no matches does not read every voucher.
  const phrase = q && hasSearchIndex(sqlite) ? searchPhrase(q) : null;
  let withSql = "";
  let fromSql = "vouchers v";
  const withParams: unknown[] = [];
  if (phrase) {
    flushSearchIndex(sqlite);
    withSql = `WITH hit(id) AS MATERIALIZED (
        SELECT r.ref FROM search_v t JOIN search_rows r ON r.id = t.rowid WHERE t.text MATCH ?
        UNION
        SELECT v2.id FROM vouchers v2 WHERE v2.business_id = ? AND v2.party_id IN (SELECT r.ref FROM search_p t JOIN search_rows r ON r.id = t.rowid WHERE t.text MATCH ?)
      )`;
    fromSql = "hit CROSS JOIN vouchers v ON v.id = hit.id";
    withParams.push(phrase, businessId, phrase);
  } else if (q) {
    const like = `%${q}%`;
    whereParts.push(
      "(v.voucher_number LIKE ? OR p.name LIKE ? OR v.narration LIKE ? OR v.party_bill_no LIKE ? OR v.custom_search_text LIKE ?)"
    );
    params.push(like, like, like, like, like);
  }

  const whereSql = whereParts.join(" AND ");
  // The party's name is needed for counting only when it is being searched letter by letter.
  const countRow = sqlite
    .prepare(
      `
      ${withSql}
      SELECT COUNT(*) AS cnt
      FROM ${fromSql}
      ${q && !phrase ? "LEFT JOIN parties p ON p.id = v.party_id" : ""}
      WHERE ${whereSql}
      `
    )
    .get(...withParams, ...params) as { cnt: number };
  const totalCount = Number(countRow?.cnt ?? 0);

  let orderSql = "v.voucher_date DESC, v.created_at DESC";
  if (filters?.sort === "date_asc") orderSql = "v.voucher_date ASC, v.created_at ASC";
  else if (filters?.sort === "amount_desc") orderSql = "v.grand_total_paise DESC, v.voucher_date DESC";
  else if (filters?.sort === "amount_asc") orderSql = "v.grand_total_paise ASC, v.voucher_date DESC";
  else if (filters?.sort === "number_asc") orderSql = "v.voucher_number ASC";
  else if (filters?.sort === "number_desc") orderSql = "v.voucher_number DESC";

  const rows = sqlite
    .prepare(
      `
      ${withSql}
      SELECT
        v.id,
        v.business_id AS businessId,
        v.financial_year_id AS financialYearId,
        v.series_id AS seriesId,
        v.voucher_type AS voucherType,
        v.voucher_number AS voucherNumber,
        v.voucher_date AS voucherDate,
        v.due_date AS dueDate,
        v.party_id AS partyId,
        v.place_of_supply_state_code AS placeOfSupplyStateCode,
        v.is_interstate AS isInterstate,
        v.is_reverse_charge AS isReverseCharge,
        v.supply_type AS supplyType,
        v.party_bill_no AS partyBillNo,
        v.party_bill_date AS partyBillDate,
        v.reference_voucher_id AS referenceVoucherId,
        v.subtotal_paise AS subtotalPaise,
        v.discount_total_paise AS discountTotalPaise,
        v.taxable_total_paise AS taxableTotalPaise,
        v.cgst_total_paise AS cgstTotalPaise,
        v.sgst_total_paise AS sgstTotalPaise,
        v.igst_total_paise AS igstTotalPaise,
        v.cess_total_paise AS cessTotalPaise,
        v.round_off_paise AS roundOffPaise,
        v.grand_total_paise AS grandTotalPaise,
        v.status,
        v.narration,
        v.metadata_json AS metadataJson,
        v.source_type AS sourceType,
        v.is_demo AS isDemo,
        v.created_at AS createdAt,
        v.updated_at AS updatedAt,
        p.name AS partyName
      FROM ${fromSql}
      LEFT JOIN parties p ON p.id = v.party_id
      WHERE ${whereSql}
      ORDER BY ${orderSql}
      LIMIT ? OFFSET ?
      `
    )
    .all(...withParams, ...params, pageSize, offset) as Array<{
    id: string;
    businessId: string;
    financialYearId: string;
    seriesId: string | null;
    voucherType: string;
    voucherNumber: string;
    voucherDate: string;
    dueDate: string | null;
    partyId: string | null;
    placeOfSupplyStateCode: string | null;
    isInterstate: number;
    isReverseCharge: number;
    supplyType: string;
    partyBillNo: string | null;
    partyBillDate: string | null;
    referenceVoucherId: string | null;
    subtotalPaise: number;
    discountTotalPaise: number;
    taxableTotalPaise: number;
    cgstTotalPaise: number;
    sgstTotalPaise: number;
    igstTotalPaise: number;
    cessTotalPaise: number;
    roundOffPaise: number;
    grandTotalPaise: number;
    status: string;
    narration: string | null;
    metadataJson: string | null;
    sourceType: string;
    isDemo: number;
    createdAt: string;
    updatedAt: string;
    partyName: string | null;
  }>;

  void desc;

  return {
    rows: rows.map((r) => ({ ...r, partyName: r.partyName ?? null })),
    totalCount,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
  };
}

export function getVoucherDetail(db: AppDb, businessId: string, voucherId: string) {
  const voucher = db
    .select()
    .from(vouchers)
    .where(and(eq(vouchers.id, voucherId), eq(vouchers.businessId, businessId)))
    .get();
  if (!voucher) throw new NotFoundError("Voucher not found");

  const business = db.select().from(businesses).where(eq(businesses.id, businessId)).get()!;
  const party = voucher.partyId
    ? db.select().from(parties).where(eq(parties.id, voucher.partyId)).get() ?? null
    : null;

  const lines = db
    .select({ line: voucherLines, unitCode: units.code, accountName: accounts.name })
    .from(voucherLines)
    .leftJoin(units, eq(voucherLines.unitId, units.id))
    .leftJoin(accounts, eq(voucherLines.accountId, accounts.id))
    .where(eq(voucherLines.voucherId, voucher.id))
    .orderBy(asc(voucherLines.lineNo))
    .all()
    .map((r) => ({ ...r.line, unitCode: r.unitCode ?? null, accountName: r.accountName ?? null }));

  const jl = db
    .select({
      line: journalLines,
      accountName: accounts.name,
      accountCode: accounts.code,
    })
    .from(journalLines)
    .innerJoin(accounts, eq(journalLines.accountId, accounts.id))
    .where(eq(journalLines.voucherId, voucher.id))
    .orderBy(asc(journalLines.isReversal), asc(journalLines.createdAt), asc(journalLines.id))
    .all()
    .map((r) => ({ ...r.line, accountName: r.accountName, accountCode: r.accountCode }));

  const allocations = db
    .select({
      alloc: billAllocations,
      refNumber: billReferences.refNumber,
    })
    .from(billAllocations)
    .leftJoin(billReferences, eq(billAllocations.billReferenceId, billReferences.id))
    .where(eq(billAllocations.voucherId, voucher.id))
    .all()
    .map((r) => ({ ...r.alloc, refNumber: r.refNumber ?? null }));

  return { voucher, business, party, lines, journalLines: jl, allocations };
}

export function listAccountsForPicker(
  db: AppDb,
  businessId: string,
  options?: {
    search?: string;
    limit?: number;
    onlyNonParty?: boolean;
    context?: "sales_line" | "purchase_line" | "charge" | "all";
  }
) {
  const sqlite = (db as unknown as { $client: import("better-sqlite3").Database }).$client;
  const whereParts = ["a.business_id = ?", "a.is_active = 1"];
  const params: unknown[] = [businessId];
  if (options?.onlyNonParty) {
    whereParts.push("a.is_party_ledger = 0");
  }
  if (options?.context === "sales_line") {
    whereParts.push("a.is_party_ledger = 0");
    whereParts.push("g.nature = 'income'");
    whereParts.push("g.code NOT IN ('CASH_IN_HAND', 'BANK_ACCOUNTS', 'STOCK_IN_HAND', 'TAX_CREDITS', 'DUTIES_TAXES')");
  } else if (options?.context === "purchase_line") {
    whereParts.push("a.is_party_ledger = 0");
    whereParts.push("(g.nature = 'expense' OR g.code = 'FIXED_ASSETS')");
    whereParts.push("g.code NOT IN ('CASH_IN_HAND', 'BANK_ACCOUNTS', 'STOCK_IN_HAND', 'TAX_CREDITS', 'DUTIES_TAXES')");
  }
  else if (options?.context === "charge") {
    // Bill charges may only use ledgers that keep stock, party balances, GST and gross profit untouched
    whereParts.push("a.is_party_ledger = 0");
    whereParts.push("a.is_bank_account = 0");
    whereParts.push("g.affects_gross_profit = 0");
    whereParts.push("g.nature IN ('income', 'expense', 'liability')");
    whereParts.push("g.code NOT IN ('CASH_IN_HAND', 'BANK_ACCOUNTS', 'STOCK_IN_HAND', 'TAX_CREDITS', 'SUNDRY_CREDITORS', 'SUNDRY_DEBTORS')");
    whereParts.push("a.code NOT LIKE 'GST\\_%' ESCAPE '\\'");
    whereParts.push("a.code NOT IN ('ROUND_OFF', 'STOCK_ADJ', 'OPENING_BALANCE_EQUITY')");
  }
  const q = options?.search?.trim().toLowerCase() ?? "";
  let orderSql = "g.sort_order ASC, a.name COLLATE NOCASE ASC";
  if (q) {
    const like = `%${q}%`;
    const starts = `${q}%`;
    const wordStarts = `% ${q}%`;
    whereParts.push("(LOWER(a.name) LIKE ? OR LOWER(a.code) LIKE ? OR LOWER(g.name) LIKE ?)");
    params.push(like, like, like);
    // Rank: exact (0) -> starts-with (1) -> word-starts-with (2) -> contains (3)
    orderSql = `CASE
      WHEN LOWER(a.name) = ? THEN 0
      WHEN LOWER(a.name) LIKE ? THEN 1
      WHEN LOWER(a.name) LIKE ? THEN 2
      WHEN LOWER(a.name) LIKE ? THEN 3
      ELSE 4
    END ASC, LENGTH(a.name) ASC, a.name COLLATE NOCASE ASC`;
    params.push(q, starts, wordStarts, like);
  }
  const limitSql = options?.limit ? `LIMIT ?` : "";
  if (options?.limit) params.push(Math.max(1, Math.min(500, options.limit)));

  return sqlite
    .prepare(
      `
      SELECT
        a.id,
        a.code,
        a.name,
        g.code AS groupCode,
        g.name AS groupName,
        g.nature,
        a.is_party_ledger AS isPartyLedger,
        a.is_bank_account AS isBankAccount
      FROM accounts a
      INNER JOIN account_groups g ON g.id = a.group_id
      WHERE ${whereParts.join(" AND ")}
      ORDER BY ${orderSql}
      ${limitSql}
      `
    )
    .all(...params) as Array<{
    id: string;
    code: string;
    name: string;
    groupCode: string;
    groupName: string;
    nature: string;
    isPartyLedger: number;
    isBankAccount: number;
  }>;
}

/**
 * Evaluates non-blocking warnings (negative stock, credit limit, rate below cost, overdue party)
 * WITHOUT writing anything to the database, so the UI can show a confirmation dialog before posting.
 */
export function previewItemVoucherWarnings(
  db: AppDb,
  input: CreateItemVoucherInput
): VoucherWarning[] {
  if (input.lines.length === 0) return [];
  if (input.voucherType !== "sales" && input.voucherType !== "bill_of_supply") return [];

  const biz = db.select().from(businesses).where(eq(businesses.id, input.businessId)).get();
  const party = db
    .select()
    .from(parties)
    .where(and(eq(parties.id, input.partyId), eq(parties.businessId, input.businessId)))
    .get();
  if (!biz || !party) return [];

  const placeOfSupply = input.placeOfSupplyStateCode ?? party.stateCode ?? biz.stateCode;
  const isInterstate = isInterstateSupply(biz.stateCode, placeOfSupply);
  const isTaxExemptDoc =
    input.voucherType === "bill_of_supply" || biz.gstRegistrationType === "composition" || chargesNoGstOnSales(biz);

  const lineChecks: Array<{
    itemName: string;
    currentQtyMilli: number;
    qtyMilli: number;
    avgCostTenK: number;
    rateTenK: number;
  }> = [];

  const gstResults = input.lines.map((line) => {
    const itemRow = line.itemId
      ? db
          .select()
          .from(items)
          .where(and(eq(items.id, line.itemId), eq(items.businessId, input.businessId)))
          .get()
      : undefined;
    if (itemRow && itemRow.itemType === "goods") {
      lineChecks.push({
        itemName: itemRow.name,
        currentQtyMilli: itemRow.currentQtyMilli,
        qtyMilli: line.qtyMilli,
        avgCostTenK: itemRow.avgCostTenK,
        rateTenK: line.rateTenK,
      });
    }
    const taxability: Taxability = isTaxExemptDoc
      ? "exempt"
      : (line.taxability ?? (itemRow?.taxability as Taxability | undefined) ?? "taxable");
    return computeLineGst({
      qtyMilli: Math.max(0, line.qtyMilli),
      rateTenK: Math.max(0, line.rateTenK),
      discountPaise: Math.max(0, line.discountPaise ?? 0),
      gstRateBps: line.gstRateBps,
      cessRateBps: line.cessRateBps ?? 0,
      taxability,
      isTaxInclusive: Boolean(line.isTaxInclusive),
      isInterstate,
      isTaxExemptDocument: isTaxExemptDoc,
    });
  });

  const totals = computeInvoiceTotals(gstResults, input.applyRoundOff ?? true);
  return collectPartyAndLineWarnings(db, input.businessId, {
    voucherType: input.voucherType,
    voucherDate: input.voucherDate,
    party,
    grandTotalPaise: totals.grandTotalPaise,
    lineItemChecks: lineChecks,
  });
}

/**
 * Edits a posted voucher atomically in place (preserving its voucher number) while writing
 * a FULL before/after snapshot to `audit_logs` (`action: "alter"`).
 * Re-syncs stock timelines, COGS/Stock journals, and bill references cleanly.
 */
export function editPostedVoucher(
  db: AppDb,
  businessId: string,
  voucherId: string,
  input: {
    voucherDate: string;
    dueDate?: string | null;
    partyId?: string | null;
    placeOfSupplyStateCode?: string;
    isReverseCharge?: boolean;
    partyBillNo?: string | null;
    partyBillDate?: string | null;
    referenceVoucherId?: string | null;
    narration?: string | null;
    applyRoundOff?: boolean;
    reason?: string | null;
    actorName?: string;
    enforceDateGuard?: boolean;
    confirmUnusualDate?: boolean;
  /** "Yes, go negative": for a business whose negative-stock policy is Warn. */
  confirmNegativeStock?: boolean;
  /** "Yes, this bill is free of charge": for a bill whose total is zero. */
  confirmFreeOfCharge?: boolean;
    lines?: readonly VoucherLineInput[];
    cashBankAccountId?: string;
    counterAccountId?: string | null;
    amountPaise?: number;
    allocations?: readonly BillAllocationInput[];
    journalLines?: readonly JournalLineInput[];
    /** Left out: the bill keeps the custom fields, charges, formula and layout it was entered with. */
    customisation?: VoucherCustomisationInput | null;
    /** Stage 5: set when the user has confirmed selling a batch that is past its expiry date. */
    allowExpiredBatch?: boolean;
  }
) {
  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
    const existing = tdb
      .select()
      .from(vouchers)
      .where(and(eq(vouchers.id, voucherId), eq(vouchers.businessId, businessId)))
      .get();
    if (!existing) throw new NotFoundError("Voucher not found.");
    if (existing.status === "cancelled") {
      throw new ConflictError(`Cannot edit cancelled voucher ${existing.voucherNumber}.`);
    }

    assertValidIsoDate(input.voucherDate, "Voucher date");
    if (input.dueDate) assertValidIsoDate(input.dueDate, "Due date");
    assertVoucherDateAllowed(tdb, businessId, input.voucherDate, {
      enforceUnusualDate: input.enforceDateGuard,
      confirmUnusualDate: input.confirmUnusualDate,
    });
    assertPeriodOpen(tdb, businessId, existing.voucherDate);
    assertPeriodOpen(tdb, businessId, input.voucherDate);

    // Block editing if live receipts/notes are allocated against a bill created by this voucher
    const oldAllocs = tdb
      .select()
      .from(billAllocations)
      .where(eq(billAllocations.voucherId, voucherId))
      .all();
    const newRefIds = oldAllocs
      .filter((a) => a.allocationType === "new_ref" && a.billReferenceId)
      .map((a) => a.billReferenceId!);
    if (newRefIds.length > 0) {
      const liveAgainst = tdb
        .select({ voucherNumber: vouchers.voucherNumber, voucherId: billAllocations.voucherId })
        .from(billAllocations)
        .innerJoin(vouchers, eq(billAllocations.voucherId, vouchers.id))
        .where(
          and(
            inArray(billAllocations.billReferenceId, newRefIds),
            eq(billAllocations.allocationType, "against_ref"),
            eq(vouchers.status, "posted")
          )
        )
        .all()
        .filter((r) => r.voucherId !== voucherId);
      if (liveAgainst.length > 0) {
        const names = [...new Set(liveAgainst.map((r) => r.voucherNumber))].join(", ");
        throw new ConflictError(
          `Cannot edit ${existing.voucherNumber} because ${names} ${liveAgainst.length === 1 ? "is" : "are"} allocated to it.`
        );
      }
    }

    const oldLines = tdb
      .select()
      .from(voucherLines)
      .where(eq(voucherLines.voucherId, voucherId))
      .all();
    const oldJournal = tdb
      .select()
      .from(journalLines)
      .where(and(eq(journalLines.voucherId, voucherId), eq(journalLines.isReversal, 0)))
      .all();
    const oldMovs = tdb
      .select()
      .from(stockMovements)
      .where(eq(stockMovements.voucherId, voucherId))
      .all();

    const beforeSnapshot = {
      voucherNumber: existing.voucherNumber,
      voucherType: existing.voucherType,
      voucherDate: existing.voucherDate,
      partyId: existing.partyId,
      grandTotalPaise: existing.grandTotalPaise,
      narration: existing.narration,
      lines: oldLines,
      journalLines: oldJournal.map((j) => ({
        accountId: j.accountId,
        partyId: j.partyId,
        debitPaise: j.debitPaise,
        creditPaise: j.creditPaise,
      })),
    };

    const affectedItemIds = new Set<string>(oldMovs.map((m) => m.itemId));
    // A2: how low each item's stock had gone before this edit removes its old rows.
    const floorsBeforeEdit = new Map<string, number>([...affectedItemIds].map((id) => [id, stockFloorMilli(tdb, businessId, id)]));
    const now = new Date().toISOString();

    // Restore any against_ref bills settled by the old version of this voucher
    for (const a of oldAllocs) {
      if (a.allocationType === "against_ref" && a.billReferenceId) {
        const ref = tdb
          .select()
          .from(billReferences)
          .where(eq(billReferences.id, a.billReferenceId))
          .get();
        if (ref && ref.status !== "cancelled") {
          const nextSettled = Math.max(0, ref.settledAmountPaise - a.amountPaise);
          const nextStatus =
            nextSettled === 0 ? "open" : nextSettled >= ref.originalAmountPaise ? "settled" : "partial";
          tdb
            .update(billReferences)
            .set({ settledAmountPaise: nextSettled, status: nextStatus, updatedAt: now })
            .where(eq(billReferences.id, ref.id))
            .run();
        }
      }
    }

    // Clear old derived rows before replacing atomically inside this same transaction
    tdb.delete(billAllocations).where(eq(billAllocations.voucherId, voucherId)).run();
    tdb.delete(billReferences).where(eq(billReferences.voucherId, voucherId)).run();
    tdb.delete(stockMovements).where(eq(stockMovements.voucherId, voucherId)).run();
    tdb.delete(journalLines).where(eq(journalLines.voucherId, voucherId)).run();
    tdb.delete(voucherLines).where(eq(voucherLines.voucherId, voucherId)).run();

    // Build replacement using the existing type-specific logic via temp voucher creation?
    // Even cleaner & strictly atomic: recreate voucher contents directly reusing the exact same voucherId & voucherNumber.
    const vType = existing.voucherType as VoucherType;

    if (
      vType === "sales" ||
      vType === "bill_of_supply" ||
      vType === "purchase" ||
      vType === "credit_note" ||
      vType === "debit_note"
    ) {
      const customisation =
        input.customisation !== undefined && input.customisation !== null
          ? input.customisation
          : customisationFromStoredMeta(existing.metadataJson);
      if ((input.lines ?? []).length === 0) throw new ValidationError("Add at least one line item.");
      const linesInput = applyQtyFormula(input.lines ?? [], customisation.qtyFormula);
      // A ledger the bill already carries stays editable (an old bill opens and saves as it was entered); only a newly chosen ledger is checked.
      assertReturnAllowed(tdb, businessId, {
        voucherType: existing.voucherType,
        partyId: input.partyId !== undefined ? input.partyId : existing.partyId,
        referenceVoucherId: input.referenceVoucherId !== undefined ? input.referenceVoucherId : existing.referenceVoucherId,
        reason: input.narration !== undefined ? input.narration : existing.narration,
        lines: linesInput,
        exceptVoucherId: voucherId,
      });
      for (const l of linesInput) if (l.accountId && !oldLines.some((o) => o.accountId === l.accountId)) assertBillLineLedger(tdb, businessId, existing.voucherType, l.accountId);
      assertNoExpiredBatchSold(
        tdb,
        businessId,
        { voucherType: existing.voucherType, voucherDate: input.voucherDate ?? existing.voucherDate, lines: linesInput },
        Boolean(input.allowExpiredBatch)
      );
      {
        const f = getFeatureSwitches(tdb, businessId);
        assertStockDepth(tdb, businessId, { voucherType: existing.voucherType, voucherDate: input.voucherDate ?? existing.voucherDate, lines: linesInput, exceptVoucherId: voucherId }, { batchesOn: f.batches, godownsOn: f.godowns, allowExpired: Boolean(input.allowExpiredBatch), confirmNegativeStock: input.confirmNegativeStock });
      }
      const partyId = input.partyId ?? existing.partyId;
      if (!partyId) throw new ValidationError("Party is required.");
      const biz = tdb.select().from(businesses).where(eq(businesses.id, businessId)).get()!;
      const party = tdb
        .select()
        .from(parties)
        .where(and(eq(parties.id, partyId), eq(parties.businessId, businessId)))
        .get();
      if (!party) throw new NotFoundError("Party not found.");

      const placeOfSupply = input.placeOfSupplyStateCode ?? existing.placeOfSupplyStateCode ?? party.stateCode ?? biz.stateCode;
      const isInterstate = isInterstateSupply(biz.stateCode, placeOfSupply);
      const isTaxExemptDoc = vType === "bill_of_supply" || biz.gstRegistrationType === "composition" || ((vType === "sales" || vType === "credit_note") && chargesNoGstOnSales(biz));
      const isReverseCharge = (vType === "purchase" || vType === "debit_note") && Boolean(input.isReverseCharge ?? existing.isReverseCharge === 1);

      const computedLines = linesInput.map((line, idx) => {
        if (line.qtyMilli <= 0) throw new ValidationError(`Line ${idx + 1}: quantity must be greater than zero.`);
        if (line.rateTenK < 0) throw new ValidationError(`Line ${idx + 1}: rate cannot be negative.`);
        const itemRow = line.itemId
          ? tdb.select().from(items).where(and(eq(items.id, line.itemId), eq(items.businessId, businessId))).get()
          : undefined;
        assertBillLine(tdb, line, itemRow, idx + 1, { alreadyOnBill: oldLines.some((o) => o.itemId === line.itemId) });
        const taxability: Taxability = isTaxExemptDoc
          ? "exempt"
          : (line.taxability ?? (itemRow?.taxability as Taxability | undefined) ?? "taxable");
        const gst = computeLineGst({
          qtyMilli: line.qtyMilli,
          rateTenK: line.rateTenK,
          discountPaise: line.discountPaise ?? 0,
          gstRateBps: line.gstRateBps,
          cessRateBps: line.cessRateBps ?? 0,
          taxability,
          isTaxInclusive: Boolean(line.isTaxInclusive),
          isInterstate,
          isTaxExemptDocument: isTaxExemptDoc,
        });
        return { line, itemRow, taxability, gst };
      });

      const baseTotals = computeInvoiceTotals(computedLines.map((c) => c.gst), input.applyRoundOff ?? true);
      const { totals, headerTaxablePaise, chargeCalc } = computeChargesForVoucher(
        baseTotals,
        customisation.charges,
        isInterstate,
        isTaxExemptDoc,
        input.applyRoundOff ?? true
      );
      assertAmountInRange(totals.grandTotalPaise, "Voucher total");
      const partyBillTotalPaise = isReverseCharge
        ? totals.grandTotalPaise - (totals.cgstTotalPaise + totals.sgstTotalPaise + totals.igstTotalPaise + totals.cessTotalPaise)
        : totals.grandTotalPaise;
      const dueDate = input.dueDate ?? (party.creditDays > 0 ? addDaysIso(input.voucherDate, party.creditDays) : input.voucherDate);

      tdb
        .update(vouchers)
        .set({
          voucherDate: input.voucherDate,
          dueDate,
          partyId: party.id,
          placeOfSupplyStateCode: placeOfSupply,
          isInterstate: isInterstate ? 1 : 0,
          isReverseCharge: isReverseCharge ? 1 : 0,
          partyBillNo: input.partyBillNo !== undefined ? input.partyBillNo : existing.partyBillNo,
          partyBillDate: input.partyBillDate !== undefined ? input.partyBillDate : existing.partyBillDate,
          referenceVoucherId: input.referenceVoucherId !== undefined ? input.referenceVoucherId : existing.referenceVoucherId,
          subtotalPaise: totals.subtotalPaise,
          discountTotalPaise: totals.discountTotalPaise,
          taxableTotalPaise: headerTaxablePaise,
          cgstTotalPaise: totals.cgstTotalPaise,
          sgstTotalPaise: totals.sgstTotalPaise,
          igstTotalPaise: totals.igstTotalPaise,
          cessTotalPaise: totals.cessTotalPaise,
          roundOffPaise: totals.roundOffPaise,
          grandTotalPaise: isReverseCharge ? partyBillTotalPaise : totals.grandTotalPaise,
          metadataJson: buildVoucherMetaJson(customisation, chargeCalc.lines),
          customSearchText: buildVoucherSearchText(customisation, linesInput),
          narration: input.narration !== undefined ? input.narration : existing.narration,
          updatedBy: input.actorName ?? "Owner",
          updatedAt: now,
        })
        .where(eq(vouchers.id, voucherId))
        .run();

      const refVoucherId = input.referenceVoucherId !== undefined ? input.referenceVoucherId : existing.referenceVoucherId;

      for (let i = 0; i < computedLines.length; i++) {
        const { line, itemRow, taxability, gst } = computedLines[i]!;
        const lineId = newId("vln");
        const isGoods = itemRow?.itemType === "goods";
        tdb.insert(voucherLines).values({
          id: lineId,
          voucherId,
          lineNo: i + 1,
          itemId: line.itemId ?? null,
          accountId: line.accountId ?? null,
          description: line.description ?? itemRow?.name ?? null,
          hsnSac: line.hsnSac ?? itemRow?.hsnSac ?? null,
          qtyMilli: line.qtyMilli,
          unitId: line.unitId ?? itemRow?.baseUnitId ?? null,
          rateTenK: line.rateTenK,
          isTaxInclusive: line.isTaxInclusive ? 1 : 0,
          grossAmountPaise: gst.grossAmountPaise,
          discountPaise: gst.discountPaise,
          taxableValuePaise: gst.taxableValuePaise,
          taxability,
          gstRateBps: isTaxExemptDoc ? 0 : line.gstRateBps,
          cessRateBps: isTaxExemptDoc ? 0 : (line.cessRateBps ?? 0),
          cgstPaise: gst.cgstPaise,
          sgstPaise: gst.sgstPaise,
          igstPaise: gst.igstPaise,
          cessPaise: gst.cessPaise,
          lineTotalPaise: gst.lineTotalPaise,
          cogsPaise: 0,
          customValuesJson: serializeLineCustom(line.customValues, line.extras),
        }).run();

        if (isGoods && itemRow) {
          const isOutward = vType === "sales" || vType === "bill_of_supply" || vType === "debit_note";
          const movType = vType === "purchase" ? "purchase" : vType === "credit_note" ? "sales_return" : vType === "debit_note" ? "purchase_return" : "sale";
          const existingSameDate = tdb
            .select({ seq: stockMovements.movementSeq })
            .from(stockMovements)
            .where(and(eq(stockMovements.businessId, businessId), eq(stockMovements.itemId, itemRow.id), eq(stockMovements.movementDate, input.voucherDate)))
            .all();
          const nextSeq = existingSameDate.reduce((m, r) => Math.max(m, r.seq), 0) + 1;

          let movUnitRate = 0;
          let movValue = gst.taxableValuePaise;
          if (movType === "purchase" || movType === "purchase_return") {
            movUnitRate = line.rateTenK;
          } else if (movType === "sales_return") {
            movValue = 0;
            if (refVoucherId) {
              const origSale = tdb.select().from(stockMovements).where(and(eq(stockMovements.businessId, businessId), eq(stockMovements.voucherId, refVoucherId), eq(stockMovements.itemId, itemRow.id), eq(stockMovements.movementType, "sale"), eq(stockMovements.isReversed, 0))).get();
              if (origSale) {
                movUnitRate = origSale.unitRateTenK > 0 ? origSale.unitRateTenK : (Math.abs(origSale.qtyMilli) > 0 ? roundHalfUpDiv(BigInt(origSale.cogsPaise) * 100000n, BigInt(Math.abs(origSale.qtyMilli))) : 0);
              }
            }
          }

          tdb.insert(stockMovements).values({
            id: newId("smv"),
            businessId,
            itemId: itemRow.id,
            voucherId,
            voucherLineId: lineId,
            movementType: movType,
            movementDate: input.voucherDate,
            movementSeq: nextSeq,
            qtyMilli: (isOutward ? -1 : 1) * (line.qtyMilli + (line.extras?.freeQtyMilli ?? 0)),
            unitRateTenK: movUnitRate,
            valuePaise: movValue,
            runningQtyMilli: 0,
            runningValuePaise: 0,
            runningAvgCostTenK: 0,
            cogsPaise: 0,
            isReversed: 0,
            isDemo: existing.isDemo,
            createdAt: now,
          }).run();
          affectedItemIds.add(itemRow.id);
        }
      }

      const editMinDate = existing.voucherDate < input.voucherDate ? existing.voucherDate : input.voucherDate;
      const editChangedByItem = new Map<string, string[]>();
      for (const itemId of affectedItemIds) {
        const recalc = recalculateAndPersistItemStock(tdb, businessId, itemId, {
          fromDate: editMinDate,
          confirmNegativeStock: input.confirmNegativeStock,
          priorFloorMilli: floorsBeforeEdit.get(itemId),
        });
        editChangedByItem.set(
          itemId,
          recalc.changedVoucherIds.filter((id) => id !== voucherId)
        );
      }

      const thisMovs = tdb.select().from(stockMovements).where(and(eq(stockMovements.voucherId, voucherId), eq(stockMovements.isReversed, 0))).all();
      const totalCogsPaise = thisMovs.filter((m) => m.movementType === "sale").reduce((s, m) => s + m.cogsPaise, 0);
      const totalReturnVal = thisMovs.filter((m) => m.movementType === "sales_return").reduce((s, m) => s + m.valuePaise, 0);

      const jl: JournalLineInput[] = [];
      const roundOffAcc = getAccountByCode(tdb, businessId, "ROUND_OFF");
      const cogsAcc = getAccountByCode(tdb, businessId, "COGS");
      const stockAcc = getAccountByCode(tdb, businessId, "STOCK");

      if (vType === "sales" || vType === "bill_of_supply") {
        const salesAcc = getAccountByCode(tdb, businessId, isTaxExemptDoc ? "SALES_EXEMPT" : "SALES_TAXABLE");
        jl.push({ accountId: party.accountId, partyId: party.id, debitPaise: totals.grandTotalPaise, creditPaise: 0 });
        const byAcc = new Map<string, number>();
        for (const c of computedLines) {
          if (c.gst.taxableValuePaise <= 0) continue;
          const accId = c.line.accountId ?? salesAcc.id;
          byAcc.set(accId, (byAcc.get(accId) ?? 0) + c.gst.taxableValuePaise);
        }
        for (const [accountId, amountPaise] of byAcc) jl.push({ accountId, debitPaise: 0, creditPaise: amountPaise });
        if (totals.cgstTotalPaise > 0) jl.push({ accountId: getAccountByCode(tdb, businessId, "GST_OUT_CGST").id, debitPaise: 0, creditPaise: totals.cgstTotalPaise });
        if (totals.sgstTotalPaise > 0) jl.push({ accountId: getAccountByCode(tdb, businessId, "GST_OUT_SGST").id, debitPaise: 0, creditPaise: totals.sgstTotalPaise });
        if (totals.igstTotalPaise > 0) jl.push({ accountId: getAccountByCode(tdb, businessId, "GST_OUT_IGST").id, debitPaise: 0, creditPaise: totals.igstTotalPaise });
        if (totals.cessTotalPaise > 0) jl.push({ accountId: getAccountByCode(tdb, businessId, "GST_OUT_CESS").id, debitPaise: 0, creditPaise: totals.cessTotalPaise });
        if (totals.roundOffPaise > 0) jl.push({ accountId: roundOffAcc.id, debitPaise: 0, creditPaise: totals.roundOffPaise });
        else if (totals.roundOffPaise < 0) jl.push({ accountId: roundOffAcc.id, debitPaise: -totals.roundOffPaise, creditPaise: 0 });
        if (totalCogsPaise > 0) {
          jl.push({ accountId: cogsAcc.id, debitPaise: totalCogsPaise, creditPaise: 0 });
          jl.push({ accountId: stockAcc.id, debitPaise: 0, creditPaise: totalCogsPaise });
        }
      } else if (vType === "purchase") {
        const purchAcc = getAccountByCode(tdb, businessId, isTaxExemptDoc ? "PURCHASE_EXEMPT" : "PURCHASE_TAXABLE");
        let goodsTaxable = 0;
        const nonGoods = new Map<string, number>();
        for (const c of computedLines) {
          if (c.gst.taxableValuePaise <= 0) continue;
          if (c.itemRow?.itemType === "goods") goodsTaxable += c.gst.taxableValuePaise;
          else {
            const accId = c.line.accountId ?? purchAcc.id;
            nonGoods.set(accId, (nonGoods.get(accId) ?? 0) + c.gst.taxableValuePaise);
          }
        }
        if (goodsTaxable > 0) jl.push({ accountId: stockAcc.id, debitPaise: goodsTaxable, creditPaise: 0 });
        for (const [accountId, amountPaise] of nonGoods) jl.push({ accountId, debitPaise: amountPaise, creditPaise: 0 });
        if (totals.cgstTotalPaise > 0) {
          jl.push({ accountId: getAccountByCode(tdb, businessId, "GST_IN_CGST").id, debitPaise: totals.cgstTotalPaise, creditPaise: 0 });
          if (isReverseCharge) jl.push({ accountId: getAccountByCode(tdb, businessId, "GST_OUT_CGST").id, debitPaise: 0, creditPaise: totals.cgstTotalPaise });
        }
        if (totals.sgstTotalPaise > 0) {
          jl.push({ accountId: getAccountByCode(tdb, businessId, "GST_IN_SGST").id, debitPaise: totals.sgstTotalPaise, creditPaise: 0 });
          if (isReverseCharge) jl.push({ accountId: getAccountByCode(tdb, businessId, "GST_OUT_SGST").id, debitPaise: 0, creditPaise: totals.sgstTotalPaise });
        }
        if (totals.igstTotalPaise > 0) {
          jl.push({ accountId: getAccountByCode(tdb, businessId, "GST_IN_IGST").id, debitPaise: totals.igstTotalPaise, creditPaise: 0 });
          if (isReverseCharge) jl.push({ accountId: getAccountByCode(tdb, businessId, "GST_OUT_IGST").id, debitPaise: 0, creditPaise: totals.igstTotalPaise });
        }
        if (totals.cessTotalPaise > 0) {
          jl.push({ accountId: getAccountByCode(tdb, businessId, "GST_IN_CESS").id, debitPaise: totals.cessTotalPaise, creditPaise: 0 });
          if (isReverseCharge) jl.push({ accountId: getAccountByCode(tdb, businessId, "GST_OUT_CESS").id, debitPaise: 0, creditPaise: totals.cessTotalPaise });
        }
        if (totals.roundOffPaise > 0) jl.push({ accountId: roundOffAcc.id, debitPaise: totals.roundOffPaise, creditPaise: 0 });
        else if (totals.roundOffPaise < 0) jl.push({ accountId: roundOffAcc.id, debitPaise: 0, creditPaise: -totals.roundOffPaise });
        jl.push({ accountId: party.accountId, partyId: party.id, debitPaise: 0, creditPaise: partyBillTotalPaise });
      } else if (vType === "credit_note") {
        jl.push({ accountId: getAccountByCode(tdb, businessId, "SALES_RETURN").id, debitPaise: totals.taxableTotalPaise, creditPaise: 0 });
        if (totals.cgstTotalPaise > 0) jl.push({ accountId: getAccountByCode(tdb, businessId, "GST_OUT_CGST").id, debitPaise: totals.cgstTotalPaise, creditPaise: 0 });
        if (totals.sgstTotalPaise > 0) jl.push({ accountId: getAccountByCode(tdb, businessId, "GST_OUT_SGST").id, debitPaise: totals.sgstTotalPaise, creditPaise: 0 });
        if (totals.igstTotalPaise > 0) jl.push({ accountId: getAccountByCode(tdb, businessId, "GST_OUT_IGST").id, debitPaise: totals.igstTotalPaise, creditPaise: 0 });
        if (totals.cessTotalPaise > 0) jl.push({ accountId: getAccountByCode(tdb, businessId, "GST_OUT_CESS").id, debitPaise: totals.cessTotalPaise, creditPaise: 0 });
        if (totals.roundOffPaise > 0) jl.push({ accountId: roundOffAcc.id, debitPaise: totals.roundOffPaise, creditPaise: 0 });
        else if (totals.roundOffPaise < 0) jl.push({ accountId: roundOffAcc.id, debitPaise: 0, creditPaise: -totals.roundOffPaise });
        jl.push({ accountId: party.accountId, partyId: party.id, debitPaise: 0, creditPaise: totals.grandTotalPaise });
        if (totalReturnVal > 0) {
          jl.push({ accountId: stockAcc.id, debitPaise: totalReturnVal, creditPaise: 0 });
          jl.push({ accountId: cogsAcc.id, debitPaise: 0, creditPaise: totalReturnVal });
        }
      } else if (vType === "debit_note") {
        const purchRet = getAccountByCode(tdb, businessId, "PURCHASE_RETURN");
        jl.push({ accountId: party.accountId, partyId: party.id, debitPaise: totals.grandTotalPaise, creditPaise: 0 });
        let goodsRet = 0;
        const nonGoods = new Map<string, number>();
        for (const c of computedLines) {
          if (c.gst.taxableValuePaise <= 0) continue;
          if (c.itemRow?.itemType === "goods") goodsRet += c.gst.taxableValuePaise;
          else {
            const accId = c.line.accountId ?? purchRet.id;
            nonGoods.set(accId, (nonGoods.get(accId) ?? 0) + c.gst.taxableValuePaise);
          }
        }
        if (goodsRet > 0) jl.push({ accountId: stockAcc.id, debitPaise: 0, creditPaise: goodsRet });
        for (const [accountId, amountPaise] of nonGoods) jl.push({ accountId, debitPaise: 0, creditPaise: amountPaise });
        if (totals.cgstTotalPaise > 0) jl.push({ accountId: getAccountByCode(tdb, businessId, "GST_IN_CGST").id, debitPaise: 0, creditPaise: totals.cgstTotalPaise });
        if (totals.sgstTotalPaise > 0) jl.push({ accountId: getAccountByCode(tdb, businessId, "GST_IN_SGST").id, debitPaise: 0, creditPaise: totals.sgstTotalPaise });
        if (totals.igstTotalPaise > 0) jl.push({ accountId: getAccountByCode(tdb, businessId, "GST_IN_IGST").id, debitPaise: 0, creditPaise: totals.igstTotalPaise });
        if (totals.cessTotalPaise > 0) jl.push({ accountId: getAccountByCode(tdb, businessId, "GST_IN_CESS").id, debitPaise: 0, creditPaise: totals.cessTotalPaise });
        if (totals.roundOffPaise > 0) jl.push({ accountId: roundOffAcc.id, debitPaise: 0, creditPaise: totals.roundOffPaise });
        else if (totals.roundOffPaise < 0) jl.push({ accountId: roundOffAcc.id, debitPaise: -totals.roundOffPaise, creditPaise: 0 });
      }

      jl.push(...buildChargeJournalLines(vType, chargeCalc.lines));
      {
        const dr = jl.reduce((sum, j) => sum + j.debitPaise, 0);
        const cr = jl.reduce((sum, j) => sum + j.creditPaise, 0);
        if (dr !== cr) {
          throw new ValidationError("This bill does not balance. Check the charges and try again.");
        }
      }

      for (const j of jl) {
        tdb.insert(journalLines).values({
          id: newId("jnl"),
          businessId,
          voucherId,
          accountId: j.accountId,
          partyId: j.partyId ?? null,
          lineDate: input.voucherDate,
          debitPaise: j.debitPaise,
          creditPaise: j.creditPaise,
          narration: input.narration ?? `${vType.replace("_", " ")} ${existing.voucherNumber}`,
          isReversal: 0,
          createdAt: now,
        }).run();
      }

      for (const itemId of affectedItemIds) {
        syncStockJournalLinesForItem(tdb, businessId, itemId, editChangedByItem.get(itemId) ?? []);
      }

      if (vType === "sales" || vType === "bill_of_supply" || vType === "purchase") {
        const refAmt = vType === "purchase" ? partyBillTotalPaise : totals.grandTotalPaise;
        if (refAmt > 0) {
          const brefId = newId("bref");
          tdb.insert(billReferences).values({
            id: brefId,
            businessId,
            partyId: party.id,
            voucherId,
            refNumber: input.partyBillNo?.trim() || existing.voucherNumber,
            refDate: input.voucherDate,
            dueDate,
            direction: vType === "purchase" ? "payable" : "receivable",
            originalAmountPaise: refAmt,
            settledAmountPaise: 0,
            status: "open",
            isOpening: 0,
            isDemo: existing.isDemo,
            createdAt: now,
            updatedAt: now,
          }).run();
          tdb.insert(billAllocations).values({
            id: newId("bal"),
            businessId,
            voucherId,
            partyId: party.id,
            billReferenceId: brefId,
            allocationType: "new_ref",
            amountPaise: refAmt,
            direction: vType === "purchase" ? "cr" : "dr",
            createdAt: now,
          }).run();
        }
      } else {
        const noteDir = vType === "credit_note" ? "cr" : "dr";
        const targetDir = vType === "credit_note" ? "receivable" : "payable";
        let rem = totals.grandTotalPaise;
        if (refVoucherId && rem > 0) {
          const tref = tdb.select().from(billReferences).where(and(eq(billReferences.businessId, businessId), eq(billReferences.partyId, party.id), eq(billReferences.voucherId, refVoucherId), eq(billReferences.direction, targetDir), inArray(billReferences.status, ["open", "partial"]))).get();
          if (tref) {
            const allocAmt = Math.min(rem, tref.originalAmountPaise - tref.settledAmountPaise);
            if (allocAmt > 0) {
              const ns = tref.settledAmountPaise + allocAmt;
              tdb.update(billReferences).set({ settledAmountPaise: ns, status: ns >= tref.originalAmountPaise ? "settled" : "partial", updatedAt: now }).where(eq(billReferences.id, tref.id)).run();
              tdb.insert(billAllocations).values({ id: newId("bal"), businessId, voucherId, partyId: party.id, billReferenceId: tref.id, allocationType: "against_ref", amountPaise: allocAmt, direction: noteDir, createdAt: now }).run();
              rem -= allocAmt;
            }
          }
        }
        if (rem > 0) {
          tdb.insert(billAllocations).values({ id: newId("bal"), businessId, voucherId, partyId: party.id, billReferenceId: null, allocationType: "on_account", amountPaise: rem, direction: noteDir, createdAt: now }).run();
        }
      }
    } else if (vType === "journal" || vType === "contra") {
      // A4: an edited journal or contra passes the same checks as a new one.
      const jLines = checkManualJournalLines(tdb, businessId, vType, input.journalLines ?? []);
      const kept = tdb.select({ type: billAllocations.allocationType }).from(billAllocations).where(eq(billAllocations.voucherId, voucherId)).all();
      if (kept.some((k) => k.type === "against_ref" || k.type === "new_ref")) {
        throw new ValidationError("This journal settles or raises a bill, so it cannot be edited. Cancel it and enter it again.");
      }
      tdb.delete(billAllocations).where(eq(billAllocations.voucherId, voucherId)).run();
      const sumDr = jLines.reduce((s, l) => s + l.debitPaise, 0);
      const sumCr = jLines.reduce((s, l) => s + l.creditPaise, 0);
      if (jLines.length < 2 || sumDr <= 0 || sumDr !== sumCr) {
        throw new ValidationError("Journal entry must have at least two lines and equal debits and credits.");
      }
      tdb
        .update(vouchers)
        .set({
          voucherDate: input.voucherDate,
          subtotalPaise: sumDr,
          taxableTotalPaise: sumDr,
          grandTotalPaise: sumDr,
          narration: input.narration !== undefined ? input.narration : existing.narration,
          updatedBy: input.actorName ?? "Owner",
          updatedAt: now,
        })
        .where(eq(vouchers.id, voucherId))
        .run();
      for (const l of jLines) {
        tdb.insert(journalLines).values({
          id: newId("jnl"),
          businessId,
          voucherId,
          accountId: l.accountId,
          partyId: l.partyId ?? null,
          lineDate: input.voucherDate,
          debitPaise: l.debitPaise,
          creditPaise: l.creditPaise,
          narration: l.narration ?? input.narration ?? existing.narration,
          isReversal: 0,
          createdAt: now,
        }).run();
      }
      recordJournalPartyChoices(tdb, businessId, { id: voucherId, voucherNumber: existing.voucherNumber, voucherDate: input.voucherDate }, jLines);
    } else if (vType === "receipt" || vType === "payment") {
      const amt = input.amountPaise ?? existing.grandTotalPaise;
      if (!input.cashBankAccountId || amt <= 0) throw new ValidationError("Cash/Bank account and positive amount are required.");
      const partyId = input.partyId !== undefined ? input.partyId : existing.partyId;
      let counterAccId = input.counterAccountId ?? null;
      if (partyId) {
        const p = tdb.select().from(parties).where(and(eq(parties.id, partyId), eq(parties.businessId, businessId))).get();
        if (!p) throw new NotFoundError("Party not found.");
        counterAccId = p.accountId;
      } else if (!counterAccId) {
        throw new ValidationError("Select either a party or a ledger account.");
      }
      tdb
        .update(vouchers)
        .set({
          voucherDate: input.voucherDate,
          partyId,
          subtotalPaise: amt,
          taxableTotalPaise: amt,
          grandTotalPaise: amt,
          narration: input.narration !== undefined ? input.narration : existing.narration,
          updatedBy: input.actorName ?? "Owner",
          updatedAt: now,
        })
        .where(eq(vouchers.id, voucherId))
        .run();
      const pair =
        vType === "receipt"
          ? [
              { accountId: input.cashBankAccountId, partyId: null, debitPaise: amt, creditPaise: 0 },
              { accountId: counterAccId, partyId, debitPaise: 0, creditPaise: amt },
            ]
          : [
              { accountId: counterAccId, partyId, debitPaise: amt, creditPaise: 0 },
              { accountId: input.cashBankAccountId, partyId: null, debitPaise: 0, creditPaise: amt },
            ];
      for (const l of pair) {
        tdb.insert(journalLines).values({
          id: newId("jnl"),
          businessId,
          voucherId,
          accountId: l.accountId,
          partyId: l.partyId,
          lineDate: input.voucherDate,
          debitPaise: l.debitPaise,
          creditPaise: l.creditPaise,
          narration: input.narration ?? existing.narration,
          isReversal: 0,
          createdAt: now,
        }).run();
      }
      if (partyId) {
        const expectedDir: "receivable" | "payable" = vType === "receipt" ? "receivable" : "payable";
        let allocSum = 0;
        for (const alloc of input.allocations ?? []) {
          if (alloc.amountPaise <= 0) continue;
          allocSum += alloc.amountPaise;
          if (alloc.allocationType === "against_ref" && alloc.billReferenceId) {
            const ref = tdb.select().from(billReferences).where(eq(billReferences.id, alloc.billReferenceId)).get();
            if (!ref) throw new NotFoundError("Referenced bill not found.");
            if (ref.direction !== expectedDir) {
              throw new ValidationError(
                vType === "receipt"
                  ? `A receipt can only settle a receivable bill. "${ref.refNumber}" is a payable bill.`
                  : `A payment can only settle a payable bill. "${ref.refNumber}" is a receivable bill.`
              );
            }
            const rem = ref.originalAmountPaise - ref.settledAmountPaise;
            if (alloc.amountPaise > rem) throw new ValidationError(`Allocation exceeds pending balance on bill ${ref.refNumber}.`);
            const ns = ref.settledAmountPaise + alloc.amountPaise;
            tdb.update(billReferences).set({ settledAmountPaise: ns, status: ns >= ref.originalAmountPaise ? "settled" : "partial", updatedAt: now }).where(eq(billReferences.id, ref.id)).run();
            tdb.insert(billAllocations).values({ id: newId("bal"), businessId, voucherId, partyId, billReferenceId: ref.id, allocationType: "against_ref", amountPaise: alloc.amountPaise, direction: vType === "receipt" ? "cr" : "dr", createdAt: now }).run();
          } else {
            tdb.insert(billAllocations).values({ id: newId("bal"), businessId, voucherId, partyId, billReferenceId: null, allocationType: alloc.allocationType, amountPaise: alloc.amountPaise, direction: vType === "receipt" ? "cr" : "dr", createdAt: now }).run();
          }
        }
        if (allocSum > amt) {
          throw new ValidationError("Bill allocations cannot exceed total voucher amount.");
        }
        const remainder = amt - allocSum;
        if (remainder > 0) {
          tdb.insert(billAllocations).values({ id: newId("bal"), businessId, voucherId, partyId, billReferenceId: null, allocationType: "on_account", amountPaise: remainder, direction: vType === "receipt" ? "cr" : "dr", createdAt: now }).run();
        }
      }
    }

    const updated = tdb.select().from(vouchers).where(eq(vouchers.id, voucherId)).get()!;
    const afterLines = tdb.select().from(voucherLines).where(eq(voucherLines.voucherId, voucherId)).all();
    const afterJournal = tdb.select().from(journalLines).where(and(eq(journalLines.voucherId, voucherId), eq(journalLines.isReversal, 0))).all();

    writeAuditLog(tdb, {
      businessId,
      entityType: "voucher",
      entityId: voucherId,
      action: "alter",
      actorName: input.actorName ?? "Owner",
      reason: input.reason ?? "Edited voucher",
      oldValue: beforeSnapshot,
      newValue: {
        voucherNumber: updated.voucherNumber,
        voucherType: updated.voucherType,
        voucherDate: updated.voucherDate,
        partyId: updated.partyId,
        grandTotalPaise: updated.grandTotalPaise,
        narration: updated.narration,
        lines: afterLines,
        journalLines: afterJournal.map((j) => ({
          accountId: j.accountId,
          partyId: j.partyId,
          debitPaise: j.debitPaise,
          creditPaise: j.creditPaise,
        })),
      },
    });

    return updated;
  });
}

export function getMonthSalesAndPurchases(
  db: AppDb,
  businessId: string,
  yearMonth: string // "YYYY-MM"
): { monthSalesPaise: number; monthPurchasesPaise: number; overdueCustomerCount: number } {
  const sqlite = (db as unknown as { $client: import("better-sqlite3").Database }).$client;
  const from = `${yearMonth}-01`;
  const to = `${yearMonth}-31`;

  const row = sqlite
    .prepare(
      `
      SELECT
        COALESCE(SUM(CASE
          WHEN voucher_type IN ('sales', 'bill_of_supply') THEN grand_total_paise
          WHEN voucher_type = 'credit_note' THEN -grand_total_paise
          ELSE 0
        END), 0) AS month_sales,
        COALESCE(SUM(CASE
          WHEN voucher_type = 'purchase' THEN grand_total_paise
          WHEN voucher_type = 'debit_note' THEN -grand_total_paise
          ELSE 0
        END), 0) AS month_purchases
      FROM vouchers
      WHERE business_id = ? AND status = 'posted' AND voucher_date >= ? AND voucher_date <= ?
      `
    )
    .get(businessId, from, to) as { month_sales: number; month_purchases: number };

  const today = getTodayIST();
  const overdueRow = sqlite
    .prepare(
      `
      SELECT COUNT(DISTINCT party_id) AS cnt
      FROM bill_references
      WHERE business_id = ? AND direction = 'receivable' AND status IN ('open', 'partial') AND due_date < ?
      `
    )
    .get(businessId, today) as { cnt: number };

  return {
    monthSalesPaise: Number(row?.month_sales ?? 0),
    monthPurchasesPaise: Number(row?.month_purchases ?? 0),
    overdueCustomerCount: Number(overdueRow?.cnt ?? 0),
  };
}
