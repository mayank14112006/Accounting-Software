import { and, asc, desc, eq, gte, inArray, lte, ne } from "drizzle-orm";
import type { AppDb } from "@/db/index.ts";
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
import { items, stockMovements } from "@/db/schema/inventory.ts";
import {
  allocateNextVoucherNumber,
  assertPeriodOpen,
  cancelVoucher,
  getAccountByCode,
  getAccountLedger,
  newId,
  postJournalVoucher,
  recalculateAndPersistItemStock,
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
  ConflictError,
  DuplicateError,
  NotFoundError,
  ValidationError,
} from "../accounting/errors.ts";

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
  lines: readonly VoucherLineInput[];
}

export interface CreatePaymentReceiptInput {
  businessId: string;
  voucherType: "receipt" | "payment";
  voucherDate: string;
  voucherNumber?: string;
  cashBankAccountId: string;
  counterAccountId?: string | null;
  partyId?: string | null;
  amountPaise: number;
  narration?: string | null;
  allocations?: readonly BillAllocationInput[];
  idempotencyKey?: string | null;
  actorName?: string;
  isDemo?: boolean;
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

  const ledger = getAccountLedger(db, { businessId, accountId: params.party.accountId });
  const currentDr = toSignedDrMinusCr(ledger.closingBalancePaise, ledger.closingBalanceSide);
  if (params.party.creditLimitPaise > 0 && currentDr + params.grandTotalPaise > params.party.creditLimitPaise) {
    warnings.push({
      code: "CREDIT_LIMIT",
      message: `${params.party.name} will exceed their credit limit.`,
    });
  }

  const overdueBills = db
    .select()
    .from(billReferences)
    .where(
      and(
        eq(billReferences.businessId, businessId),
        eq(billReferences.partyId, params.party.id),
        eq(billReferences.direction, "receivable"),
        inArray(billReferences.status, ["open", "partial"])
      )
    )
    .all()
    .filter((b) => b.dueDate < params.voucherDate);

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
    if (!party) throw new NotFoundError("Party not found");

    const placeOfSupply = input.placeOfSupplyStateCode ?? party.stateCode ?? biz.stateCode;
    const isInterstate = isInterstateSupply(biz.stateCode, placeOfSupply);
    const isTaxExemptDoc =
      input.voucherType === "bill_of_supply" || biz.gstRegistrationType === "composition";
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
        fy.id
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
    }

    // Compute per-line GST using Phase 1 integer engine
    const computedLines = input.lines.map((line, idx) => {
      if (line.qtyMilli <= 0) {
        throw new ValidationError(`Line ${idx + 1}: quantity must be greater than zero.`);
      }
      if (line.rateTenK < 0) {
        throw new ValidationError(`Line ${idx + 1}: rate cannot be negative.`);
      }

      const itemRow = line.itemId
        ? tdb
            .select()
            .from(items)
            .where(and(eq(items.id, line.itemId), eq(items.businessId, input.businessId)))
            .get()
        : undefined;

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

    const totals = computeInvoiceTotals(
      computedLines.map((c) => c.gst),
      input.applyRoundOff ?? true
    );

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
          qtyMilli: c.line.qtyMilli,
          avgCostTenK: c.itemRow!.avgCostTenK,
          rateTenK: c.line.rateTenK,
        })),
    });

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
        referenceVoucherId: input.referenceVoucherId ?? null,
        subtotalPaise: totals.subtotalPaise,
        discountTotalPaise: totals.discountTotalPaise,
        taxableTotalPaise: totals.taxableTotalPaise,
        cgstTotalPaise: totals.cgstTotalPaise,
        sgstTotalPaise: totals.sgstTotalPaise,
        igstTotalPaise: totals.igstTotalPaise,
        cessTotalPaise: totals.cessTotalPaise,
        roundOffPaise: totals.roundOffPaise,
        grandTotalPaise: isReverseCharge ? partyBillTotalPaise : totals.grandTotalPaise,
        status: "posted",
        narration: input.narration ?? null,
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
            qtyMilli: isOutward ? -line.qtyMilli : line.qtyMilli,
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

    // Recalculate stock for all touched items deterministically
    for (const itemId of affectedItemIds) {
      recalculateAndPersistItemStock(tdb, input.businessId, itemId);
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
      jl.push({ accountId: salesAcc.id, debitPaise: 0, creditPaise: totals.taxableTotalPaise });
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

    // Sync COGS / Stock-in-Hand journal lines for any OTHER vouchers affected by a back-dated purchase/return
    for (const itemId of affectedItemIds) {
      syncStockJournalLinesForItem(tdb, input.businessId, itemId);
    }

    // Create Tally-style Bill Reference (new_ref) for Sales / BOS / Purchase
    if (
      input.voucherType === "sales" ||
      input.voucherType === "bill_of_supply" ||
      input.voucherType === "purchase"
    ) {
      const refAmount = input.voucherType === "purchase" ? partyBillTotalPaise : totals.grandTotalPaise;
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
      partyId,
      narration: input.narration,
      idempotencyKey: input.idempotencyKey,
      actorName: input.actorName,
      isDemo: input.isDemo,
      lines,
    });

    // Apply Tally-style bill-wise allocations when linked to a party
    const allocations = input.allocations ?? [];
    if (partyId && allocations.length > 0) {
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
    }

    return voucher;
  });
}

/**
 * Cancels a voucher and cleanly reverses linked bill-reference settlements as well.
 * Blocks cancelling an invoice/bill that has live receipts or notes allocated against it
 * unless `detachAllocations` is true (in which case those allocations move to on-account).
 */
export function cancelVoucherWithSettlements(
  db: AppDb,
  input: {
    businessId: string;
    voucherId: string;
    reason?: string;
    actorName?: string;
    detachAllocations?: boolean;
  }
) {
  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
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
          const names = [...new Set(liveAgainstAllocs.map((a) => a.voucherNumber))].join(", ");
          throw new ConflictError(
            `Cannot cancel this voucher because ${names} are allocated to it. Move them to on-account to cancel, or cancel them first.`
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
  asOfDate = getTodayIST()
): OpenBillRow[] {
  return db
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
  }
) {
  const rows = db
    .select({
      voucher: vouchers,
      partyName: parties.name,
    })
    .from(vouchers)
    .leftJoin(parties, eq(vouchers.partyId, parties.id))
    .where(eq(vouchers.businessId, businessId))
    .orderBy(desc(vouchers.voucherDate), desc(vouchers.createdAt))
    .all();

  const q = filters?.search?.trim().toLowerCase() ?? "";

  return rows
    .filter(({ voucher, partyName }) => {
      if (filters?.types && filters.types.length > 0 && !filters.types.includes(voucher.voucherType as VoucherType)) {
        return false;
      }
      if (filters?.status && voucher.status !== filters.status) return false;
      if (filters?.fromDate && voucher.voucherDate < filters.fromDate) return false;
      if (filters?.toDate && voucher.voucherDate > filters.toDate) return false;
      if (q) {
        const hay = `${voucher.voucherNumber} ${partyName ?? ""} ${voucher.narration ?? ""} ${voucher.partyBillNo ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .map(({ voucher, partyName }) => ({
      ...voucher,
      partyName: partyName ?? null,
    }));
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
    .select()
    .from(voucherLines)
    .where(eq(voucherLines.voucherId, voucher.id))
    .orderBy(asc(voucherLines.lineNo))
    .all();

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

export function listAccountsForPicker(db: AppDb, businessId: string) {
  return db
    .select({
      id: accounts.id,
      code: accounts.code,
      name: accounts.name,
      groupCode: accountGroups.code,
      groupName: accountGroups.name,
      nature: accountGroups.nature,
      isPartyLedger: accounts.isPartyLedger,
      isBankAccount: accounts.isBankAccount,
    })
    .from(accounts)
    .innerJoin(accountGroups, eq(accounts.groupId, accountGroups.id))
    .where(and(eq(accounts.businessId, businessId), eq(accounts.isActive, 1)))
    .orderBy(asc(accountGroups.sortOrder), asc(accounts.name))
    .all();
}

export function getMonthSalesAndPurchases(
  db: AppDb,
  businessId: string,
  yearMonth: string // "YYYY-MM"
): { monthSalesPaise: number; monthPurchasesPaise: number; overdueCustomerCount: number } {
  const from = `${yearMonth}-01`;
  const to = `${yearMonth}-31`;

  const monthRows = db
    .select({
      voucherType: vouchers.voucherType,
      grandTotalPaise: vouchers.grandTotalPaise,
      status: vouchers.status,
    })
    .from(vouchers)
    .where(
      and(
        eq(vouchers.businessId, businessId),
        gte(vouchers.voucherDate, from),
        lte(vouchers.voucherDate, to),
        eq(vouchers.status, "posted")
      )
    )
    .all();

  let monthSalesPaise = 0;
  let monthPurchasesPaise = 0;
  for (const r of monthRows) {
    if (r.voucherType === "sales" || r.voucherType === "bill_of_supply") {
      monthSalesPaise += r.grandTotalPaise;
    } else if (r.voucherType === "credit_note") {
      monthSalesPaise -= r.grandTotalPaise;
    } else if (r.voucherType === "purchase") {
      monthPurchasesPaise += r.grandTotalPaise;
    } else if (r.voucherType === "debit_note") {
      monthPurchasesPaise -= r.grandTotalPaise;
    }
  }

  const today = getTodayIST();
  const overduePartyIds = new Set(
    db
      .select({ partyId: billReferences.partyId, dueDate: billReferences.dueDate })
      .from(billReferences)
      .where(
        and(
          eq(billReferences.businessId, businessId),
          eq(billReferences.direction, "receivable"),
          inArray(billReferences.status, ["open", "partial"])
        )
      )
      .all()
      .filter((b) => b.dueDate < today)
      .map((b) => b.partyId)
  );

  return {
    monthSalesPaise,
    monthPurchasesPaise,
    overdueCustomerCount: overduePartyIds.size,
  };
}
