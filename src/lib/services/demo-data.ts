import { and, eq, inArray } from "drizzle-orm";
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
import { items, stockAdjustments, stockMovements } from "@/db/schema/inventory.ts";
import { bankAccounts, bankRows, bankRules, uploadBatches } from "@/db/schema/imports.ts";
import {
  getAccountByCode,
  newId,
  postJournalVoucher,
  writeAuditLog,
} from "../accounting/engine.ts";
import { ConflictError } from "../accounting/errors.ts";
import { createParty } from "./parties.ts";
import { createItem, listUnits } from "./items.ts";
import { createItemVoucher, createReceiptOrPayment, listOpenBillsForParty } from "./vouchers.ts";

const DEMO_CUSTOMER_NAMES = [
  { name: "Shree Ganesh Traders", stateCode: "07", city: "New Delhi", phone: "9811001001" },
  { name: "Bharat Hardware Mart", stateCode: "07", city: "Delhi", phone: "9811001002" },
  { name: "National Electricals", stateCode: "09", city: "Noida", phone: "9811001003" },
  { name: "Kaveri Retail Store", stateCode: "06", city: "Gurugram", phone: "9811001004" },
  { name: "Mahavir General Supply", stateCode: "07", city: "Delhi", phone: "9811001005" },
  { name: "Apex Enterprises", stateCode: "27", city: "Mumbai", phone: "9811001006" },
  { name: "Surya Trading Co", stateCode: "08", city: "Jaipur", phone: "9811001007" },
  { name: "Laxmi Distributors", stateCode: "07", city: "Delhi", phone: "9811001008" },
  { name: "Om Sai Builders", stateCode: "09", city: "Ghaziabad", phone: "9811001009" },
  { name: "Rajdhani Agro Centre", stateCode: "06", city: "Faridabad", phone: "9811001010" },
  { name: "Classic Decor House", stateCode: "07", city: "Delhi", phone: "9811001011" },
  { name: "Vardhman Stationery", stateCode: "03", city: "Ludhiana", phone: "9811001012" },
  { name: "Navkar Packaging", stateCode: "24", city: "Ahmedabad", phone: "9811001013" },
  { name: "Metro Tools & Spares", stateCode: "07", city: "Delhi", phone: "9811001014" },
  { name: "Prime Value Mart", stateCode: "09", city: "Lucknow", phone: "9811001015" },
] as const;

const DEMO_SUPPLIER_NAMES = [
  { name: "Hindustan Wholesale Hub", stateCode: "07", city: "Delhi", phone: "9822002001" },
  { name: "Gujarat Polymers Pvt Ltd", stateCode: "24", city: "Surat", phone: "9822002002" },
  { name: "North India Cables", stateCode: "06", city: "Sonipat", phone: "9822002003" },
  { name: "Mumbai Steel Imports", stateCode: "27", city: "Mumbai", phone: "9822002004" },
  { name: "Precision Fasteners Co", stateCode: "03", city: "Ludhiana", phone: "9822002005" },
  { name: "Everest Paints & Chem", stateCode: "09", city: "Kanpur", phone: "9822002006" },
  { name: "Capital Electronics Dist", stateCode: "07", city: "Delhi", phone: "9822002007" },
  { name: "Southern Fabrics Mill", stateCode: "33", city: "Coimbatore", phone: "9822002008" },
  { name: "Jaipur Sanitary Works", stateCode: "08", city: "Jaipur", phone: "9822002009" },
  { name: "Unity Packaging Corp", stateCode: "07", city: "Delhi", phone: "9822002010" },
] as const;

/**
 * Loads realistic Indian demo data: 15 customers, 10 suppliers, 50 items,
 * 1 demo bank account, and 3 months of purchases, sales, receipts (with bill-wise
 * settlement), payments, credit/debit note, journal, and contra entries.
 */
export function loadDemoData(
  db: AppDb,
  businessId: string
): { loaded: boolean; message: string; customers: number; suppliers: number; items: number; vouchers: number } {
  const existingDemo = db
    .select({ id: parties.id })
    .from(parties)
    .where(and(eq(parties.businessId, businessId), eq(parties.isDemo, 1)))
    .get();

  if (existingDemo) {
    return {
      loaded: false,
      message: "Demo data is already loaded.",
      customers: 0,
      suppliers: 0,
      items: 0,
      vouchers: 0,
    };
  }

  // Enrich business profile with demo bank/UPI if blank (preserves user edits if present)
  const biz = db.select().from(businesses).where(eq(businesses.id, businessId)).get();
  if (biz && !biz.upiId) {
    db.update(businesses)
      .set({
        name: biz.name === "My Business" ? "Goyal Trading Company" : biz.name,
        legalName: biz.legalName ?? "Goyal Trading Company",
        address: biz.address ?? "Plot 42, Industrial Area Phase II, Okhla",
        city: biz.city ?? "New Delhi",
        pincode: biz.pincode ?? "110020",
        phone: biz.phone ?? "+91 98100 00000",
        bankName: biz.bankName ?? "HDFC Bank",
        bankAccountNo: biz.bankAccountNo ?? "50200012345678",
        bankIfsc: biz.bankIfsc ?? "HDFC0001234",
        bankBranch: biz.bankBranch ?? "Okhla Phase II, New Delhi",
        upiId: "goyaltrading@hdfcbank",
        updatedAt: new Date().toISOString(),
      })
      .where(eq(businesses.id, businessId))
      .run();
  }

  // Demo bank ledger + bank_account row
  const bankGroup = db
    .select({ id: accountGroups.id })
    .from(accountGroups)
    .where(and(eq(accountGroups.businessId, businessId), eq(accountGroups.code, "BANK_ACCOUNTS")))
    .get()!;
  const now = new Date().toISOString();
  const demoBankAccId = newId("acc");
  db.insert(accounts)
    .values({
      id: demoBankAccId,
      businessId,
      groupId: bankGroup.id,
      code: "DEMO_HDFC_BANK",
      name: "HDFC Bank - Current A/c",
      isSystem: 0,
      isPartyLedger: 0,
      isBankAccount: 1,
      openingBalancePaise: 0,
      openingBalanceSide: "dr",
      isActive: 1,
      isDemo: 1,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  db.insert(bankAccounts)
    .values({
      id: newId("bnk"),
      businessId,
      accountId: demoBankAccId,
      bankName: "HDFC Bank",
      accountHolderName: "Goyal Trading Company",
      accountNumberMasked: "XXXXXXXX5678",
      accountNumberLast4: "5678",
      ifsc: "HDFC0001234",
      branch: "Okhla Phase II",
      openingBalancePaise: 0,
      openingBalanceDate: "2026-04-01",
      isActive: 1,
      isDemo: 1,
      createdAt: now,
      updatedAt: now,
    })
    .run();

  // Capital introduction so Cash & Bank have healthy realistic balances & Trial Balance stays balanced
  const capitalAcc = getAccountByCode(db, businessId, "OWNERS_CAPITAL");
  const cashAcc = getAccountByCode(db, businessId, "CASH");
  postJournalVoucher(db, {
    businessId,
    voucherType: "receipt",
    voucherDate: "2026-04-01",
    narration: "Demo capital introduced",
    isDemo: true,
    lines: [
      { accountId: demoBankAccId, debitPaise: 150000000, creditPaise: 0 }, // ₹15,00,000
      { accountId: cashAcc.id, debitPaise: 15000000, creditPaise: 0 }, // ₹1,50,000
      { accountId: capitalAcc.id, debitPaise: 0, creditPaise: 165000000 },
    ],
  });

  // 15 Customers
  const createdCustomers = DEMO_CUSTOMER_NAMES.map((c, idx) =>
    createParty(
      db,
      businessId,
      {
        type: "customer",
        name: c.name,
        gstin: null,
        pan: null,
        gstRegistrationType: "unregistered",
        stateCode: c.stateCode,
        phone: c.phone,
        city: c.city,
        creditLimitPaise: 25000000, // ₹2,50,000
        creditDays: idx % 3 === 0 ? 15 : 30,
        openingBalancePaise: 0,
        openingBalanceSide: "dr",
        isActive: true,
      },
      { isDemo: true }
    )
  );

  // 10 Suppliers
  const createdSuppliers = DEMO_SUPPLIER_NAMES.map((s) =>
    createParty(
      db,
      businessId,
      {
        type: "supplier",
        name: s.name,
        gstin: null,
        pan: null,
        gstRegistrationType: "unregistered",
        stateCode: s.stateCode,
        phone: s.phone,
        city: s.city,
        creditLimitPaise: 0,
        creditDays: 30,
        openingBalancePaise: 0,
        openingBalanceSide: "cr",
        isActive: true,
      },
      { isDemo: true }
    )
  );

  // 50 Items
  const allUnits = listUnits(db, businessId);
  const unitPcs = allUnits.find((u) => u.code === "PCS") ?? allUnits[0]!;
  const unitKg = allUnits.find((u) => u.code === "KG") ?? unitPcs;
  const unitBox = allUnits.find((u) => u.code === "BOX") ?? unitPcs;
  const hsnPool = ["8536", "7318", "3926", "3209", "8544", "4819", "8205", "7326"];
  const gstPool = [500, 1200, 1800, 1800, 2800];
  const createdItems = [];

  for (let i = 1; i <= 50; i++) {
    const unit = i % 5 === 0 ? unitKg : i % 3 === 0 ? unitBox : unitPcs;
    const purchaseRupees = 80 + (i * 23) % 900;
    const saleRupees = Math.round(purchaseRupees * 1.28);
    const it = createItem(
      db,
      businessId,
      {
        sku: `DEMO-${String(i).padStart(3, "0")}`,
        name: `Product ${String(i).padStart(2, "0")} - ${
          ["LED Bulb 9W", "MS Bolt M8", "PVC Conduit", "Primer 1L", "Copper Wire", "Carton Box", "Wrench Set", "Steel Hinge"][i % 8]
        }`,
        hsnSac: hsnPool[i % hsnPool.length]!,
        itemType: "goods",
        taxability: "taxable",
        gstRateBps: gstPool[i % gstPool.length]!,
        cessRateBps: 0,
        baseUnitId: unit.id,
        purchaseRateTenK: purchaseRupees * 10000,
        saleRateTenK: saleRupees * 10000,
        isTaxInclusiveSale: false,
        isTaxInclusivePurchase: false,
        openingQtyMilli: 0,
        openingRateTenK: 0,
        lowStockMilli: 10000,
        isActive: true,
      },
      { isDemo: true }
    );
    createdItems.push(it);
  }

  let voucherCount = 1; // capital receipt

  // 3 months of demo transactions: Sep, Oct, Nov 2026 (within FY 2026-27)
  const months = ["2026-09", "2026-10", "2026-11"];
  for (let mIdx = 0; mIdx < months.length; mIdx++) {
    const ym = months[mIdx]!;

    // 5 Purchases per month
    for (let p = 0; p < 5; p++) {
      const sup = createdSuppliers[(mIdx * 5 + p) % createdSuppliers.length]!;
      const itemA = createdItems[(mIdx * 10 + p * 2) % 50]!;
      const itemB = createdItems[(mIdx * 10 + p * 2 + 1) % 50]!;
      const day = String(2 + p * 4).padStart(2, "0");

      const { voucher } = createItemVoucher(db, {
        businessId,
        voucherType: "purchase",
        voucherDate: `${ym}-${day}`,
        partyId: sup.id,
        partyBillNo: `SUP/${ym.slice(5)}/${100 + p}`,
        isDemo: true,
        lines: [
          {
            itemId: itemA.id,
            qtyMilli: 40000,
            rateTenK: itemA.purchaseRateTenK,
            gstRateBps: itemA.gstRateBps,
          },
          {
            itemId: itemB.id,
            qtyMilli: 30000,
            rateTenK: itemB.purchaseRateTenK,
            gstRateBps: itemB.gstRateBps,
          },
        ],
      });
      voucherCount += 1;

      // Pay half of purchases against reference
      if (p % 2 === 0) {
        const openBills = listOpenBillsForParty(db, businessId, sup.id, `${ym}-28`);
        const matchBill = openBills.find((b) => b.refNumber === (voucher.partyBillNo ?? voucher.voucherNumber));
        if (matchBill) {
          createReceiptOrPayment(db, {
            businessId,
            voucherType: "payment",
            voucherDate: `${ym}-${String(Math.min(28, Number(day) + 5)).padStart(2, "0")}`,
            cashBankAccountId: demoBankAccId,
            partyId: sup.id,
            amountPaise: p === 0 ? matchBill.pendingAmountPaise : Math.floor(matchBill.pendingAmountPaise / 2),
            narration: `Bank transfer against ${matchBill.refNumber}`,
            isDemo: true,
            allocations: [
              {
                allocationType: "against_ref",
                billReferenceId: matchBill.id,
                amountPaise: p === 0 ? matchBill.pendingAmountPaise : Math.floor(matchBill.pendingAmountPaise / 2),
              },
            ],
          });
          voucherCount += 1;
        }
      }
    }

    // 8 Sales invoices per month
    for (let s = 0; s < 8; s++) {
      const cust = createdCustomers[(mIdx * 5 + s) % createdCustomers.length]!;
      const itemA = createdItems[(mIdx * 10 + s) % 50]!;
      const itemB = createdItems[(mIdx * 10 + s + 1) % 50]!;
      const day = String(4 + s * 3).padStart(2, "0");

      const { voucher } = createItemVoucher(db, {
        businessId,
        voucherType: "sales",
        voucherDate: `${ym}-${day}`,
        partyId: cust.id,
        isDemo: true,
        lines: [
          {
            itemId: itemA.id,
            qtyMilli: 8000,
            rateTenK: itemA.saleRateTenK,
            gstRateBps: itemA.gstRateBps,
          },
          {
            itemId: itemB.id,
            qtyMilli: 5000,
            rateTenK: itemB.saleRateTenK,
            gstRateBps: itemB.gstRateBps,
          },
        ],
      });
      voucherCount += 1;

      // Collect receipts for some invoices (leaving realistic overdue receivables)
      if (s % 2 === 0) {
        const openBills = listOpenBillsForParty(db, businessId, cust.id, `${ym}-28`);
        const matchBill = openBills.find((b) => b.refNumber === voucher.voucherNumber);
        if (matchBill) {
          const isPartial = s === 2;
          const collectAmt = isPartial
            ? Math.floor(matchBill.pendingAmountPaise / 2)
            : matchBill.pendingAmountPaise;
          createReceiptOrPayment(db, {
            businessId,
            voucherType: "receipt",
            voucherDate: `${ym}-${String(Math.min(28, Number(day) + 3)).padStart(2, "0")}`,
            cashBankAccountId: s === 4 ? cashAcc.id : demoBankAccId,
            partyId: cust.id,
            amountPaise: collectAmt,
            narration: `Receipt against ${matchBill.refNumber}`,
            isDemo: true,
            allocations: [
              {
                allocationType: "against_ref",
                billReferenceId: matchBill.id,
                amountPaise: collectAmt,
              },
            ],
          });
          voucherCount += 1;
        }
      }
    }

    // Monthly rent payment & bank-to-cash contra
    const rentAcc = getAccountByCode(db, businessId, "RENT");
    createReceiptOrPayment(db, {
      businessId,
      voucherType: "payment",
      voucherDate: `${ym}-05`,
      cashBankAccountId: demoBankAccId,
      counterAccountId: rentAcc.id,
      amountPaise: 2500000, // ₹25,000
      narration: `Monthly shop rent ${ym}`,
      isDemo: true,
    });
    postJournalVoucher(db, {
      businessId,
      voucherType: "contra",
      voucherDate: `${ym}-12`,
      narration: `Cash withdrawal from HDFC Bank ${ym}`,
      isDemo: true,
      lines: [
        { accountId: cashAcc.id, debitPaise: 1000000, creditPaise: 0 },
        { accountId: demoBankAccId, debitPaise: 0, creditPaise: 1000000 },
      ],
    });
    voucherCount += 2;
  }

  // One sample Credit Note (sales return)
  createItemVoucher(db, {
    businessId,
    voucherType: "credit_note",
    voucherDate: "2026-11-26",
    partyId: createdCustomers[0]!.id,
    narration: "Demo sales return - 2 units damaged box",
    isDemo: true,
    lines: [
      {
        itemId: createdItems[0]!.id,
        qtyMilli: 2000,
        rateTenK: createdItems[0]!.saleRateTenK,
        gstRateBps: createdItems[0]!.gstRateBps,
      },
    ],
  });
  voucherCount += 1;

  writeAuditLog(db, {
    businessId,
    entityType: "demo_data",
    entityId: "demo_seed",
    action: "create",
    newValue: {
      customers: createdCustomers.length,
      suppliers: createdSuppliers.length,
      items: createdItems.length,
      vouchers: voucherCount,
    },
  });

  return {
    loaded: true,
    message: "Demo data loaded successfully.",
    customers: createdCustomers.length,
    suppliers: createdSuppliers.length,
    items: createdItems.length,
    vouchers: voucherCount,
  };
}

/**
 * Clears demo records (`isDemo = 1`).
 * When user-added entries reference demo parties, items, or bank accounts:
 * - By default throws a plain ConflictError explaining exactly what blocks clearing.
 * - When `includeUserEntries: true`, removes all transactional & master entries cleanly
 *   (preserving business profile, system CoA, units, financial years, settings & owner login).
 */
export function clearDemoData(
  db: AppDb,
  businessId: string,
  options?: { includeUserEntries?: boolean }
): { cleared: boolean; message: string } {
  const includeUser = Boolean(options?.includeUserEntries);

  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;

    const demoPartyIds = new Set(
      tdb
        .select({ id: parties.id })
        .from(parties)
        .where(and(eq(parties.businessId, businessId), eq(parties.isDemo, 1)))
        .all()
        .map((p) => p.id)
    );
    const demoItemIds = new Set(
      tdb
        .select({ id: items.id })
        .from(items)
        .where(and(eq(items.businessId, businessId), eq(items.isDemo, 1)))
        .all()
        .map((i) => i.id)
    );
    const demoBankRows = tdb
      .select({ id: bankAccounts.id, accountId: bankAccounts.accountId })
      .from(bankAccounts)
      .where(and(eq(bankAccounts.businessId, businessId), eq(bankAccounts.isDemo, 1)))
      .all();
    const demoBankIds = new Set(demoBankRows.map((b) => b.id));
    const demoAccIds = new Set(
      tdb
        .select({ id: accounts.id })
        .from(accounts)
        .where(and(eq(accounts.businessId, businessId), eq(accounts.isDemo, 1)))
        .all()
        .map((a) => a.id)
    );
    for (const b of demoBankRows) demoAccIds.add(b.accountId);

    if (!includeUser) {
      const userVouchers = tdb
        .select({ id: vouchers.id, partyId: vouchers.partyId })
        .from(vouchers)
        .where(and(eq(vouchers.businessId, businessId), eq(vouchers.isDemo, 0)))
        .all();
      const userVoucherIds = userVouchers.map((v) => v.id);
      const blockingVoucherIds = new Set<string>();

      for (const v of userVouchers) {
        if (v.partyId && demoPartyIds.has(v.partyId)) blockingVoucherIds.add(v.id);
      }
      if (userVoucherIds.length > 0) {
        const uLines = tdb
          .select({ voucherId: voucherLines.voucherId, itemId: voucherLines.itemId })
          .from(voucherLines)
          .where(inArray(voucherLines.voucherId, userVoucherIds))
          .all();
        for (const l of uLines) {
          if (l.itemId && demoItemIds.has(l.itemId)) blockingVoucherIds.add(l.voucherId);
        }
        const uJl = tdb
          .select({ voucherId: journalLines.voucherId, accountId: journalLines.accountId })
          .from(journalLines)
          .where(inArray(journalLines.voucherId, userVoucherIds))
          .all();
        for (const j of uJl) {
          if (demoAccIds.has(j.accountId)) blockingVoucherIds.add(j.voucherId);
        }
      }

      const blockingUploads = tdb
        .select({ id: uploadBatches.id, bankAccountId: uploadBatches.bankAccountId })
        .from(uploadBatches)
        .where(and(eq(uploadBatches.businessId, businessId), eq(uploadBatches.isDemo, 0)))
        .all()
        .filter((u) => u.bankAccountId && demoBankIds.has(u.bankAccountId));

      if (blockingVoucherIds.size > 0 || blockingUploads.length > 0) {
        const parts: string[] = [];
        if (blockingVoucherIds.size > 0) {
          parts.push(`${blockingVoucherIds.size} of your own voucher(s)`);
        }
        if (blockingUploads.length > 0) {
          parts.push(`${blockingUploads.length} bank statement upload(s)`);
        }
        throw new ConflictError(
          `Cannot clear demo data yet because ${parts.join(" and ")} use demo parties, items, or bank accounts. Confirm clearing all entries to remove them together.`
        );
      }
    }

    const vouchersToDelete = includeUser
      ? tdb.select({ id: vouchers.id }).from(vouchers).where(eq(vouchers.businessId, businessId)).all()
      : tdb
          .select({ id: vouchers.id })
          .from(vouchers)
          .where(and(eq(vouchers.businessId, businessId), eq(vouchers.isDemo, 1)))
          .all();
    const vIds = vouchersToDelete.map((v) => v.id);

    // Clear referencing bank_rows first to satisfy FK constraints cleanly
    if (includeUser) {
      tdb.delete(bankRows).where(eq(bankRows.businessId, businessId)).run();
      tdb.delete(bankRules).where(eq(bankRules.businessId, businessId)).run();
      tdb.delete(uploadBatches).where(eq(uploadBatches.businessId, businessId)).run();
    } else if (vIds.length > 0) {
      tdb
        .update(bankRows)
        .set({ postedVoucherId: null, reviewStatus: "pending" })
        .where(inArray(bankRows.postedVoucherId, vIds))
        .run();
    }

    for (const vId of vIds) {
      tdb.delete(billAllocations).where(eq(billAllocations.voucherId, vId)).run();
      tdb.delete(journalLines).where(eq(journalLines.voucherId, vId)).run();
      tdb.delete(stockMovements).where(eq(stockMovements.voucherId, vId)).run();
      tdb.delete(voucherLines).where(eq(voucherLines.voucherId, vId)).run();
    }

    if (includeUser) {
      tdb.delete(billAllocations).where(eq(billAllocations.businessId, businessId)).run();
      tdb.delete(billReferences).where(eq(billReferences.businessId, businessId)).run();
      tdb.delete(stockAdjustments).where(eq(stockAdjustments.businessId, businessId)).run();
      tdb.delete(stockMovements).where(eq(stockMovements.businessId, businessId)).run();
      tdb.delete(vouchers).where(eq(vouchers.businessId, businessId)).run();
      tdb.delete(items).where(eq(items.businessId, businessId)).run();
      tdb.delete(parties).where(eq(parties.businessId, businessId)).run();
      tdb.delete(bankAccounts).where(eq(bankAccounts.businessId, businessId)).run();
      tdb.delete(accounts).where(and(eq(accounts.businessId, businessId), eq(accounts.isSystem, 0))).run();
    } else {
      tdb
        .delete(billReferences)
        .where(and(eq(billReferences.businessId, businessId), eq(billReferences.isDemo, 1)))
        .run();
      tdb
        .delete(stockAdjustments)
        .where(and(eq(stockAdjustments.businessId, businessId), eq(stockAdjustments.isDemo, 1)))
        .run();
      tdb
        .delete(stockMovements)
        .where(and(eq(stockMovements.businessId, businessId), eq(stockMovements.isDemo, 1)))
        .run();
      tdb
        .delete(vouchers)
        .where(and(eq(vouchers.businessId, businessId), eq(vouchers.isDemo, 1)))
        .run();
      tdb
        .delete(items)
        .where(and(eq(items.businessId, businessId), eq(items.isDemo, 1)))
        .run();
      tdb
        .delete(parties)
        .where(and(eq(parties.businessId, businessId), eq(parties.isDemo, 1)))
        .run();
      tdb
        .delete(bankAccounts)
        .where(and(eq(bankAccounts.businessId, businessId), eq(bankAccounts.isDemo, 1)))
        .run();
      tdb
        .delete(accounts)
        .where(and(eq(accounts.businessId, businessId), eq(accounts.isDemo, 1)))
        .run();
    }

    writeAuditLog(tdb, {
      businessId,
      entityType: "demo_data",
      entityId: "demo_seed",
      action: "delete",
      reason: includeUser ? "Clear demo data and user entries" : "Clear demo data",
    });

    return {
      cleared: true,
      message: includeUser ? "Demo data and your test entries cleared." : "Demo data cleared.",
    };
  });
}
