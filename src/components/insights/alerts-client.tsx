"use client";

import * as React from "react";
import Link from "next/link";
import { Play, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PaginationBar } from "@/components/ui/pagination-bar";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDateDDMMYYYY, formatINR } from "@/lib/accounting/money";

type Kind = "bill_overdue" | "credit_limit" | "stock_low";
interface Summary {
  kind: Kind;
  label: string;
  count: number;
  amountPaise: number | null;
}
interface AlertRow {
  id: string;
  title: string;
  detail: string;
  amountPaise: number | null;
  href: string;
}
interface AlertData {
  summary: Summary[];
  kind: Kind;
  rows: AlertRow[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
}
interface Rule {
  id: string;
  trigger: string;
  days: number;
  action: string;
  isActive: boolean;
  lastRunDate: string | null;
  sentence: string;
}
interface RuleData {
  rules: Rule[];
  triggers: Array<{ key: string; label: string; needsDays: boolean }>;
  actions: Array<{ key: string; label: string }>;
}

const selectClass = "block h-9 rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2 text-sm text-[var(--color-foreground)]";

export function AlertsClient({ initialKind, canManage, gettingPaidOn }: { initialKind: string | null; canManage: boolean; gettingPaidOn: boolean }) {
  const [kind, setKind] = React.useState<string | null>(initialKind);
  const [page, setPage] = React.useState(1);
  const [alerts, setAlerts] = React.useState<AlertData | null>(null);
  const [rules, setRules] = React.useState<RuleData | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [err, setErr] = React.useState<string | null>(null);
  const [msg, setMsg] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [trigger, setTrigger] = React.useState("bill_overdue");
  const [days, setDays] = React.useState("7");
  const [action, setAction] = React.useState("alert");
  const [toDelete, setToDelete] = React.useState<Rule | null>(null);

  const loadAlerts = React.useCallback(async (k: string | null, p: number) => {
    setLoading(true);
    try {
      const res = await fetch(`/api/insights?page=${p}${k ? `&kind=${encodeURIComponent(k)}` : ""}`);
      const json = await res.json();
      if (!res.ok) {
        setErr(json.error ?? "The alerts could not be loaded.");
        return;
      }
      setAlerts(json as AlertData);
    } catch {
      setErr("The alerts could not be loaded. Check that the app is running and try again.");
    } finally {
      setLoading(false);
    }
  }, []);

  const loadRules = React.useCallback(async () => {
    try {
      const res = await fetch("/api/insights?view=rules");
      const json = await res.json();
      if (res.ok) setRules(json as RuleData);
      else setErr(json.error ?? "The rules could not be loaded.");
    } catch {
      setErr("The rules could not be loaded. Check that the app is running and try again.");
    }
  }, []);

  React.useEffect(() => {
    void loadAlerts(kind, page);
  }, [loadAlerts, kind, page]);
  React.useEffect(() => {
    void loadRules();
  }, [loadRules]);

  const post = async (key: string, body: Record<string, unknown>, done: (json: { result?: { queued: number; note: string | null } }) => string) => {
    setBusy(key);
    setErr(null);
    setMsg(null);
    try {
      const res = await fetch("/api/insights", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const json = await res.json();
      if (!res.ok) {
        setErr(json.error ?? "That could not be saved. Please try again.");
        return;
      }
      setRules((prev) => (prev ? { ...prev, rules: json.rules } : prev));
      setMsg(done(json));
      // A rule change can remove the kind being looked at, so let the server pick the kind to show.
      setKind(null);
      setPage(1);
      await loadAlerts(null, 1);
    } catch {
      setErr("That could not be saved. Check that the app is running and try again.");
    } finally {
      setBusy(null);
    }
  };

  const needsDays = rules?.triggers.find((t) => t.key === trigger)?.needsDays ?? true;
  const activeKind = alerts?.kind ?? null;

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Alerts and rules</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          Alerts show what needs attention right now. Rules decide which alerts are shown and can queue a payment reminder for you to send.
        </p>
      </div>

      {msg && <div role="status" className="rounded-[6px] border border-[#bbf7d0] bg-[var(--color-success-soft)] px-3 py-2 text-xs text-[var(--color-success)]">{msg}</div>}
      {err && <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">{err}</div>}

      <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Kind of alert">
        {alerts?.summary.map((s) => (
          <Button
            key={s.kind}
            role="tab"
            aria-selected={activeKind === s.kind}
            size="sm"
            variant={activeKind === s.kind ? "default" : "outline"}
            onClick={() => {
              setKind(s.kind);
              setPage(1);
            }}
          >
            <span>{s.label}</span>
            <Badge variant={s.count > 0 ? "warning" : "neutral"} className="ml-1">{s.count.toLocaleString("en-IN")}</Badge>
          </Button>
        ))}
      </div>

      <Card className="overflow-hidden">
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>What</TableHead>
                <TableHead>Details</TableHead>
                <TableHead className="text-right">Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading && !alerts && (
                <TableRow>
                  <TableCell colSpan={3} className="text-center text-sm text-[var(--color-muted-foreground)] py-6">Loading…</TableCell>
                </TableRow>
              )}
              {alerts && alerts.summary.length === 0 && (
                <TableRow>
                  <TableCell colSpan={3} className="text-center text-sm text-[var(--color-muted-foreground)] py-6">Every alert rule is switched off. Switch one on below to see alerts here.</TableCell>
                </TableRow>
              )}
              {alerts && alerts.summary.length > 0 && !loading && alerts.rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={3} className="text-center text-sm text-[var(--color-muted-foreground)] py-6">Nothing needs attention here.</TableCell>
                </TableRow>
              )}
              {alerts?.rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="font-medium">
                    <Link href={r.href} className="hover:text-[var(--color-primary)] hover:underline">{r.title}</Link>
                  </TableCell>
                  <TableCell>{r.detail}</TableCell>
                  <TableCell className="text-right tabular-nums">{r.amountPaise !== null ? formatINR(r.amountPaise) : ""}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        {alerts && alerts.totalCount > alerts.pageSize && (
          <PaginationBar page={alerts.page} pageSize={alerts.pageSize} totalCount={alerts.totalCount} totalPages={alerts.totalPages} onPageChange={setPage} />
        )}
      </Card>

      <Card className="overflow-hidden">
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <CardTitle className="text-sm font-semibold">Rules</CardTitle>
          {canManage && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy !== null || !rules}
              onClick={() =>
                void post("run", { action: "runRules" }, (json) =>
                  json.result?.note
                    ? json.result.note
                    : json.result && json.result.queued > 0
                      ? `${json.result.queued} reminder${json.result.queued === 1 ? "" : "s"} added to Getting Paid for you to send.`
                      : "The rules were run. No new reminders were needed."
                )
              }
            >
              <Play className="h-3.5 w-3.5" />
              <span>{busy === "run" ? "Running…" : "Run rules now"}</span>
            </Button>
          )}
        </CardHeader>
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Rule</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Last run</TableHead>
                {canManage && <TableHead className="text-right">Actions</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {!rules && (
                <TableRow>
                  <TableCell colSpan={canManage ? 4 : 3} className="text-center text-sm text-[var(--color-muted-foreground)] py-6">Loading…</TableCell>
                </TableRow>
              )}
              {rules?.rules.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="font-medium">{r.sentence}</TableCell>
                  <TableCell>{r.isActive ? <Badge variant="success">On</Badge> : <Badge variant="neutral">Off</Badge>}</TableCell>
                  <TableCell className="tabular-nums">{r.lastRunDate ? formatDateDDMMYYYY(r.lastRunDate) : "Not yet"}</TableCell>
                  {canManage && (
                    <TableCell className="text-right whitespace-nowrap">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy !== null}
                        onClick={() => void post(`toggle-${r.id}`, { action: "setRuleActive", id: r.id, isActive: !r.isActive }, () => (r.isActive ? "The rule is switched off." : "The rule is switched on."))}
                      >
                        {busy === `toggle-${r.id}` ? "Saving…" : r.isActive ? "Switch off" : "Switch on"}
                      </Button>{" "}
                      <Button size="sm" variant="ghost" aria-label={`Remove rule: ${r.sentence}`} title="Remove rule" disabled={busy !== null} onClick={() => setToDelete(r)}>
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        {canManage && rules && (
          <CardContent className="border-t border-[var(--color-border)] pt-3 space-y-2">
            <form
              className="flex flex-wrap items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void post("add", { action: "createRule", trigger, days: needsDays ? Number.parseInt(days, 10) || 0 : 0, actionKind: action }, () => "The rule was added and switched on.");
              }}
            >
              <div className="space-y-1">
                <Label htmlFor="rule-trigger">When</Label>
                <select
                  id="rule-trigger"
                  className={selectClass}
                  value={trigger}
                  onChange={(e) => {
                    setTrigger(e.target.value);
                    if (e.target.value !== "bill_overdue") setAction("alert");
                  }}
                >
                  {rules.triggers.map((t) => (
                    <option key={t.key} value={t.key}>{t.label}</option>
                  ))}
                </select>
              </div>
              {needsDays && (
                <div className="space-y-1 w-24">
                  <Label htmlFor="rule-days">Days</Label>
                  <Input id="rule-days" inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value.replace(/[^0-9]/g, "").slice(0, 3))} />
                </div>
              )}
              <div className="space-y-1">
                <Label htmlFor="rule-action">Then</Label>
                <select id="rule-action" className={selectClass} value={action} onChange={(e) => setAction(e.target.value)}>
                  {rules.actions
                    .filter((a) => a.key === "alert" || trigger === "bill_overdue")
                    .map((a) => (
                      <option key={a.key} value={a.key}>{a.label}</option>
                    ))}
                </select>
              </div>
              <Button type="submit" disabled={busy !== null}>
                <Plus className="h-3.5 w-3.5" />
                <span>{busy === "add" ? "Adding…" : "Add rule"}</span>
              </Button>
            </form>
            <p className="text-xs text-[var(--color-muted-foreground)]">
              Rules run once a day when the home screen is opened, and when you press Run rules now. A reminder rule only adds the reminder to the Getting Paid list; nothing is sent until you send it there. A bill is picked up by a reminder rule once.
              {!gettingPaidOn && " Reminder rules need \"Getting paid\" switched on in Settings > Customise > Features."}
            </p>
          </CardContent>
        )}
      </Card>

      <ConfirmDialog
        open={Boolean(toDelete)}
        title="Remove this rule?"
        description={toDelete ? `${toDelete.sentence} Reminders it has already queued stay in the Getting Paid list.` : ""}
        confirmLabel="Remove rule"
        variant="danger"
        busy={busy === "delete"}
        onCancel={() => setToDelete(null)}
        onConfirm={async () => {
          if (!toDelete) return;
          await post("delete", { action: "deleteRule", id: toDelete.id }, () => "The rule was removed.");
          setToDelete(null);
        }}
      />
    </div>
  );
}
