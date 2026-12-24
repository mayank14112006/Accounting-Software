import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace, type VoucherType } from "@/lib/accounting/engine.ts";
import { ForbiddenError } from "@/lib/accounting/errors.ts";
import { VOUCHER_TYPES } from "@/db/schema/accounting.ts";
import { listVouchersPaged } from "@/lib/services/vouchers.ts";
import { createVoucherSchema, estimateVoucherAmountPaise, postVoucherBody } from "@/lib/services/voucher-api.ts";
import { dryRunVoucher, requestApproval, voucherNeedsApproval } from "@/lib/services/approvals.ts";
import { can, permissionForVoucherType } from "@/lib/permissions.ts";
import { assertRoleLimits } from "@/lib/services/role-limits.ts";
import { getTodayIST } from "@/lib/accounting/dates.ts";
import { apiErrorResponse, requestActor, requireApiAuth } from "@/lib/api-utils.ts";

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const typesParam = req.nextUrl.searchParams.get("types");
    const statusParam = req.nextUrl.searchParams.get("status");
    const asked = typesParam
      ? (typesParam.split(",").filter((t) => (VOUCHER_TYPES as readonly string[]).includes(t)) as VoucherType[])
      : undefined;
    // Stage 8: a person sees only the kinds of voucher they have access to.
    const viewer = requestActor();
    const allowedTypes = (VOUCHER_TYPES as readonly VoucherType[]).filter((t) => can(viewer, permissionForVoucherType(t)));
    const types = allowedTypes.length === VOUCHER_TYPES.length ? asked : (asked ?? allowedTypes).filter((t) => allowedTypes.includes(t));
    if (types && types.length === 0) {
      return NextResponse.json({ vouchers: [], totalCount: 0, page: 1, pageSize: 50, totalPages: 1 });
    }

    const status =
      statusParam === "draft" || statusParam === "posted" || statusParam === "cancelled"
        ? statusParam
        : undefined;

    const pageParam = Number(req.nextUrl.searchParams.get("page") ?? "1");
    const pageSizeParam = Number(req.nextUrl.searchParams.get("pageSize") ?? "50");
    const sortParam = req.nextUrl.searchParams.get("sort");
    const sort =
      sortParam === "date_desc" ||
      sortParam === "date_asc" ||
      sortParam === "amount_desc" ||
      sortParam === "amount_asc" ||
      sortParam === "number_asc" ||
      sortParam === "number_desc"
        ? sortParam
        : undefined;

    const paged = listVouchersPaged(db, businessId, {
      types,
      status,
      fromDate: req.nextUrl.searchParams.get("fromDate") ?? undefined,
      toDate: req.nextUrl.searchParams.get("toDate") ?? undefined,
      search: req.nextUrl.searchParams.get("search") ?? undefined,
      page: Number.isFinite(pageParam) && pageParam > 0 ? Math.floor(pageParam) : 1,
      pageSize:
        Number.isFinite(pageSizeParam) && pageSizeParam > 0
          ? Math.min(200, Math.floor(pageSizeParam))
          : 50,
      sort,
    });
    return NextResponse.json({
      vouchers: paged.rows,
      totalCount: paged.totalCount,
      page: paged.page,
      pageSize: paged.pageSize,
      totalPages: paged.totalPages,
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
    const raw = await req.json();
    const body = createVoucherSchema.parse(raw);
    // Stage 8: the person must be allowed this kind of voucher, not only this address.
    const actor = requestActor();
    if (!can(actor, permissionForVoucherType(body.voucherType))) throw new ForbiddenError();

    // B7: a bill stopped by one of this person's limits, or by a credit limit set to Block, goes to an approver when they ask.
    const askedApproval = Boolean(body.sendForApproval) && !can(actor, "approve");
    if (!body.previewWarnings && !askedApproval) assertRoleLimits(db, businessId, actor, body, getTodayIST());
    if (!body.previewWarnings && (askedApproval || voucherNeedsApproval(db, businessId, body.voucherType)) && !can(actor, "approve")) {
      // Checked exactly as if it were being posted, then undone: nothing reaches the books until it is approved.
      const checked = dryRunVoucher(db, businessId, body);
      const request = requestApproval(db, businessId, {
        voucherType: body.voucherType,
        amountPaise: checked.amountPaise ?? estimateVoucherAmountPaise(body),
        partyId: body.partyId ?? null,
        voucherDate: body.voucherDate,
        payload: body,
        requestedBy: actor.name,
        requestedById: actor.userId ?? "owner",
      });
      return NextResponse.json(
        { pendingApproval: true, approvalId: request.id, message: "Sent for approval. It will be posted when an approver accepts it." },
        { status: 202 }
      );
    }

    const result = postVoucherBody(db, businessId, body, { allowOverCreditLimit: Boolean(body.confirmCreditLimit) && can(actor, "approve") });
    return NextResponse.json(result.json, { status: result.status });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
