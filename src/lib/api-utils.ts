import { plainAiError } from "@/lib/ai/gemini.ts";
import { NextRequest, NextResponse } from "next/server";
import { ZodError } from "zod";
import { AccountingError, ForbiddenError } from "./accounting/errors.ts";
import { AUTH_COOKIE_NAME } from "./auth.ts";
import { allows, apiRule, can, isReadOnly, openingBalanceRefusal, permissionForTradeSide, voucherChangeRefusal, type Actor, type Permission } from "./permissions.ts";
import { getTodayIST } from "./accounting/dates.ts";
import { getDb, type AppDb } from "@/db/index.ts";
import { ensureDefaultWorkspace, writeAuditLog } from "./accounting/engine.ts";
import { APPROVAL_VOUCHER_TYPES, getApprovalSettings } from "./services/approvals.ts";
import { COMPANY_COOKIE_NAME, currentActor, enterRequest, resolveCompanyId } from "./request-context.ts";
import { actorFromToken } from "./team.ts";

/**
 * The guard at the top of every protected `/api/*` route. It checks, against the main database:
 * 1. that the sign-in cookie is genuine and still valid;
 * 2. that this person's permissions allow this address and method (src/lib/permissions.ts);
 * 3. that a view-only person is not changing anything;
 * and then records who is asking and which company they are working in for the rest of the request.
 * Returns the refusal to send back, or `null` when the request may go ahead.
 */
export function requireApiAuth(req: NextRequest): NextResponse | null {
  let actor: ReturnType<typeof actorFromToken>;
  try {
    actor = actorFromToken(req.cookies.get(AUTH_COOKIE_NAME)?.value);
  } catch {
    actor = null;
  }
  if (!actor) {
    return NextResponse.json({ error: "Please sign in to continue." }, { status: 401 });
  }
  const method = req.method.toUpperCase();
  const pathname = req.nextUrl.pathname;
  const rule = apiRule(method, pathname, req.nextUrl.search);
  if (!allows(rule, actor)) {
    return NextResponse.json({ error: "You do not have access to this. Ask the owner if you need it.", code: "FORBIDDEN" }, { status: 403 });
  }
  const changes = method !== "GET" && method !== "HEAD";
  // A view-only person may still set their own display choices, choose a company, and run a report (which only reads).
  const readOnlyAllowed = ["/api/preferences", "/api/team/companies/switch", "/api/report-builder/run"];
  if (changes && isReadOnly(actor) && !readOnlyAllowed.includes(pathname)) {
    return NextResponse.json({ error: "Your sign-in is view only, so changes are not allowed.", code: "FORBIDDEN" }, { status: 403 });
  }
  const companyId = resolveCompanyId(actor, req.cookies.get(COMPANY_COOKIE_NAME)?.value);
  if (!companyId) {
    return NextResponse.json({ error: "You have not been given a company to work in. Ask the owner.", code: "FORBIDDEN" }, { status: 403 });
  }
  enterRequest({ actor, companyId });
  return null;
}

/** The signed-in person for the request being handled (after `requireApiAuth`). */
export function requestActor(): Actor {
  const actor = currentActor();
  if (!actor) throw new ForbiddenError("Please sign in to continue.");
  return actor;
}

/** Refuses a change to a posted voucher the signed-in person may not make. */
export function assertMayChangeVoucher(voucher: { voucherType: string; voucherDate: string }, needsApproval: boolean): void {
  const refusal = voucherChangeRefusal(requestActor(), voucher, getTodayIST(), needsApproval);
  if (refusal) throw new ForbiddenError(refusal);
}

/**
 * Screens that post vouchers in bulk or in one step (counter billing, uploads, recurring
 * invoices and the like) cannot file an approval request. Where the kind of voucher they post
 * needs approval, they are open only to an approver, so approval can never be side-stepped.
 */
export function assertMayPostWithoutApproval(db: AppDb, businessId: string, voucherTypes: string[]): void {
  const actor = requestActor();
  if (can(actor, "approve")) return;
  const needing = getApprovalSettings(db, businessId).voucherTypes;
  const hit = APPROVAL_VOUCHER_TYPES.find((t) => voucherTypes.includes(t.type) && needing.includes(t.type));
  if (hit) {
    throw new ForbiddenError(`${hit.label} need approval before they are posted, so this can be done only by someone who can approve.`);
  }
}

/** Refuses work on a sales-side or purchase-side document the signed-in person has no access to. */
export function assertCanTradeSide(side: string): void {
  if (!can(requestActor(), permissionForTradeSide(side))) throw new ForbiddenError();
}

/** Refuses cancelling a set of posted vouchers (for example undoing a bank import) unless each one may be changed. */
export function assertMayChangeVouchers(db: AppDb, businessId: string, list: Array<{ voucherType: string; voucherDate: string }>): void {
  const needing = new Set<string>(getApprovalSettings(db, businessId).voucherTypes);
  for (const v of list) assertMayChangeVoucher(v, needing.has(v.voucherType));
}

/** Refuses entering or changing an opening balance unless the person may post a journal dated at the start of the year. */
export function assertMayEnterOpeningBalance(db: AppDb, businessId: string): void {
  const refusal = openingBalanceRefusal(requestActor(), getApprovalSettings(db, businessId).voucherTypes.includes("journal"));
  if (refusal) throw new ForbiddenError(refusal);
}

/** Refuses the request unless the signed-in person holds the permission. */
export function assertCan(permission: Permission): void {
  if (!can(requestActor(), permission)) throw new ForbiddenError();
}

export function apiErrorResponse(error: unknown) {
  if (error instanceof ZodError) {
    const first = error.issues[0];
    return NextResponse.json(
      {
        error: first?.message ?? "Validation failed",
        issues: error.issues,
      },
      { status: 400 }
    );
  }
  if (error instanceof AccountingError) {
    return NextResponse.json(
      { error: error.message, code: error.code, ...((error as { canSendForApproval?: boolean }).canSendForApproval ? { canSendForApproval: true } : {}) },
      { status: error.statusCode }
    );
  }
  console.error("API error:", error);
  return NextResponse.json(
    { error: error instanceof Error && /^Gemini/.test(error.name) ? plainAiError(error) : "Something went wrong. Please retry." },
    { status: 500 }
  );
}

/**
 * Writes an edit-log entry for a settings or document action that has no voucher behind it
 * (a transfer, a price list, a print layout, a customer link...). Called by the address after the
 * action has succeeded, with a copy of the request. `words` gives each action in plain words;
 * an action not listed is not logged here (it is logged elsewhere, or changes nothing).
 */
export async function logApiAction(req: NextRequest, entityType: string, words: Record<string, string>): Promise<void> {
  try {
    if (requireApiAuth(req)) return;
    const body = (await req.json()) as { action?: unknown; id?: unknown; partyId?: unknown; itemId?: unknown; name?: unknown };
    const action = typeof body.action === "string" ? body.action : "";
    const text = words[action];
    if (!text) return;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const subject = [body.id, body.partyId, body.itemId].find((x) => typeof x === "string" && x) as string | undefined;
    const named = typeof body.name === "string" && body.name.trim() ? `: ${body.name.trim().slice(0, 80)}` : "";
    writeAuditLog(db, {
      businessId,
      entityType,
      entityId: subject ?? action,
      action: /^(delete|remove|revoke)/i.test(action) ? "delete" : /^create/i.test(action) ? "create" : "alter",
      reason: `${text}${named}`,
    });
  } catch {
    // The action itself has already succeeded; it is not undone because its log line could not be written.
  }
}
