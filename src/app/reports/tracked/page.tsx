import Link from "next/link";
import { ArrowLeft, Download } from "lucide-react";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getTodayIST } from "@/lib/accounting/dates.ts";
import { formatDateDDMMYYYY } from "@/lib/accounting/money.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { buildTrackedReport, listFieldJobs, type TrackedReportView } from "@/lib/services/tracked-fields.ts";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { PaginationBar } from "@/components/ui/pagination-bar";
import { PrintReportButton } from "@/components/reports/print-report-button";
import { SwitchedOff } from "@/components/ui/switched-off";
import { RegisterForm } from "@/components/reports/register-form";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export const dynamic = "force-dynamic";

const selectClass = "h-9 rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2 text-sm text-[var(--color-foreground)]";

export default async function TrackedReportsPage({ searchParams }: { searchParams: Promise<{ view?: string; field?: string; q?: string; days?: string; page?: string; status?: string }> }) {
  const sp = await searchParams;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  const jobs = listFieldJobs(db, businessId);
  // With stock switched off the stock reports are hidden, but document numbers are still kept.
  const stockOn = getFeatureSwitches(db, businessId).stock;
  if (!stockOn && !jobs.some((j) => j.job === "once" || j.job === "issued")) return <SwitchedOff feature="stock" />;
  const usable = jobs.filter((j) => j.job !== "info" && j.job !== "qty");
  const has = (list: string[]) => usable.some((j) => list.includes(j.job) && (stockOn || j.job === "once" || j.job === "issued"));
  const views = [
    { key: "stock", label: "Stock by field", show: has(["piece", "lot", "kind", "place", "measure"]), jobs: ["piece", "lot", "kind", "place"] },
    { key: "numbers", label: "Numbers in stock", show: has(["piece"]), jobs: ["piece"] },
    { key: "expiry", label: "Lots near expiry", show: has(["lot"]), jobs: [] as string[] },
    { key: "register", label: "Not yet billed", show: has(["once", "issued"]), jobs: ["once", "issued"] },
    { key: "life", label: "One lot or number", show: has(["piece", "lot"]), jobs: ["piece", "lot"] },
  ].filter((v) => v.show);
  const today = getTodayIST();
  const view = views.find((v) => v.key === sp.view) ?? views[0];
  const page = Math.max(1, Number.parseInt(sp.page ?? "1", 10) || 1);
  const days = Math.min(3650, Math.max(1, Number.parseInt(sp.days ?? "60", 10) || 60));
  const q = sp.q?.trim() ?? "";
  const status = sp.status === "used" || sp.status === "free" ? sp.status : undefined;

  if (!view) {
    return (
      <div className="space-y-4">
        <Link href="/reports" className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Reports</span>
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">Tracked fields</h1>
        <Card className="p-4 text-sm">
          No bill-line field is tied to stock yet. Give a field a job (a number for each piece, a lot, a size, a place, a document number) under{" "}
          <Link className="text-[var(--color-primary)] hover:underline" href="/settings/customise">Settings &gt; Customise &gt; Your fields</Link>, or switch on a ready-made pack under{" "}
          <Link className="text-[var(--color-primary)] hover:underline" href="/settings/trade-packs">Settings &gt; Trade packs</Link>.
        </Card>
      </div>
    );
  }

  const fieldChoices = usable.filter((j) => view.jobs.includes(j.job));
  const fieldKey = fieldChoices.find((f) => f.fieldKey === sp.field)?.fieldKey ?? (view.key === "stock" ? "" : (fieldChoices[0]?.fieldKey ?? ""));
  const report = buildTrackedReport(db, businessId, view.key as TrackedReportView, { fieldKey: fieldKey || undefined, search: q || undefined, days, status, page, pageSize: 50, asOf: today });
  const query: Record<string, string> = { view: view.key };
  if (fieldKey) query.field = fieldKey;
  if (q) query.q = q;
  if (sp.days) query.days = String(days);
  if (status) query.status = status;
  const exportHref = `/api/tracked/export?${new URLSearchParams(query).toString()}`;
  const totalPages = Math.max(1, Math.ceil(report.totalCount / report.pageSize));

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <Link href="/reports" className="no-print inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Reports</span>
          </Link>
          <h1 className="text-xl font-semibold tracking-tight">Tracked fields</h1>
          <p className="text-sm text-[var(--color-muted-foreground)]">{report.title}, as on {formatDateDDMMYYYY(today)}.</p>
        </div>
        <div className="no-print flex flex-wrap gap-2">
          <a href={exportHref}>
            <Button variant="outline" size="sm"><Download className="h-3.5 w-3.5" /><span>Excel</span></Button>
          </a>
          <PrintReportButton />
        </div>
      </div>

      <div className="no-print flex flex-wrap gap-1.5">
        {views.map((v) => (
          <Link key={v.key} href={`/reports/tracked?view=${v.key}`}>
            <Button size="sm" variant={v.key === view.key ? "default" : "outline"}>{v.label}</Button>
          </Link>
        ))}
      </div>

      <form method="GET" className="no-print flex flex-wrap items-end gap-2">
        <input type="hidden" name="view" value={view.key} />
        {fieldChoices.length > 0 && (
          <div className="space-y-1">
            <label className="block text-xs text-[var(--color-muted-foreground)]" htmlFor="tr-field">Field</label>
            <select id="tr-field" name="field" defaultValue={fieldKey} className={selectClass}>
              {view.key === "stock" && <option value="">Every combination</option>}
              {fieldChoices.map((f) => <option key={f.fieldKey} value={f.fieldKey}>{f.label}</option>)}
            </select>
          </div>
        )}
        {view.key === "expiry" && (
          <div className="space-y-1">
            <label className="block text-xs text-[var(--color-muted-foreground)]" htmlFor="tr-days">Expiring within (days)</label>
            <Input id="tr-days" name="days" inputMode="numeric" defaultValue={String(days)} className="w-28" />
          </div>
        )}
        {view.key === "register" && (
          <div className="space-y-1">
            <label className="block text-xs text-[var(--color-muted-foreground)]" htmlFor="tr-status">Show</label>
            <select id="tr-status" name="status" defaultValue={status ?? ""} className={selectClass}>
              <option value="">Usual</option>
              <option value="free">Not yet billed</option>
              <option value="used">Billed</option>
            </select>
          </div>
        )}
        {(view.key === "numbers" || view.key === "register" || view.key === "life") && (
          <div className="space-y-1">
            <label className="block text-xs text-[var(--color-muted-foreground)]" htmlFor="tr-q">{view.key === "life" ? "The lot or number" : "Search"}</label>
            <Input id="tr-q" name="q" defaultValue={q} className="w-56" placeholder={view.key === "life" ? "Type it in full" : undefined} />
          </div>
        )}
        <Button type="submit" size="sm" variant="outline">Show</Button>
      </form>

      {view.key === "register" && fieldChoices.find((f) => f.fieldKey === fieldKey)?.job === "issued" && (
        <RegisterForm fieldKey={fieldKey} label={fieldChoices.find((f) => f.fieldKey === fieldKey)!.label} today={today} />
      )}

      <Card className="overflow-hidden">
        {report.rows.length === 0 ? (
          <div className="p-4 text-sm text-[var(--color-muted-foreground)]">{view.key === "life" && !q ? "Type a lot or a number above to see everything that happened to it." : "Nothing to show."}</div>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  {report.columns.map((c) => <TableHead key={c.key} className={c.numeric ? "text-right" : ""}>{c.header}</TableHead>)}
                </TableRow>
              </TableHeader>
              <TableBody>
                {report.rows.map((r, i) => (
                  <TableRow key={i}>
                    {report.columns.map((c, ci) => {
                      const v = r[c.key];
                      const text = v === null || v === undefined ? "" : typeof v === "number" ? v.toLocaleString("en-IN", c.header.includes("₹") ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumFractionDigits: 3 }) : String(v);
                      return (
                        <TableCell key={c.key} className={c.numeric ? "text-right tabular-nums-money" : ""}>
                          {ci === 0 && r._href ? <Link className="text-[var(--color-primary)] hover:underline" href={r._href}>{text}</Link> : text}
                        </TableCell>
                      );
                    })}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Card>
      {totalPages > 1 && <PaginationBar basePath="/reports/tracked" query={query} page={report.page} totalPages={totalPages} totalCount={report.totalCount} pageSize={report.pageSize} />}
    </div>
  );
}
