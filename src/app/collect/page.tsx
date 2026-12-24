import { SwitchedOff } from "@/components/ui/switched-off";
import { pageActor } from "@/lib/request-context.ts";
import { postingRefusal } from "@/lib/services/approvals.ts";
import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getTodayIST } from "@/lib/accounting/dates.ts";
import { formatDateDDMMYYYY, formatINR } from "@/lib/accounting/money.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import {
  ensureDailyReminderRun,
  getInterestDue,
  getReminderSchedule,
  listOpenReceivableBills,
  listRecurringInvoices,
  listReminders,
} from "@/lib/services/collect.ts";
import { InterestTab, RecurringTab, RemindersTab } from "@/components/collect/collect-client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { PaginationBar } from "@/components/ui/pagination-bar";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export const dynamic = "force-dynamic";

const TABS = [
  { key: "reminders", label: "Reminders" },
  { key: "recurring", label: "Recurring invoices" },
  { key: "interest", label: "Interest on overdue bills" },
] as const;
const KIND_WORDS: Record<string, string> = { before_due: "Before due", on_due: "Due today", after_due: "Overdue" };
const CHANNEL_WORDS: Record<string, string> = { whatsapp: "WhatsApp", email: "Email", other: "Marked sent" };

export default async function CollectPage({ searchParams }: { searchParams: Promise<{ tab?: string; show?: string; page?: string }> }) {
  const sp = await searchParams;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  if (!getFeatureSwitches(db, businessId).gettingPaid) return <SwitchedOff feature="gettingPaid" />;
  const tab = TABS.find((t) => t.key === sp.tab)?.key ?? "reminders";
  // Recurring invoices and interest post sales bills, so their buttons are shown only to those who may make them.
  const collector = pageActor();
  // The same checks the addresses make: recurring invoices may be sales invoices or bills of supply; interest is a sales invoice.
  const recurringNote = postingRefusal(db, businessId, collector, ["sales", "bill_of_supply"]);
  const interestNote = postingRefusal(db, businessId, collector, ["sales"]);
  const today = getTodayIST();
  const h = await headers();
  const baseUrl = `${h.get("x-forwarded-proto") ?? "http"}://${h.get("host") ?? "localhost"}`;
  // The day's reminders are prepared the first time this screen is opened, when the schedule is on.
  ensureDailyReminderRun(db, businessId, today, { baseUrl });
  const showLog = tab === "reminders" && sp.show === "log";
  const page = Math.max(1, Number.parseInt(sp.page ?? "1", 10) || 1);
  // Every list here is loaded one page of 50 at a time.
  const queuedPage = listReminders(db, businessId, { status: "queued", page: showLog ? 1 : page, pageSize: 50 });

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Getting paid</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          Payment reminders, invoices that repeat, and interest on overdue bills. To share a bill or a statement as a PDF, or to give a customer a view-only link, open the bill or the party.
        </p>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {TABS.map((t) => (
          <Link key={t.key} href={`/collect?tab=${t.key}`}>
            <Button size="sm" variant={t.key === tab ? "default" : "outline"}>{t.label}</Button>
          </Link>
        ))}
      </div>

      {tab === "reminders" && !showLog && (
        <RemindersTab
          initialSchedule={getReminderSchedule(db, businessId)}
          queued={queuedPage.rows}
          queuedTotal={queuedPage.totalCount}
          paging={{ page: queuedPage.page, pageSize: queuedPage.pageSize, totalPages: queuedPage.totalPages }}
          overdueCount={listOpenReceivableBills(db, businessId, today).filter((b) => b.overdueDays > 0).length}
        />
      )}

      {showLog &&
        (() => {
          const log = listReminders(db, businessId, { status: "all", page, pageSize: 50 });
          return (
            <Card className="overflow-hidden">
              <div className="flex items-center justify-between gap-2 px-4 py-3">
                <span className="text-sm font-semibold">Reminder log</span>
                <Link href="/collect?tab=reminders" className="text-xs text-[var(--color-primary)] hover:underline">Back to reminders to send</Link>
              </div>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Prepared on</TableHead>
                    <TableHead>Customer</TableHead>
                    <TableHead>Bill</TableHead>
                    <TableHead>Why</TableHead>
                    <TableHead className="text-right">Amount then (₹)</TableHead>
                    <TableHead>What happened</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {log.rows.length === 0 ? (
                    <TableRow><TableCell colSpan={6} className="text-center py-6 text-[var(--color-muted-foreground)]">No reminders have been prepared yet.</TableCell></TableRow>
                  ) : (
                    log.rows.map((r) => (
                      <TableRow key={r.id}>
                        <TableCell>{formatDateDDMMYYYY(r.runDate)}</TableCell>
                        <TableCell className="font-medium">{r.partyName}</TableCell>
                        <TableCell className="font-mono text-xs">{r.refNumber}</TableCell>
                        <TableCell>{KIND_WORDS[r.kind] ?? r.kind}</TableCell>
                        <TableCell className="tabular-nums-money">{formatINR(r.pendingPaise, { showSymbol: false })}</TableCell>
                        <TableCell>
                          <Badge variant={r.status === "sent" ? "success" : r.status === "skipped" ? "neutral" : "warning"}>
                            {r.status === "sent" ? `Sent · ${CHANNEL_WORDS[r.channel ?? "other"] ?? "Marked sent"}` : r.status === "skipped" ? "Skipped" : "Waiting to be sent"}
                          </Badge>
                          {r.actedAt && <span className="ml-2 text-xs text-[var(--color-muted-foreground)]">{formatDateDDMMYYYY(r.actedAt.slice(0, 10))}</span>}
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
              <PaginationBar page={log.page} pageSize={log.pageSize} totalCount={log.totalCount} totalPages={log.totalPages} basePath="/collect" query={{ tab: "reminders", show: "log" }} />
            </Card>
          );
        })()}

      {tab === "recurring" && <RecurringTab initial={listRecurringInvoices(db, businessId, today)} today={today} postNote={recurringNote} />}
      {tab === "interest" &&
        (() => {
          // Interest is worked out for every overdue bill (the total needs them all); the screen shows one page.
          const full = getInterestDue(db, businessId, today);
          const pageSize = 50;
          const totalPages = Math.max(1, Math.ceil(full.rows.length / pageSize));
          const current = Math.min(page, totalPages);
          return (
            <InterestTab
              initial={{
                rows: full.rows.slice((current - 1) * pageSize, current * pageSize),
                totalPaise: full.totalPaise,
                settings: full.settings,
                totalCount: full.rows.length,
                page: current,
                pageSize,
                totalPages,
              }}
              postNote={interestNote}
            />
          );
        })()}
    </div>
  );
}
