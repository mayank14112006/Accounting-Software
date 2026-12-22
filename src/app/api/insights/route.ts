import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getTodayIST } from "@/lib/accounting/dates.ts";
import { ValidationError } from "@/lib/accounting/errors.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { RULE_ACTIONS, RULE_TRIGGERS, createRule, deleteRule, getAlertSummary, listAlerts, listRules, runRules, setRuleActive } from "@/lib/services/insights.ts";

/** Alerts and rules. Refused while "Insight and automation" is switched off. */

const postSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("createRule"), trigger: z.string().max(40), days: z.number().int().min(0).max(365), actionKind: z.string().max(40) }),
  z.object({ action: z.literal("setRuleActive"), id: z.string().max(60), isActive: z.boolean() }),
  z.object({ action: z.literal("deleteRule"), id: z.string().max(60) }),
  z.object({ action: z.literal("runRules") }),
]);

function requireInsights(on: boolean) {
  if (!on) throw new ValidationError("Insight and automation is switched off. Switch it on in Settings > Customise > Features.");
}

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    requireInsights(getFeatureSwitches(db, businessId).insights);
    const today = getTodayIST();
    const sp = req.nextUrl.searchParams;
    if (sp.get("view") === "rules") {
      return NextResponse.json({ rules: listRules(db, businessId), triggers: RULE_TRIGGERS, actions: RULE_ACTIONS });
    }
    const summary = getAlertSummary(db, businessId, today);
    const kindParam = sp.get("kind");
    const kind = kindParam === "bill_overdue" || kindParam === "credit_limit" || kindParam === "stock_low" ? kindParam : (summary.find((s) => s.count > 0)?.kind ?? summary[0]?.kind ?? "bill_overdue");
    const page = Number(sp.get("page") ?? "1");
    return NextResponse.json({ summary, kind, ...listAlerts(db, businessId, today, { kind, page: Number.isFinite(page) && page > 0 ? page : 1, pageSize: 50 }) });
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
    requireInsights(getFeatureSwitches(db, businessId).insights);
    const body = postSchema.parse(await req.json());
    switch (body.action) {
      case "createRule":
        createRule(db, businessId, { trigger: body.trigger, days: body.days, action: body.actionKind });
        break;
      case "setRuleActive":
        setRuleActive(db, businessId, body.id, body.isActive);
        break;
      case "deleteRule":
        deleteRule(db, businessId, body.id);
        break;
      case "runRules": {
        const result = runRules(db, businessId, getTodayIST(), { baseUrl: `${req.nextUrl.protocol}//${req.nextUrl.host}` });
        return NextResponse.json({ result, rules: listRules(db, businessId) });
      }
    }
    return NextResponse.json({ rules: listRules(db, businessId) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
