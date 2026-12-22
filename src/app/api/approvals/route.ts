import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { apiErrorResponse, assertCan, requestActor, requireApiAuth } from "@/lib/api-utils.ts";
import { can } from "@/lib/permissions.ts";
import { APPROVAL_VOUCHER_TYPES, decideApproval, describeApproval, getApprovalSettings, listApprovals, saveApprovalSettings } from "@/lib/services/approvals.ts";
import { ForbiddenError } from "@/lib/accounting/errors.ts";

const postSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("decide"), id: z.string().max(60), decision: z.enum(["approve", "reject"]), note: z.string().max(300).optional().nullable() }),
  z.object({ action: z.literal("saveSettings"), voucherTypes: z.array(z.string().max(30)).max(20) }),
]);

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const actor = requestActor();
    const approver = can(actor, "approve");
    const id = req.nextUrl.searchParams.get("id");
    if (id) {
      const detail = describeApproval(db, businessId, id);
      // Someone who cannot approve sees only what they sent themselves.
      if (!approver && detail.request.requestedById !== (actor.userId ?? "owner")) throw new ForbiddenError();
      return NextResponse.json(detail);
    }
    const statusParam = req.nextUrl.searchParams.get("status");
    const status = statusParam === "pending" || statusParam === "approved" || statusParam === "rejected" ? statusParam : undefined;
    const page = Number(req.nextUrl.searchParams.get("page") ?? "1");
    const list = listApprovals(db, businessId, {
      status,
      requestedById: approver ? undefined : (actor.userId ?? "owner"),
      page: Number.isFinite(page) && page > 0 ? page : 1,
      pageSize: 50,
    });
    return NextResponse.json({
      ...list,
      canApprove: approver,
      settings: getApprovalSettings(db, businessId),
      voucherTypes: APPROVAL_VOUCHER_TYPES,
      canChangeSettings: can(actor, "settings"),
    });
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
    const body = postSchema.parse(await req.json());
    if (body.action === "saveSettings") {
      assertCan("settings");
      return NextResponse.json({ settings: saveApprovalSettings(db, businessId, body) });
    }
    assertCan("approve");
    const request = decideApproval(db, businessId, body.id, { decision: body.decision, note: body.note, decidedBy: requestActor().name });
    return NextResponse.json({ request });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
