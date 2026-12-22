import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listEditLogPaged } from "@/lib/services/year-end.ts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { PaginationBar } from "@/components/ui/pagination-bar";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export const dynamic = "force-dynamic";

const ACTION_WORDS: Record<string, string> = {
  create: "Created",
  alter: "Changed",
  cancel: "Cancelled",
  delete: "Deleted",
  lock: "Locked",
  unlock: "Unlocked",
  import: "Posted from upload",
  undo: "Upload undone",
};

function whenIST(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(d);
}

export default async function EditLogPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; fromDate?: string; toDate?: string; search?: string }>;
}) {
  const sp = await searchParams;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  const isDate = (s?: string) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : undefined);
  const fromDate = isDate(sp.fromDate);
  const toDate = isDate(sp.toDate);
  const search = sp.search?.trim() ?? "";
  const paged = listEditLogPaged(db, businessId, { page: Math.max(1, Number.parseInt(sp.page ?? "1", 10) || 1), fromDate, toDate, search });
  const query: Record<string, string> = {};
  if (fromDate) query.fromDate = fromDate;
  if (toDate) query.toDate = toDate;
  if (search) query.search = search;

  return (
    <div className="space-y-4">
      <div>
        <Link href="/reports" className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Reports</span>
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">Edit log</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          Every entry made, changed, cancelled, locked or imported, with the date and time. The log is always on: it cannot be switched off, changed or deleted.
        </p>
      </div>

      <form method="GET" className="flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <label className="text-xs text-[var(--color-muted-foreground)]" htmlFor="el-from">From</label>
          <Input id="el-from" name="fromDate" type="date" defaultValue={fromDate ?? ""} className="w-40" />
        </div>
        <div className="space-y-1">
          <label className="text-xs text-[var(--color-muted-foreground)]" htmlFor="el-to">To</label>
          <Input id="el-to" name="toDate" type="date" defaultValue={toDate ?? ""} className="w-40" />
        </div>
        <div className="space-y-1">
          <label className="text-xs text-[var(--color-muted-foreground)]" htmlFor="el-search">Search</label>
          <Input id="el-search" name="search" defaultValue={search} placeholder="Voucher number, party, item or reason" className="w-64" />
        </div>
        <Button type="submit" variant="outline" size="sm">Apply</Button>
      </form>

      <Card className="overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Date and time</TableHead>
              <TableHead>What happened</TableHead>
              <TableHead>To what</TableHead>
              <TableHead>By</TableHead>
              <TableHead>Reason</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {paged.rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="text-center py-8 text-[var(--color-muted-foreground)]">No entries match.</TableCell>
              </TableRow>
            ) : (
              paged.rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="whitespace-nowrap">{whenIST(r.createdAt)}</TableCell>
                  <TableCell>
                    <Badge variant={r.action === "cancel" || r.action === "delete" ? "danger" : r.action === "alter" ? "warning" : "neutral"}>
                      {ACTION_WORDS[r.action] ?? "Changed"}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    {r.href ? (
                      <Link href={r.href} className="text-[var(--color-primary)] hover:underline">{r.subject}</Link>
                    ) : (
                      r.subject
                    )}
                  </TableCell>
                  <TableCell>{r.actorName}</TableCell>
                  <TableCell className="text-xs max-w-xs">{r.reason ?? "—"}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
        <PaginationBar page={paged.page} pageSize={paged.pageSize} totalCount={paged.totalCount} totalPages={paged.totalPages} basePath="/reports/edit-log" query={query} />
      </Card>
    </div>
  );
}
