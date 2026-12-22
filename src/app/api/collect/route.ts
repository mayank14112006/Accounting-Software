import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getTodayIST, isValidIsoDate } from "@/lib/accounting/dates.ts";
import { ValidationError } from "@/lib/accounting/errors.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import {
  RECURRING_FREQUENCIES,
  chargeInterest,
  createCustomerLink,
  createRecurringInvoice,
  deleteRecurringInvoice,
  getInterestDue,
  getReminderSchedule,
  listRecurringInvoices,
  listReminders,
  markReminder,
  revokeCustomerLink,
  runRecurringInvoices,
  runReminders,
  saveInterestSettings,
  saveReminderSchedule,
  setRecurringActive,
} from "@/lib/services/collect.ts";
import { apiErrorResponse, assertCan, assertMayPostWithoutApproval, requireApiAuth, logApiAction } from "@/lib/api-utils.ts";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isValidIsoDate, "That is not a valid date.");

const bodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("saveSchedule"),
    enabled: z.boolean().optional(),
    beforeDue: z.boolean().optional(),
    beforeDays: z.number().int().min(1).max(60).optional(),
    onDue: z.boolean().optional(),
    afterDue: z.boolean().optional(),
    afterEveryDays: z.number().int().min(1).max(90).optional(),
  }),
  z.object({ action: z.literal("runReminders") }),
  z.object({
    action: z.literal("markReminder"),
    id: z.string().min(1),
    status: z.enum(["sent", "skipped", "queued"]),
    channel: z.enum(["whatsapp", "email", "other"]).optional().nullable(),
  }),
  z.object({
    action: z.literal("createRecurring"),
    name: z.string().max(60),
    partyId: z.string().min(1, "Choose a customer."),
    frequency: z.enum(RECURRING_FREQUENCIES),
    startDate: isoDate,
    endDate: isoDate.optional().nullable(),
    narration: z.string().max(300).optional().nullable(),
    lines: z
      .array(
        z.object({
          itemId: z.string().optional().nullable(),
          accountId: z.string().optional().nullable(),
          description: z.string().max(200).optional().nullable(),
          qtyMilli: z.number().int().positive(),
          rateTenK: z.number().int().positive(),
          gstRateBps: z.number().int().min(0).max(10000),
        })
      )
      .min(1, "Add at least one line.")
      .max(50),
  }),
  z.object({ action: z.literal("setRecurringActive"), id: z.string().min(1), isActive: z.boolean() }),
  z.object({ action: z.literal("deleteRecurring"), id: z.string().min(1) }),
  z.object({ action: z.literal("runRecurring"), ids: z.array(z.string()).max(200).optional() }),
  z.object({ action: z.literal("saveInterestSettings"), annualRateBps: z.number().int().min(0).max(10000), graceDays: z.number().int().min(0).max(365) }),
  z.object({ action: z.literal("chargeInterest"), billIds: z.array(z.string()).max(2000).optional() }),
  z.object({ action: z.literal("createLink"), partyId: z.string().min(1) }),
  z.object({ action: z.literal("revokeLink"), partyId: z.string().min(1) }),
]);

function baseUrlOf(req: NextRequest): string {
  return `${req.nextUrl.protocol}//${req.headers.get("host") ?? req.nextUrl.host}`;
}

async function handlePost(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    if (!getFeatureSwitches(db, businessId).gettingPaid) {
      throw new ValidationError('"Getting paid" is switched off. Switch it on under Settings > Customise > Features.');
    }
    const body = bodySchema.parse(await req.json());
    const today = getTodayIST();
    switch (body.action) {
      case "saveSchedule": {
        const { action: _a, ...patch } = body;
        void _a;
        return NextResponse.json({ schedule: saveReminderSchedule(db, businessId, patch) });
      }
      case "runReminders": {
        const result = runReminders(db, businessId, today, { baseUrl: baseUrlOf(req) });
        return NextResponse.json({ result, waiting: listReminders(db, businessId, { status: "queued", pageSize: 1 }).totalCount, schedule: getReminderSchedule(db, businessId) });
      }
      case "markReminder":
        markReminder(db, businessId, body.id, body.status, body.channel);
        return NextResponse.json({ ok: true });
      case "createRecurring":
        createRecurringInvoice(db, businessId, body);
        return NextResponse.json({ recurring: listRecurringInvoices(db, businessId, today) }, { status: 201 });
      case "setRecurringActive":
        setRecurringActive(db, businessId, body.id, body.isActive);
        return NextResponse.json({ recurring: listRecurringInvoices(db, businessId, today) });
      case "deleteRecurring":
        deleteRecurringInvoice(db, businessId, body.id);
        return NextResponse.json({ recurring: listRecurringInvoices(db, businessId, today) });
      case "runRecurring": {
        assertCan("sales");
        assertMayPostWithoutApproval(db, businessId, ["sales", "bill_of_supply"]);
        const result = runRecurringInvoices(db, businessId, today, { ids: body.ids });
        return NextResponse.json({ result, recurring: listRecurringInvoices(db, businessId, today) });
      }
      case "saveInterestSettings":
        saveInterestSettings(db, businessId, { annualRateBps: body.annualRateBps, graceDays: body.graceDays });
        return NextResponse.json({ ok: true });
      case "chargeInterest": {
        assertCan("sales");
        assertMayPostWithoutApproval(db, businessId, ["sales"]);
        const result = chargeInterest(db, businessId, { asOfDate: today, billIds: body.billIds });
        return NextResponse.json({ result }, { status: 201 });
      }
      case "createLink": {
        const token = createCustomerLink(db, businessId, body.partyId);
        return NextResponse.json({ url: `${baseUrlOf(req)}/p/${token}` }, { status: 201 });
      }
      case "revokeLink":
        revokeCustomerLink(db, businessId, body.partyId);
        return NextResponse.json({ url: null });
    }
  } catch (error) {
    return apiErrorResponse(error);
  }
}

/** Each action below is written to the edit log once it has succeeded. */
const ACTION_WORDS: Record<string, string> = { saveSchedule: "Reminder schedule changed", markReminder: "Reminder marked sent or skipped", createRecurring: "Recurring invoice added", setRecurringActive: "Recurring invoice paused or resumed", deleteRecurring: "Recurring invoice removed", saveInterestSettings: "Interest rate or days changed", createLink: "Customer view-only link made", revokeLink: "Customer view-only link stopped" };

export async function POST(req: NextRequest) {
  const copy = req.clone() as NextRequest;
  const res = await handlePost(req);
  if (res.status < 300) await logApiAction(new NextRequest(copy), "getting_paid", ACTION_WORDS);
  return res;
}
