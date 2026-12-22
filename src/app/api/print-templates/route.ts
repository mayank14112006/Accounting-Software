import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import {
  PRINTABLE_VOUCHER_TYPES,
  createPrintTemplate,
  deletePrintTemplate,
  listPrintTemplates,
  setDefaultPrintTemplate,
  setPartyPrintDefault,
  updatePrintTemplate,
} from "@/lib/services/print-templates.ts";
import { apiErrorResponse, requireApiAuth, logApiAction } from "@/lib/api-utils.ts";

const voucherType = z.enum(PRINTABLE_VOUCHER_TYPES);

const bodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    voucherType,
    name: z.string().max(60),
    config: z.unknown().optional(),
    isDefault: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("update"),
    id: z.string().min(1),
    name: z.string().max(60).optional(),
    config: z.unknown().optional(),
  }),
  z.object({ action: z.literal("delete"), id: z.string().min(1) }),
  z.object({ action: z.literal("setDefault"), id: z.string().min(1), isDefault: z.boolean() }),
  z.object({
    action: z.literal("setPartyDefault"),
    partyId: z.string().min(1),
    voucherType,
    templateId: z.string().min(1).nullable(),
  }),
]);

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const type = req.nextUrl.searchParams.get("voucherType") ?? undefined;
    return NextResponse.json({ templates: listPrintTemplates(db, businessId, type) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

async function handlePost(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = bodySchema.parse(await req.json());
    let template = null;
    switch (body.action) {
      case "create":
        template = createPrintTemplate(db, businessId, body);
        break;
      case "update":
        template = updatePrintTemplate(db, businessId, body.id, { name: body.name, config: body.config });
        break;
      case "delete":
        deletePrintTemplate(db, businessId, body.id);
        break;
      case "setDefault":
        template = setDefaultPrintTemplate(db, businessId, body.id, body.isDefault);
        break;
      case "setPartyDefault":
        setPartyPrintDefault(db, businessId, body.partyId, body.voucherType, body.templateId);
        break;
    }
    return NextResponse.json({ template, templates: listPrintTemplates(db, businessId) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

/** Each action below is written to the edit log once it has succeeded. */
const ACTION_WORDS: Record<string, string> = { create: "Print layout added", update: "Print layout changed", delete: "Print layout removed", setDefault: "Default print layout chosen", setPartyDefault: "Print layout chosen for a party" };

export async function POST(req: NextRequest) {
  const copy = req.clone() as NextRequest;
  const res = await handlePost(req);
  if (res.status < 300) await logApiAction(new NextRequest(copy), "print_template", ACTION_WORDS);
  return res;
}
