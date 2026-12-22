"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { PaginationBar } from "@/components/ui/pagination-bar";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { SearchCombobox, type ComboboxOption } from "@/components/ui/search-combobox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatBps, formatDateDDMMYYYY, formatINR, parseQtyToMilli, parseRateToTenK } from "@/lib/accounting/money";
import type { InterestRow, InterestSettings, RecurringDTO, ReminderRow, ReminderSchedule } from "@/lib/services/collect";

async function postCollect(body: Record<string, unknown>): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
  try {
    const res = await fetch("/api/collect", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json();
    if (!res.ok) return { ok: false, error: data.error ?? "That could not be saved. Please try again." };
    return { ok: true, data };
  } catch {
    return { ok: false, error: "That could not be saved. Check that the app is running and try again." };
  }
}

function Notice({ msg, err }: { msg: string | null; err: string | null }) {
  return (
    <>
      {msg && <div role="status" className="rounded-[6px] border border-[#bbf7d0] bg-[var(--color-success-soft)] px-3 py-2 text-xs text-[var(--color-success)]">{msg}</div>}
      {err && <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">{err}</div>}
    </>
  );
}

const KIND_WORDS = { before_due: "Before due", on_due: "Due today", after_due: "Overdue" } as const;

/* --------------------------------- Reminders --------------------------------- */

export function RemindersTab({
  initialSchedule,
  queued,
  queuedTotal,
  overdueCount,
  paging,
}: {
  initialSchedule: ReminderSchedule;
  queued: ReminderRow[];
  /** How many reminders are waiting in all; the list shows one page of them. */
  queuedTotal: number;
  overdueCount: number;
  paging: { page: number; pageSize: number; totalPages: number };
}) {
  const router = useRouter();
  const [schedule, setSchedule] = React.useState(initialSchedule);
  const [before, setBefore] = React.useState(String(initialSchedule.beforeDays));
  const [every, setEvery] = React.useState(String(initialSchedule.afterEveryDays));
  const [rows, setRows] = React.useState(queued);
  const [total, setTotal] = React.useState(queuedTotal);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [msg, setMsg] = React.useState<string | null>(null);
  const [err, setErr] = React.useState<string | null>(null);
  const [openMessage, setOpenMessage] = React.useState<string | null>(null);

  React.useEffect(() => {
    setRows(queued);
    setTotal(queuedTotal);
  }, [queued, queuedTotal]);

  const save = async (patch: Partial<ReminderSchedule>, key: string) => {
    setBusy(key);
    setErr(null);
    setMsg(null);
    const res = await postCollect({ action: "saveSchedule", ...patch });
    setBusy(null);
    if (!res.ok) return setErr(res.error);
    setSchedule(res.data.schedule as ReminderSchedule);
    setMsg("Schedule saved.");
  };

  const runNow = async () => {
    setBusy("run");
    setErr(null);
    setMsg(null);
    const res = await postCollect({ action: "runReminders" });
    setBusy(null);
    if (!res.ok) return setErr(res.error);
    const result = res.data.result as { ran: boolean; queued: number };
    // The list itself is reloaded from the server, one page at a time.
    setMsg(result.queued > 0 ? `${result.queued} reminder(s) prepared. Send them from the list below.` : "No new reminders are due today.");
    router.refresh();
  };

  const marking = React.useRef(new Set<string>());
  const mark = async (r: ReminderRow, status: "sent" | "skipped", channel?: "whatsapp" | "email" | "other") => {
    // A second click on the same reminder while the first is being saved does nothing.
    if (marking.current.has(r.id)) return;
    marking.current.add(r.id);
    setBusy(`m-${r.id}`);
    setErr(null);
    const res = await postCollect({ action: "markReminder", id: r.id, status, channel: channel ?? null });
    marking.current.delete(r.id);
    setBusy(null);
    if (!res.ok) return setErr(`${res.error} The reminder is still in the list; mark it sent again once the message has gone.`);
    setRows((prev) => prev.filter((x) => x.id !== r.id));
    setTotal((t) => Math.max(0, t - 1));
    // When the page has been worked through, bring in the next reminders.
    if (rows.length <= 1 && total > 1) router.refresh();
  };

  const waUrl = (r: ReminderRow) => {
    const digits = (r.partyPhone ?? "").replace(/\D/g, "");
    if (digits.length < 10) return null;
    return `https://wa.me/${digits.length === 10 ? `91${digits}` : digits}?text=${encodeURIComponent(r.message)}`;
  };
  const mailUrl = (r: ReminderRow) =>
    r.partyEmail ? `mailto:${r.partyEmail}?subject=${encodeURIComponent(`Payment reminder: ${r.refNumber}`)}&body=${encodeURIComponent(r.message)}` : null;

  return (
    <div className="space-y-4">
      <Notice msg={msg} err={err} />
      <Card>
        <CardHeader>
          <CardTitle className="text-[var(--color-foreground)] font-semibold">Reminder schedule</CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-2 space-y-3 text-sm">
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              role="switch"
              aria-label="Prepare reminders on this schedule"
              className="mt-1"
              checked={schedule.enabled}
              disabled={busy === "enabled"}
              onChange={(e) => void save({ enabled: e.target.checked }, "enabled")}
            />
            <span>
              <span className="font-medium">Prepare reminders on this schedule</span>
              <span className="block text-xs text-[var(--color-muted-foreground)]">
                {schedule.enabled
                  ? "On. Reminders are prepared once a day when the app is opened. You send each one yourself with one click; nothing goes out on its own."
                  : "Off. No reminders are prepared and nothing is sent."}
              </span>
            </span>
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={schedule.beforeDue} disabled={busy !== null} onChange={(e) => void save({ beforeDue: e.target.checked }, "b")} />
              <span>Before the due date, by</span>
              <Input className="h-8 w-14 text-xs tabular-nums-money" aria-label="Days before the due date" inputMode="numeric" value={before} onChange={(e) => setBefore(e.target.value)} />
              <span>days</span>
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={schedule.onDue} disabled={busy !== null} onChange={(e) => void save({ onDue: e.target.checked }, "o")} />
              <span>On the due date</span>
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={schedule.afterDue} disabled={busy !== null} onChange={(e) => void save({ afterDue: e.target.checked }, "a")} />
              <span>After the due date, every</span>
              <Input className="h-8 w-14 text-xs tabular-nums-money" aria-label="Days between reminders after the due date" inputMode="numeric" value={every} onChange={(e) => setEvery(e.target.value)} />
              <span>days</span>
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy === "days" || (Number(before) === schedule.beforeDays && Number(every) === schedule.afterEveryDays)}
              onClick={() => void save({ beforeDays: Number.parseInt(before, 10) || 0, afterEveryDays: Number.parseInt(every, 10) || 0 }, "days")}
            >
              {busy === "days" ? "Saving..." : "Save days"}
            </Button>
            <Button size="sm" disabled={!schedule.enabled || busy === "run"} onClick={() => void runNow()}>
              {busy === "run" ? "Preparing..." : "Prepare today's reminders now"}
            </Button>
            <span className="text-xs text-[var(--color-muted-foreground)]">
              {overdueCount} bill(s) are overdue today.{" "}
              <Link href="/reports/outstanding-receivable" className="text-[var(--color-primary)] hover:underline">See ageing</Link>
            </span>
          </div>
        </CardContent>
      </Card>

      <Card className="overflow-hidden">
        <CardHeader className="flex-row items-center justify-between gap-2">
          <CardTitle className="text-[var(--color-foreground)] font-semibold">
            Reminders to send ({total.toLocaleString("en-IN")})
          </CardTitle>
          <Link href="/collect?tab=reminders&show=log" className="text-xs text-[var(--color-primary)] hover:underline">See the log</Link>
        </CardHeader>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Customer</TableHead>
              <TableHead>Bill</TableHead>
              <TableHead>Why</TableHead>
              <TableHead>Due</TableHead>
              <TableHead className="text-right">To receive (₹)</TableHead>
              <TableHead className="text-right">Send</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="text-center py-6 text-[var(--color-muted-foreground)]">
                  {schedule.enabled ? "Nothing is waiting to be sent." : "The schedule is off, so no reminders are prepared."}
                </TableCell>
              </TableRow>
            ) : (
              rows.map((r) => {
                const wa = waUrl(r);
                const mail = mailUrl(r);
                const paid = r.pendingNowPaise === 0;
                return (
                  <React.Fragment key={r.id}>
                    <TableRow>
                      <TableCell className="font-medium">
                        <Link href={`/parties/${r.partyId}`} className="hover:text-[var(--color-primary)]">{r.partyName}</Link>
                      </TableCell>
                      <TableCell className="font-mono text-xs">{r.refNumber}</TableCell>
                      <TableCell>
                        <Badge variant={r.kind === "after_due" ? "danger" : "warning"}>{KIND_WORDS[r.kind]}</Badge>
                        {paid && <Badge variant="success" className="ml-1">Paid since</Badge>}
                      </TableCell>
                      <TableCell>{formatDateDDMMYYYY(r.dueDate)}</TableCell>
                      <TableCell className="tabular-nums-money">{formatINR(r.pendingNowPaise, { showSymbol: false })}</TableCell>
                      <TableCell className="text-right whitespace-nowrap space-x-1">
                        <Button size="sm" variant="ghost" className="h-7 px-2 text-[11px]" aria-expanded={openMessage === r.id} onClick={() => setOpenMessage(openMessage === r.id ? null : r.id)}>
                          Message
                        </Button>
                        {wa && !paid && (
                          <a href={wa} target="_blank" rel="noopener noreferrer" onClick={() => void mark(r, "sent", "whatsapp")}>
                            <Button size="sm" variant="outline" className="h-7 px-2 text-[11px]">WhatsApp</Button>
                          </a>
                        )}
                        {mail && !paid && (
                          <a href={mail} onClick={() => void mark(r, "sent", "email")}>
                            <Button size="sm" variant="outline" className="h-7 px-2 text-[11px]">Email</Button>
                          </a>
                        )}
                        {!paid && (
                          <Button size="sm" variant="ghost" className="h-7 px-2 text-[11px]" disabled={busy === `m-${r.id}`} onClick={() => void mark(r, "sent", "other")}>
                            Mark sent
                          </Button>
                        )}
                        <Button size="sm" variant="ghost" className="h-7 px-2 text-[11px]" disabled={busy === `m-${r.id}`} onClick={() => void mark(r, "skipped")}>
                          Skip
                        </Button>
                      </TableCell>
                    </TableRow>
                    {openMessage === r.id && (
                      <TableRow>
                        <TableCell colSpan={6} className="bg-[var(--color-surface-muted)]">
                          <pre className="whitespace-pre-wrap text-xs font-sans">{r.message}</pre>
                          {!wa && !mail && (
                            <p className="mt-1 text-[11px] text-[var(--color-warning)]">
                              This customer has no phone number or email saved. Add one on the party, or copy the message.
                            </p>
                          )}
                        </TableCell>
                      </TableRow>
                    )}
                  </React.Fragment>
                );
              })
            )}
          </TableBody>
        </Table>
        {total > paging.pageSize && (
          <PaginationBar page={paging.page} pageSize={paging.pageSize} totalCount={total} totalPages={Math.max(paging.totalPages, Math.ceil(total / paging.pageSize))} basePath="/collect" query={{ tab: "reminders" }} />
        )}
      </Card>
    </div>
  );
}

/* ----------------------------- Recurring invoices ----------------------------- */

interface ItemHit {
  id: string;
  name: string;
  unitCode: string;
  gstRateBps: number;
  saleRateTenK: number;
}
interface LineDraft {
  key: string;
  itemId: string;
  itemLabel: string;
  qty: string;
  rate: string;
  gstRateBps: number;
}
const FREQ_WORDS = { weekly: "Every week", monthly: "Every month", quarterly: "Every 3 months", yearly: "Every year" } as const;
const newKey = () => Math.random().toString(36).slice(2, 10);
const emptyLine = (): LineDraft => ({ key: newKey(), itemId: "", itemLabel: "", qty: "1", rate: "", gstRateBps: 1800 });

export function RecurringTab({ initial, today, canPost = true }: { initial: RecurringDTO[]; today: string; /** False for someone who may not make sales bills: the "create" button is not shown. */ canPost?: boolean }) {
  const router = useRouter();
  const [list, setList] = React.useState(initial);
  const [form, setForm] = React.useState({ name: "", partyId: "", partyName: "", frequency: "monthly", startDate: today, endDate: "" });
  const [lines, setLines] = React.useState<LineDraft[]>([emptyLine()]);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [msg, setMsg] = React.useState<string | null>(null);
  const [err, setErr] = React.useState<string | null>(null);
  const [confirmRun, setConfirmRun] = React.useState(false);
  const [confirmDelete, setConfirmDelete] = React.useState<RecurringDTO | null>(null);
  const [problems, setProblems] = React.useState<Array<{ name: string; date: string; reason: string }>>([]);
  const itemCache = React.useRef(new Map<string, ItemHit>());
  const dueTotal = list.reduce((s, r) => s + r.dueCount, 0);

  const searchParties = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/parties?limit=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { parties: Array<{ id: string; name: string; type: string }> };
    return data.parties.map((p) => ({ value: p.id, label: p.name, sublabel: p.type }));
  }, []);
  const searchItems = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/items?limit=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { items: ItemHit[] };
    for (const it of data.items) itemCache.current.set(it.id, it);
    return data.items.map((it) => ({ value: it.id, label: `${it.name} (${it.unitCode})` }));
  }, []);

  const run = async (key: string, body: Record<string, unknown>, ok: string) => {
    setBusy(key);
    setErr(null);
    setMsg(null);
    const res = await postCollect(body);
    setBusy(null);
    if (!res.ok) {
      setErr(res.error);
      return null;
    }
    setList(res.data.recurring as RecurringDTO[]);
    setMsg(ok);
    return res.data;
  };

  const create = async () => {
    const out = [];
    for (const [i, l] of lines.entries()) {
      let qtyMilli = 0;
      let rateTenK = 0;
      try {
        qtyMilli = parseQtyToMilli(l.qty || "0");
        rateTenK = parseRateToTenK(l.rate || "0");
      } catch {
        // reported just below
      }
      if (!l.itemId || qtyMilli <= 0 || rateTenK <= 0) {
        setErr(`Line ${i + 1}: choose an item and enter a quantity and a rate greater than zero.`);
        return;
      }
      out.push({ itemId: l.itemId, description: l.itemLabel, qtyMilli, rateTenK, gstRateBps: l.gstRateBps });
    }
    const data = await run(
      "create",
      { action: "createRecurring", name: form.name, partyId: form.partyId, frequency: form.frequency, startDate: form.startDate, endDate: form.endDate || null, lines: out },
      "Recurring invoice saved."
    );
    if (data) {
      setForm({ name: "", partyId: "", partyName: "", frequency: "monthly", startDate: today, endDate: "" });
      setLines([emptyLine()]);
    }
  };

  const createDue = async () => {
    const data = await run("run", { action: "runRecurring" }, "");
    setConfirmRun(false);
    if (!data) return;
    const result = data.result as { created: Array<{ voucherNumber: string }>; problems: Array<{ name: string; date: string; reason: string }> };
    setProblems(result.problems);
    setMsg(result.created.length > 0 ? `Created ${result.created.length} invoice(s): ${result.created.map((c) => c.voucherNumber).slice(0, 8).join(", ")}${result.created.length > 8 ? "..." : ""}` : "No invoices were created.");
    router.refresh();
  };

  return (
    <div className="space-y-4">
      <Notice msg={msg} err={err} />
      {problems.length > 0 && (
        <div role="alert" className="rounded-[6px] border border-[#fde68a] bg-[var(--color-warning-soft)] px-3 py-2 text-xs text-[var(--color-warning)] space-y-0.5">
          {problems.map((p) => (
            <div key={`${p.name}-${p.date}`}>
              {p.name} for {formatDateDDMMYYYY(p.date)} was not created: {p.reason}
            </div>
          ))}
        </div>
      )}

      <Card className="overflow-hidden">
        <CardHeader className="flex-row items-center justify-between gap-2">
          <CardTitle className="text-[var(--color-foreground)] font-semibold">Recurring invoices</CardTitle>
          {canPost ? (
            <Button size="sm" disabled={dueTotal === 0 || busy === "run"} onClick={() => setConfirmRun(true)}>
              {dueTotal === 0 ? "Nothing is due" : `Create ${dueTotal} invoice(s) now`}
            </Button>
          ) : (
            <span className="text-xs text-[var(--color-muted-foreground)]">Creating these invoices needs access to sales bills.</span>
          )}
        </CardHeader>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Customer</TableHead>
              <TableHead>Repeats</TableHead>
              <TableHead>Next invoice</TableHead>
              <TableHead className="text-right">Amount (₹)</TableHead>
              <TableHead className="text-right">Made so far</TableHead>
              <TableHead>In use</TableHead>
              <TableHead className="w-10"></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {list.length === 0 ? (
              <TableRow>
                <TableCell colSpan={8} className="text-center py-6 text-[var(--color-muted-foreground)]">No recurring invoices yet. Add one below.</TableCell>
              </TableRow>
            ) : (
              list.map((r) => (
                <TableRow key={r.id} className={r.isActive ? undefined : "opacity-60"}>
                  <TableCell className="font-medium">{r.name}</TableCell>
                  <TableCell>{r.partyName}</TableCell>
                  <TableCell>{FREQ_WORDS[r.frequency]}</TableCell>
                  <TableCell>
                    {r.endDate && r.nextDate > r.endDate ? "Finished" : formatDateDDMMYYYY(r.nextDate)}
                    {r.dueCount > 0 && <Badge variant="warning" className="ml-2">{r.dueCount} due</Badge>}
                  </TableCell>
                  <TableCell className="tabular-nums-money">{formatINR(r.amountPaise, { showSymbol: false })}</TableCell>
                  <TableCell className="tabular-nums-money">
                    {r.lastVoucherId ? <Link href={`/vouchers/${r.lastVoucherId}`} className="hover:text-[var(--color-primary)]">{r.createdCount}</Link> : r.createdCount}
                  </TableCell>
                  <TableCell>
                    <input type="checkbox" aria-label={`${r.name} in use`} checked={r.isActive} disabled={busy === `a-${r.id}`} onChange={(e) => void run(`a-${r.id}`, { action: "setRecurringActive", id: r.id, isActive: e.target.checked }, "Saved.")} />
                  </TableCell>
                  <TableCell>
                    <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`Delete ${r.name}`} onClick={() => setConfirmDelete(r)}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-[var(--color-foreground)] font-semibold">Add a recurring invoice</CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-2 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            <div className="space-y-1">
              <Label htmlFor="rc-name">Name</Label>
              <Input id="rc-name" maxLength={60} placeholder="Monthly rent" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="rc-party">Customer</Label>
              <SearchCombobox id="rc-party" value={form.partyId} selectedLabel={form.partyName} placeholder="Type to search parties" onSearch={searchParties} onSelect={(val, opt) => setForm((f) => ({ ...f, partyId: val, partyName: opt?.label ?? "" }))} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="rc-freq">Repeats</Label>
              <Select id="rc-freq" value={form.frequency} onChange={(e) => setForm({ ...form, frequency: e.target.value })}>
                {(Object.keys(FREQ_WORDS) as Array<keyof typeof FREQ_WORDS>).map((k) => (
                  <option key={k} value={k}>{FREQ_WORDS[k]}</option>
                ))}
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="rc-start">First invoice on</Label>
              <Input id="rc-start" type="date" value={form.startDate} onChange={(e) => setForm({ ...form, startDate: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="rc-end">Last date (optional)</Label>
              <Input id="rc-end" type="date" value={form.endDate} onChange={(e) => setForm({ ...form, endDate: e.target.value })} />
            </div>
          </div>
          <div className="overflow-x-auto border border-[var(--color-border)] rounded-[6px]">
            <table className="w-full text-xs border-collapse">
              <thead className="bg-[var(--color-surface-muted)] border-b border-[var(--color-border)]">
                <tr>
                  <th className="p-2 text-left">Item or service</th>
                  <th className="p-2 text-right w-24">Qty</th>
                  <th className="p-2 text-right w-28">Rate</th>
                  <th className="p-2 text-left w-20">GST</th>
                  <th className="p-2 w-10"></th>
                </tr>
              </thead>
              <tbody>
                {lines.map((l, i) => (
                  <tr key={l.key} className="border-b border-[var(--color-border)] last:border-0">
                    <td className="p-1.5 min-w-[220px]">
                      <SearchCombobox
                        value={l.itemId}
                        selectedLabel={l.itemLabel}
                        placeholder="Type to search items"
                        inputClassName="h-8 text-xs"
                        onSearch={searchItems}
                        onSelect={(val) => {
                          const it = itemCache.current.get(val);
                          setLines((p) => p.map((x) => (x.key === l.key ? (it ? { ...x, itemId: it.id, itemLabel: it.name, rate: String(it.saleRateTenK / 10000), gstRateBps: it.gstRateBps } : { ...x, itemId: "", itemLabel: "" }) : x)));
                        }}
                      />
                    </td>
                    <td className="p-1.5">
                      <Input className="h-8 text-xs tabular-nums-money" aria-label={`Line ${i + 1} quantity`} inputMode="decimal" value={l.qty} onChange={(e) => setLines((p) => p.map((x) => (x.key === l.key ? { ...x, qty: e.target.value } : x)))} />
                    </td>
                    <td className="p-1.5">
                      <Input className="h-8 text-xs tabular-nums-money" aria-label={`Line ${i + 1} rate`} inputMode="decimal" value={l.rate} onChange={(e) => setLines((p) => p.map((x) => (x.key === l.key ? { ...x, rate: e.target.value } : x)))} />
                    </td>
                    <td className="p-1.5">{formatBps(l.gstRateBps)}</td>
                    <td className="p-1.5 text-center">
                      <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`Remove line ${i + 1}`} disabled={lines.length <= 1} onClick={() => setLines((p) => p.filter((x) => x.key !== l.key))}>
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button variant="outline" size="sm" onClick={() => setLines((p) => [...p, emptyLine()])}>
              <Plus className="h-3.5 w-3.5" />
              <span>Add line</span>
            </Button>
            <Button size="sm" disabled={busy === "create"} onClick={() => void create()}>
              {busy === "create" ? "Saving..." : "Save recurring invoice"}
            </Button>
          </div>
          <p className="text-xs text-[var(--color-muted-foreground)]">
            Invoices are not created on their own. When one falls due it shows here, and you create them with the button above; each is dated on its own due date.
          </p>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={confirmRun}
        title={`Create ${dueTotal} invoice(s)?`}
        description="Each invoice is posted to your books, dated on the day it fell due, and charged to the customer."
        confirmLabel="Create invoices"
        busy={busy === "run"}
        onConfirm={() => void createDue()}
        onCancel={() => setConfirmRun(false)}
      />
      <ConfirmDialog
        open={Boolean(confirmDelete)}
        title="Delete this recurring invoice?"
        description={`"${confirmDelete?.name ?? ""}" will stop repeating. Invoices already created stay as they are.`}
        confirmLabel="Delete"
        variant="danger"
        busy={busy === "delete"}
        onConfirm={() => {
          if (!confirmDelete) return;
          void run("delete", { action: "deleteRecurring", id: confirmDelete.id }, "Deleted.").then(() => setConfirmDelete(null));
        }}
        onCancel={() => setConfirmDelete(null)}
      />
    </div>
  );
}

/* ------------------------------ Interest on overdue ----------------------------- */

export function InterestTab({
  initial,
  canPost = true,
}: {
  /** One page of the overdue bills that carry interest, with the total for all of them. */
  initial: { rows: InterestRow[]; totalPaise: number; settings: InterestSettings; totalCount: number; page: number; pageSize: number; totalPages: number };
  /** False for someone who may not make sales bills: interest is shown but cannot be charged. */
  canPost?: boolean;
}) {
  const router = useRouter();
  const [data, setData] = React.useState(initial);
  React.useEffect(() => setData(initial), [initial]);
  const [rate, setRate] = React.useState(String(initial.settings.annualRateBps / 100));
  const [grace, setGrace] = React.useState(String(initial.settings.graceDays));
  const [busy, setBusy] = React.useState<string | null>(null);
  const [msg, setMsg] = React.useState<string | null>(null);
  const [err, setErr] = React.useState<string | null>(null);
  const [confirm, setConfirm] = React.useState(false);

  const saveSettings = async () => {
    const pct = Number(rate);
    const days = Number.parseInt(grace || "0", 10);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100 || !Number.isInteger(days) || days < 0 || days > 365) {
      setErr("Enter a yearly rate between 0 and 100, and days between 0 and 365.");
      return;
    }
    setBusy("save");
    setErr(null);
    setMsg(null);
    const res = await postCollect({ action: "saveInterestSettings", annualRateBps: Math.round(pct * 100), graceDays: days });
    setBusy(null);
    if (!res.ok) return setErr(res.error);
    setMsg("Saved.");
    router.refresh();
  };

  const charge = async () => {
    setBusy("charge");
    setErr(null);
    setMsg(null);
    const res = await postCollect({ action: "chargeInterest" });
    setBusy(null);
    setConfirm(false);
    if (!res.ok) return setErr(res.error);
    const result = res.data.result as { vouchers: Array<{ voucherNumber: string }>; totalPaise: number };
    setMsg(`Charged ${formatINR(result.totalPaise)} of interest in ${result.vouchers.length} invoice(s): ${result.vouchers.map((v) => v.voucherNumber).slice(0, 8).join(", ")}`);
    router.refresh();
  };

  return (
    <div className="space-y-4">
      <Notice msg={msg} err={err} />
      <Card>
        <CardContent className="p-4 flex flex-wrap items-end gap-3">
          <div className="space-y-1">
            <Label htmlFor="in-rate">Interest rate (% a year)</Label>
            <Input id="in-rate" className="w-32 tabular-nums-money" inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="in-grace">Days allowed without interest</Label>
            <Input id="in-grace" className="w-32 tabular-nums-money" inputMode="numeric" value={grace} onChange={(e) => setGrace(e.target.value)} />
          </div>
          <Button size="sm" variant="outline" disabled={busy === "save"} onClick={() => void saveSettings()}>
            {busy === "save" ? "Saving..." : "Save"}
          </Button>
          <p className="basis-full text-xs text-[var(--color-muted-foreground)]">
            Interest is simple interest on what is still to be received, counted by the day from the due date (or from the day it was last charged). Charging it makes one invoice per customer, credited to Interest Received, without GST.
          </p>
        </CardContent>
      </Card>

      <Card className="overflow-hidden">
        <CardHeader className="flex-row items-center justify-between gap-2">
          <CardTitle className="text-[var(--color-foreground)] font-semibold">Interest that can be charged today: {formatINR(data.totalPaise)}</CardTitle>
          {canPost ? (
            <Button size="sm" disabled={data.totalCount === 0 || busy === "charge"} onClick={() => setConfirm(true)}>
              Charge interest
            </Button>
          ) : (
            <span className="text-xs text-[var(--color-muted-foreground)]">Charging interest needs access to sales bills.</span>
          )}
        </CardHeader>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Customer</TableHead>
              <TableHead>Bill</TableHead>
              <TableHead>Due</TableHead>
              <TableHead className="text-right">To receive (₹)</TableHead>
              <TableHead>Interest from</TableHead>
              <TableHead className="text-right">Days</TableHead>
              <TableHead className="text-right">Interest (₹)</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="text-center py-6 text-[var(--color-muted-foreground)]">No overdue bill carries interest today.</TableCell>
              </TableRow>
            ) : (
              data.rows.map((r) => (
                <TableRow key={r.billId}>
                  <TableCell className="font-medium">{r.partyName}</TableCell>
                  <TableCell className="font-mono text-xs">{r.refNumber}</TableCell>
                  <TableCell>{formatDateDDMMYYYY(r.dueDate)}</TableCell>
                  <TableCell className="tabular-nums-money">{formatINR(r.pendingPaise, { showSymbol: false })}</TableCell>
                  <TableCell>{formatDateDDMMYYYY(r.fromDate)}</TableCell>
                  <TableCell className="tabular-nums-money">{r.days}</TableCell>
                  <TableCell className="tabular-nums-money font-medium">{formatINR(r.interestPaise, { showSymbol: false })}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
        {data.totalCount > data.pageSize && (
          <>
            <PaginationBar page={data.page} pageSize={data.pageSize} totalCount={data.totalCount} totalPages={data.totalPages} basePath="/collect" query={{ tab: "interest" }} />
            <CardContent className="p-3 text-xs text-[var(--color-muted-foreground)] border-t border-[var(--color-border)]">
              Charging interest covers all {data.totalCount.toLocaleString("en-IN")} bills, not only the ones on this page.
            </CardContent>
          </>
        )}
      </Card>

      <ConfirmDialog
        open={confirm}
        title="Charge this interest?"
        description={`${formatINR(data.totalPaise)} of interest on ${data.totalCount.toLocaleString("en-IN")} overdue bill(s) will be invoiced to the customers and added to what they owe.`}
        confirmLabel="Charge interest"
        busy={busy === "charge"}
        onConfirm={() => void charge()}
        onCancel={() => setConfirm(false)}
      />
    </div>
  );
}
