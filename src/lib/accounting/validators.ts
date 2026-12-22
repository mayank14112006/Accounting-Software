import { z } from "zod";
import { validateGstin, validatePan } from "./gst.ts";

export const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD");

export const partyInputSchema = z.object({
  type: z.enum(["customer", "supplier", "both"]),
  name: z.string().trim().min(1, "Party name is required").max(160),
  tradeName: z.string().trim().max(160).optional().nullable(),
  gstin: z
    .string()
    .trim()
    .optional()
    .nullable()
    .transform((v) => (v ? v.toUpperCase() : null))
    .refine(
      (v) => v === null || validateGstin(v).valid,
      (v) => ({
        message: v ? (validateGstin(v).error ?? "Invalid GSTIN") : "Invalid GSTIN",
      })
    ),
  pan: z
    .string()
    .trim()
    .optional()
    .nullable()
    .transform((v) => (v ? v.toUpperCase() : null))
    .refine((v) => v === null || validatePan(v), "Invalid PAN format"),
  gstRegistrationType: z
    .enum(["regular", "composition", "unregistered", "consumer"])
    .default("unregistered"),
  stateCode: z
    .string()
    .trim()
    .regex(/^\d{2}$/, "State code must be 2 digits")
    .default("07"),
  phone: z.string().trim().max(24).optional().nullable(),
  email: z
    .string()
    .trim()
    .email("Invalid email")
    .optional()
    .nullable()
    .or(z.literal("").transform(() => null)),
  billingAddress: z.string().trim().max(500).optional().nullable(),
  shippingAddress: z.string().trim().max(500).optional().nullable(),
  city: z.string().trim().max(80).optional().nullable(),
  pincode: z
    .string()
    .trim()
    .regex(/^\d{6}$/, "Pincode must be 6 digits")
    .optional()
    .nullable()
    .or(z.literal("").transform(() => null)),
  creditLimitPaise: z.number().int().min(0).default(0),
  creditDays: z.number().int().min(0).max(3650).default(0),
  openingBalancePaise: z.number().int().min(0).default(0),
  openingBalanceSide: z.enum(["dr", "cr"]).default("dr"),
  notes: z.string().trim().max(500).optional().nullable(),
  isActive: z.boolean().default(true),
  customValues: z.record(z.unknown()).optional(),
});

export type PartyInput = z.infer<typeof partyInputSchema>;

export const itemInputSchema = z.object({
  sku: z
    .string()
    .trim()
    .max(64)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null)),
  name: z.string().trim().min(1, "Item name is required").max(160),
  description: z.string().trim().max(500).optional().nullable(),
  hsnSac: z
    .string()
    .trim()
    .regex(/^\d{4}(\d{2}(\d{2})?)?$/, "HSN/SAC must be 4, 6, or 8 digits")
    .optional()
    .nullable()
    .or(z.literal("").transform(() => null)),
  itemType: z.enum(["goods", "service"]).default("goods"),
  taxability: z
    .enum(["taxable", "exempt", "nil_rated", "non_gst"])
    .default("taxable"),
  gstRateBps: z.number().int().min(0).max(10000).default(1800),
  cessRateBps: z.number().int().min(0).max(10000).default(0),
  baseUnitId: z.string().min(1, "Base unit is required"),
  saleRateTenK: z.number().int().min(0).default(0),
  purchaseRateTenK: z.number().int().min(0).default(0),
  isTaxInclusiveSale: z.boolean().default(false),
  isTaxInclusivePurchase: z.boolean().default(false),
  openingQtyMilli: z.number().int().min(0).default(0),
  openingRateTenK: z.number().int().min(0).default(0),
  openingDate: isoDateSchema.optional(),
  lowStockMilli: z.number().int().min(0).default(0),
  isActive: z.boolean().default(true),
  customValues: z.record(z.unknown()).optional(),
});

export type ItemInput = z.infer<typeof itemInputSchema>;

export const stockAdjustmentInputSchema = z.object({
  adjustmentDate: isoDateSchema,
  adjustmentType: z.enum(["increase", "decrease"]),
  qtyMilli: z.number().int().positive("Quantity must be greater than zero"),
  rateTenK: z.number().int().min(0).default(0),
  reason: z.string().trim().min(3, "Please provide a reason").max(300),
});

export type StockAdjustmentInput = z.infer<typeof stockAdjustmentInputSchema>;

export const periodLockInputSchema = z.object({
  fromDate: isoDateSchema,
  toDate: isoDateSchema,
  reason: z.string().trim().max(300).optional(),
});
