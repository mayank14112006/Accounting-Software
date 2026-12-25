import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getTodayIST } from "@/lib/accounting/dates.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";
import { buildExcelBuffer } from "@/lib/services/reports.ts";
import { buildTrackedReport, type TrackedReportView } from "@/lib/services/tracked-fields.ts";

const VIEWS = new Set(["stock", "numbers", "expiry", "register", "life"]);

/** A tracked field report as an Excel file: the same rows as on the screen, all pages. */
export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const q = req.nextUrl.searchParams;
    const view = (VIEWS.has(q.get("view") ?? "") ? q.get("view") : "stock") as TrackedReportView;
    const status = q.get("status");
    const report = buildTrackedReport(db, businessId, view, {
      fieldKey: q.get("field") ?? undefined,
      search: q.get("q") ?? undefined,
      days: Math.min(3650, Math.max(1, Number.parseInt(q.get("days") ?? "60", 10) || 60)),
      status: status === "free" || status === "used" ? status : undefined,
      page: 1,
      pageSize: 5000,
      asOf: getTodayIST(),
    });
    const buf = await buildExcelBuffer(
      report.title,
      report.columns.map((c) => ({ header: c.header, key: c.key, width: c.numeric ? 14 : 24 })),
      report.rows.map((r) => Object.fromEntries(report.columns.map((c) => [c.key, r[c.key] ?? null])))
    );
    return new NextResponse(new Uint8Array(buf), {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="tracked-${view}-${getTodayIST()}.xlsx"`,
      },
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
