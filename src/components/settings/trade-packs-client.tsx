"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowLeft, Check, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { formatDateDDMMYYYY } from "@/lib/accounting/money";

interface Step {
  label: string;
  state: "new" | "there" | "kept";
}
interface Pack {
  key: string;
  name: string;
  forWhom: string;
  steps: Step[];
  nextSteps: string[];
  appliedOn: string | null;
}

export function TradePacksClient({ initialPacks, canApply }: { initialPacks: Pack[]; canApply: boolean }) {
  const [packs, setPacks] = React.useState(initialPacks);
  const [ask, setAsk] = React.useState<Pack | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [err, setErr] = React.useState<string | null>(null);
  const [done, setDone] = React.useState<{ pack: Pack; added: number } | null>(null);

  const apply = async () => {
    if (!ask) return;
    setBusy(true);
    setErr(null);
    setDone(null);
    try {
      const res = await fetch("/api/trade-packs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "apply", key: ask.key }) });
      const json = await res.json();
      if (!res.ok) {
        setErr(json.error ?? "The pack could not be applied. Nothing was changed.");
        return;
      }
      setPacks(json.packs);
      setDone({ pack: json.applied, added: json.added });
    } catch {
      setErr("The pack could not be applied. Check that the app is running and try again.");
    } finally {
      setBusy(false);
      setAsk(null);
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <Link href="/settings" className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Settings</span>
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">Trade packs</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          A trade pack sets the app up for one kind of business: it switches on the features that trade uses and adds its usual fields, units, bill columns and a print layout. It never deletes anything you have set up and never touches your books. Each step it will take is listed on its card first, including any feature it switches off. Everything it adds can be changed afterwards in Settings &gt; Customise.
        </p>
      </div>

      {err && <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">{err}</div>}
      {done && (
        <div role="status" className="rounded-[6px] border border-[#bbf7d0] bg-[var(--color-success-soft)] px-3 py-2 text-xs text-[var(--color-success)] space-y-1">
          <div className="font-medium">
            {done.added > 0 ? `${done.pack.name} is set up: ${done.added} thing${done.added === 1 ? "" : "s"} added or switched.` : `${done.pack.name} was already set up. Nothing needed to change.`}
          </div>
          <div>What to do next:</div>
          <ul className="list-disc pl-5 space-y-0.5">
            {done.pack.nextSteps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        {packs.map((p) => {
          const fresh = p.steps.filter((s) => s.state === "new").length;
          return (
            <Card key={p.key} className="flex flex-col">
              <CardHeader className="space-y-1">
                <div className="flex items-start justify-between gap-2">
                  <CardTitle className="text-sm font-semibold text-[var(--color-foreground)]">{p.name}</CardTitle>
                  {p.appliedOn && fresh === 0 ? <Badge variant="success">Set up</Badge> : p.appliedOn ? <Badge variant="warning">Partly set up</Badge> : null}
                </div>
                <p className="text-xs text-[var(--color-muted-foreground)]">
                  {p.forWhom}.{p.appliedOn ? ` Applied on ${formatDateDDMMYYYY(p.appliedOn)}.` : ""}
                </p>
              </CardHeader>
              <CardContent className="flex flex-col gap-3 grow">
                <ul className="space-y-1 text-xs grow">
                  {p.steps.map((s) => (
                    <li key={s.label} className="flex items-start gap-2">
                      {s.state === "new" ? (
                        <Plus className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--color-primary)]" aria-hidden />
                      ) : (
                        <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--color-subtle-foreground)]" aria-hidden />
                      )}
                      <span className={s.state === "new" ? "text-[var(--color-foreground)]" : "text-[var(--color-muted-foreground)]"}>
                        {s.label}
                        {s.state === "there" && !/already/.test(s.label) ? " (already there)" : ""}
                      </span>
                    </li>
                  ))}
                </ul>
                {canApply && (
                  <div>
                    <Button size="sm" variant={fresh > 0 ? "default" : "outline"} disabled={busy || fresh === 0} onClick={() => setAsk(p)}>
                      {fresh === 0 ? "Nothing more to set up" : p.appliedOn ? `Set up the remaining ${fresh}` : `Apply this pack (${fresh} thing${fresh === 1 ? "" : "s"})`}
                    </Button>
                  </div>
                )}
              </CardContent>
            </Card>
          );
        })}
      </div>

      <ConfirmDialog
        open={Boolean(ask)}
        title={ask ? `Apply "${ask.name}"?` : ""}
        description={
          ask
            ? `${ask.steps.filter((s) => s.state === "new").length} thing(s) marked with a plus sign will be added or switched, exactly as listed on the card. Nothing you have set up is deleted, and bills already entered stay exactly as they are. New bills will show this trade's columns.`
            : ""
        }
        confirmLabel="Apply pack"
        busy={busy}
        onCancel={() => setAsk(null)}
        onConfirm={() => void apply()}
      />
    </div>
  );
}
