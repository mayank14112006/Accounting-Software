import { setFieldJob } from "@/lib/services/tracked-fields.ts";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { VOUCHER_TYPES } from "@/db/schema/accounting.ts";
import { CUSTOM_FIELD_LEVELS, CUSTOM_FIELD_TYPES } from "@/db/schema/customisation.ts";
import {
  createChargeDefinition,
  createCustomField,
  createVoucherSeries,
  deleteChargeDefinition,
  deleteCustomField,
  getCustomiseSettings,
  saveEntryColumns,
  saveFeatureSwitches,
  saveVoucherBehaviour,
  updateChargeDefinition,
  updateCustomField,
  updateVoucherSeries,
} from "@/lib/services/customisation.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

const voucherType = z.enum(VOUCHER_TYPES);

const validationRule = z
  .object({
    min: z.number().optional(),
    max: z.number().optional(),
    pattern: z.string().max(200).optional(),
  })
  .nullable()
  .optional();

const fieldBody = z.object({
  label: z.string().trim().min(1, "Enter a name for the field.").max(60),
  isRequired: z.boolean().optional(),
  defaultValue: z.string().max(200).nullable().optional(),
  options: z.array(z.string().trim().min(1).max(80)).max(100).optional(),
  voucherTypes: z.array(voucherType).nullable().optional(),
  showInPrint: z.boolean().optional(),
  validation: validationRule,
  isActive: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
});

/** What a bill-line field does, and which items use it (tracked fields). */
const jobBody = z.object({
  job: z.enum(["info", "qty", "piece", "lot", "kind", "place", "measure", "once", "issued"]),
  options: z.array(z.string().trim().min(1).max(80)).max(200).optional(),
  applies: z
    .object({ mode: z.enum(["all", "groups", "items"]), groups: z.array(z.string().max(60)).max(100).optional(), itemIds: z.array(z.string().max(60)).max(2000).optional() })
    .optional(),
  uniqueAcrossItems: z.boolean().optional(),
  hasExpiry: z.boolean().optional(),
  formula: z.string().max(200).nullable().optional(),
});

const chargeBody = z.object({
  name: z.string().trim().min(1, "Enter a name for the charge.").max(60),
  accountId: z.string().min(1, "Choose a ledger for the charge."),
  calcType: z.enum(["percentage", "fixed"]),
  defaultValue: z.number().int().min(0).max(9_999_999_999),
  effect: z.enum(["add", "deduct"]),
  timing: z.enum(["before_tax", "after_tax"]),
  applyGst: z.boolean().optional(),
  gstRateBps: z.number().int().min(0).max(10000).optional(),
  isActive: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
});

const seriesBody = z.object({
  name: z.string().trim().min(1, "Enter a name for the series.").max(40),
  prefix: z.string().max(16).optional(),
  suffix: z.string().max(16).optional(),
  padding: z.number().int().min(1).max(8).optional(),
  nextNumber: z.number().int().min(1).max(99_999_999).optional(),
  resetPolicy: z.enum(["fy", "never"]).optional(),
  isDefault: z.boolean().optional(),
  isActive: z.boolean().optional(),
});

const actionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("saveFeatures"),
    features: z.record(z.boolean()),
  }),
  z.object({
    action: z.literal("createField"),
    level: z.enum(CUSTOM_FIELD_LEVELS),
    fieldType: z.enum(CUSTOM_FIELD_TYPES),
    field: fieldBody,
    job: jobBody.optional(),
  }),
  z.object({ action: z.literal("updateField"), id: z.string().min(1), field: fieldBody.partial(), job: jobBody.optional() }),
  z.object({ action: z.literal("deleteField"), id: z.string().min(1) }),
  z.object({
    action: z.literal("saveColumns"),
    voucherType,
    columns: z
      .array(
        z.object({
          key: z.string().min(1).max(60),
          label: z.string().max(40),
          visible: z.boolean(),
          order: z.number().int().optional(),
        })
      )
      .min(3)
      .max(80),
  }),
  z.object({ action: z.literal("createCharge"), charge: chargeBody }),
  z.object({ action: z.literal("updateCharge"), id: z.string().min(1), charge: chargeBody.partial() }),
  z.object({ action: z.literal("deleteCharge"), id: z.string().min(1) }),
  z.object({
    action: z.literal("saveBehaviour"),
    voucherType,
    behaviour: z.object({
      title: z.string().trim().max(40).optional(),
      defaultNarration: z.string().max(300).nullable().optional(),
      defaultLedgerId: z.string().nullable().optional(),
      printAfterSave: z.boolean().optional(),
      requiredHeaderFields: z.array(z.string().max(40)).max(10).optional(),
      qtyFormula: z.string().max(200).nullable().optional(),
    }),
  }),
  z.object({ action: z.literal("createSeries"), voucherType, series: seriesBody }),
  z.object({ action: z.literal("updateSeries"), id: z.string().min(1), series: seriesBody.partial() }),
]);

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json(getCustomiseSettings(db, businessId));
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function POST(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = actionSchema.parse(await req.json());

    switch (body.action) {
      case "saveFeatures":
        saveFeatureSwitches(db, businessId, body.features);
        break;
      case "createField":
        // The field and its job are saved together or not at all.
        db.transaction((tx) => {
          const t = tx as unknown as typeof db;
          const made = createCustomField(t, businessId, { level: body.level, fieldType: body.fieldType, ...body.field });
          if (body.job && body.level === "voucher_line" && body.job.job !== "info") setFieldJob(t, businessId, made.id, body.job);
        });
        break;
      case "updateField":
        db.transaction((tx) => {
          const t = tx as unknown as typeof db;
          updateCustomField(t, businessId, body.id, body.field);
          if (body.job) setFieldJob(t, businessId, body.id, body.job);
        });
        break;
      case "deleteField":
        deleteCustomField(db, businessId, body.id);
        break;
      case "saveColumns":
        saveEntryColumns(
          db,
          businessId,
          body.voucherType,
          body.columns.map((c, i) => ({ ...c, order: i }))
        );
        break;
      case "createCharge":
        createChargeDefinition(db, businessId, body.charge);
        break;
      case "updateCharge":
        updateChargeDefinition(db, businessId, body.id, body.charge);
        break;
      case "deleteCharge":
        deleteChargeDefinition(db, businessId, body.id);
        break;
      case "saveBehaviour":
        saveVoucherBehaviour(db, businessId, body.voucherType, body.behaviour);
        break;
      case "createSeries":
        createVoucherSeries(db, businessId, { voucherType: body.voucherType, ...body.series });
        break;
      case "updateSeries":
        updateVoucherSeries(db, businessId, body.id, body.series);
        break;
    }
    return NextResponse.json(getCustomiseSettings(db, businessId));
  } catch (error) {
    return apiErrorResponse(error);
  }
}
