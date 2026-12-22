import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { ValidationError } from "@/lib/accounting/errors.ts";
import { apiErrorResponse, assertCan, requireApiAuth } from "@/lib/api-utils.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { buildExcelBuffer } from "@/lib/services/reports.ts";
import { definitionNeedsAccountsAccess, normaliseDefinition, reportToSheet, runReport } from "@/lib/services/report-builder.ts";

/**
 * Runs a report from the builder, as a page of rows or as an Excel file. It only reads, so a
 * view-only person may use it; the definition is sent in the body because it can be long.
 */
const schema = z.object({
  definition: z.unknown(),
  page: z.number().int().min(1).max(100000).optional(),
  format: z.enum(["rows", "xlsx"]).optional(),
  title: z.string().max(80).optional(),
});

export async function POST(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const features = getFeatureSwitches(db, businessId);
    if (!features.insights) throw new ValidationError("Insight and automation is switched off. Switch it on in Settings > Customise > Features.");
    const body = schema.parse(await req.json());
    if (definitionNeedsAccountsAccess(normaliseDefinition(body.definition, features))) assertCan("reportsFinancial");
    if (body.format === "xlsx") {
      const result = runReport(db, businessId, body.definition, features, { all: true });
      const sheet = reportToSheet(result);
      const title = (body.title ?? "").trim() || "Custom report";
      const buf = await buildExcelBuffer(title, sheet.columns, sheet.rows);
      const fileName = `${title.replace(/[^A-Za-z0-9 _-]+/g, "").trim().replace(/\s+/g, "-").toLowerCase() || "custom-report"}-${result.period.fromDate}-to-${result.period.toDate}.xlsx`;
      return new NextResponse(new Uint8Array(buf), {
        status: 200,
        headers: {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="${fileName}"`,
        },
      });
    }
    return NextResponse.json(runReport(db, businessId, body.definition, features, { page: body.page ?? 1, pageSize: 50 }));
  } catch (error) {
    return apiErrorResponse(error);
  }
}
