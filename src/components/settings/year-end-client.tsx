"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowLeft, Lock, LockOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { formatDateDDMMYYYY, formatINR } from "@/lib/accounting/money";
import type { YearRow } from "@/lib/services/year-end";

export function YearEndClient({ initialYears }: { initialYears: YearRow[] }) {
  const [years, setYears] = React.useState(initialYears);
  const [busy, setBusy] = React.useState(false);
  const [err, setErr] = React.useState<string | null>(null);
  const [msg, setMsg] = React.useState<string | null>(null);
  const [confirm, setConfirm] = React.useState<{ kind: "close" | "reopen"; year: YearRow } | null>(null);
  const lastClosed = [...years].reverse().find((y) => y.isClosed);

  const run = async () => {
    if (!confirm) return;
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const res = await fetch("/api/compliance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: confirm.kind === "close" ? "closeYear" : "reopenYear", startDate: confirm.year.startDate }),
      });
      const data = await res.json();
      if (!res.ok) {
        setErr(data.error ?? "That could not be done. Please try again.");
        return;
      }
      setYears(data.years);
      setMsg(confirm.kind === "close" ? `${confirm.year.label} is closed and locked.` : `${confirm.year.label} is open again.`);
    } catch {
      setErr("That could not be done. Check that the app is running and try again.");
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <Link href="/settings" className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Settings</span>
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">Year-end closing</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          Closing a year checks the books, records the balances and stock carried into the next year, and locks the year so nothing in it can be added, changed or cancelled.
        </p>
      </div>

      {msg && <div role="status" className="rounded-[6px] border border-[#bbf7d0] bg-[var(--color-success-soft)] px-3 py-2 text-xs text-[var(--color-success)]">{msg}</div>}
      {err && <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">{err}</div>}

      {years.map((y) => (
        <Card key={y.startDate}>
          <CardContent className="p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-base font-semibold">Year {y.label}</span>
                <span className="text-xs text-[var(--color-muted-foreground)]">
                  {formatDateDDMMYYYY(y.startDate)} to {formatDateDDMMYYYY(y.endDate)}
                </span>
                <Badge variant={y.isClosed ? "success" : "warning"}>{y.isClosed ? "Closed and locked" : "Open"}</Badge>
                {y.isClosed && y.closedAt && <span className="text-xs text-[var(--color-muted-foreground)]">closed on {formatDateDDMMYYYY(y.closedAt.slice(0, 10))}</span>}
              </div>
              {y.isClosed ? (
                lastClosed?.startDate === y.startDate && (
                  <Button variant="outline" size="sm" onClick={() => setConfirm({ kind: "reopen", year: y })}>
                    <LockOpen className="h-3.5 w-3.5" />
                    <span>Reopen</span>
                  </Button>
                )
              ) : (
                <Button size="sm" disabled={y.blockers.length > 0} onClick={() => setConfirm({ kind: "close", year: y })}>
                  <Lock className="h-3.5 w-3.5" />
                  <span>Close this year</span>
                </Button>
              )}
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-6 gap-y-2 text-sm">
              {(
                [
                  ["Net profit for the year", formatINR(y.summary.netProfitPaise)],
                  ["Stock carried forward", formatINR(y.summary.closingStockPaise)],
                  ["Ledgers carried forward", String(y.summary.ledgersCarried)],
                  ["Entries in the year", String(y.summary.voucherCount)],
                ] as const
              ).map(([label, value]) => (
                <div key={label}>
                  <div className="text-xs text-[var(--color-muted-foreground)]">{label}</div>
                  <div className="tabular-nums-money text-left font-medium">{value}</div>
                </div>
              ))}
            </div>
            <div className="text-xs text-[var(--color-muted-foreground)]">
              Trial balance at the year end: debit {formatINR(y.summary.totalDebitPaise)}, credit {formatINR(y.summary.totalCreditPaise)}
              {y.summary.totalDebitPaise === y.summary.totalCreditPaise ? " (agrees)." : " (does not agree)."}
            </div>
            {!y.isClosed && y.blockers.length > 0 && (
              <ul className="text-xs text-[var(--color-warning)] list-disc pl-5 space-y-0.5">
                {y.blockers.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      ))}

      <ConfirmDialog
        open={Boolean(confirm)}
        title={confirm?.kind === "close" ? `Close year ${confirm.year.label}?` : `Reopen year ${confirm?.year.label ?? ""}?`}
        description={
          confirm?.kind === "close"
            ? "Every balance and the stock are carried into the next year as they stand. After closing, nothing dated in this year can be added, changed or cancelled unless you reopen it."
            : "Entries dated in this year can be added, changed and cancelled again. Close the year again when you have finished."
        }
        confirmLabel={confirm?.kind === "close" ? "Close and lock the year" : "Reopen the year"}
        variant={confirm?.kind === "reopen" ? "danger" : "default"}
        busy={busy}
        onConfirm={() => void run()}
        onCancel={() => setConfirm(null)}
      />
    </div>
  );
}
