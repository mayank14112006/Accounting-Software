"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SearchCombobox, type ComboboxOption } from "@/components/ui/search-combobox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatINR } from "@/lib/accounting/money";

interface Centre {
  id: string;
  name: string;
  isActive: boolean;
}
interface Ledger {
  id: string;
  name: string;
  groupName: string;
  nature: "income" | "expense";
}
interface BudgetRow {
  accountId: string;
  accountName: string;
  nature: "income" | "expense";
  costCentreId: string | null;
  costCentreName: string | null;
  budgetPaise: number;
  actualPaise: number;
}

const selectClass = "h-9 w-full rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2 text-sm text-[var(--color-foreground)]";

export function CostCentresClient({ initialCentres, ledgers, fyStart, fyLabel, budgets }: { initialCentres: Centre[]; ledgers: Ledger[]; fyStart: string; fyLabel: string; budgets: BudgetRow[] }) {
  const router = useRouter();
  const [centres, setCentres] = React.useState(initialCentres);
  const [name, setName] = React.useState("");
  const [rename, setRename] = React.useState<{ id: string; name: string } | null>(null);
  const [ledgerId, setLedgerId] = React.useState("");
  const [ledgerLabel, setLedgerLabel] = React.useState("");
  const [centreId, setCentreId] = React.useState("");
  const [amount, setAmount] = React.useState("");
  const [busy, setBusy] = React.useState<string | null>(null);
  const [err, setErr] = React.useState<string | null>(null);
  const [msg, setMsg] = React.useState<string | null>(null);

  const post = async (key: string, body: Record<string, unknown>, done: string): Promise<boolean> => {
    setBusy(key);
    setErr(null);
    setMsg(null);
    try {
      const res = await fetch("/api/cost-centres", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const json = await res.json();
      if (!res.ok) {
        setErr(json.error ?? "That could not be saved. Please try again.");
        return false;
      }
      setCentres(json.costCentres);
      setMsg(done);
      router.refresh();
      return true;
    } catch {
      setErr("That could not be saved. Check that the app is running and try again.");
      return false;
    } finally {
      setBusy(null);
    }
  };

  const ledgerOptions = React.useMemo<ComboboxOption[]>(() => ledgers.map((l) => ({ value: l.id, label: l.name, sublabel: `${l.groupName} · ${l.nature === "income" ? "Income" : "Expense"}` })), [ledgers]);
  const searchLedgers = React.useCallback(
    async (q: string) => {
      const t = q.trim().toLowerCase();
      return (t ? ledgerOptions.filter((o) => o.label.toLowerCase().includes(t)) : ledgerOptions).slice(0, 25);
    },
    [ledgerOptions]
  );

  const saveBudget = async (accountId: string, costCentreId: string | null, amountPaise: number, done: string, key = "budget") =>
    post(key, { action: "saveBudget", fyStart, accountId, costCentreId, amountPaise }, done);

  const addBudget = async () => {
    const rupees = Number(amount.replace(/,/g, ""));
    if (!ledgerId) {
      setErr("Choose a ledger for the budget.");
      return;
    }
    if (!Number.isFinite(rupees) || rupees <= 0) {
      setErr("Enter the budget for the year as an amount above 0.");
      return;
    }
    const ok = await saveBudget(ledgerId, centreId || null, Math.round(rupees * 100), `Budget saved for ${ledgerLabel}.`);
    if (ok) {
      setAmount("");
      setLedgerId("");
      setLedgerLabel("");
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <Link href="/settings" className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Settings</span>
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">Cost centres and budgets</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          A cost centre is a label you put on a bill, receipt, payment or journal, such as a branch, a project or a salesman. It never changes how the entry is posted. See the results in Reports &gt; Cost Centres and Reports &gt; Budget against Actual.
        </p>
      </div>

      {msg && <div role="status" className="rounded-[6px] border border-[#bbf7d0] bg-[var(--color-success-soft)] px-3 py-2 text-xs text-[var(--color-success)]">{msg}</div>}
      {err && <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">{err}</div>}

      <Card className="overflow-hidden">
        <CardHeader>
          <CardTitle className="text-sm font-semibold">Cost centres</CardTitle>
        </CardHeader>
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {centres.length === 0 && (
                <TableRow>
                  <TableCell colSpan={3} className="text-center text-sm text-[var(--color-muted-foreground)] py-6">No cost centres yet. Add the first one below.</TableCell>
                </TableRow>
              )}
              {centres.map((c) => (
                <TableRow key={c.id}>
                  <TableCell className="font-medium">
                    {rename?.id === c.id ? (
                      <span className="flex items-center gap-2">
                        <Input aria-label="Cost centre name" value={rename.name} maxLength={60} className="max-w-xs" onChange={(e) => setRename({ id: c.id, name: e.target.value })} />
                        <Button
                          size="sm"
                          disabled={busy !== null}
                          onClick={async () => {
                            if (await post("rename", { action: "update", id: c.id, name: rename.name }, "The cost centre was renamed.")) setRename(null);
                          }}
                        >
                          {busy === "rename" ? "Saving…" : "Save"}
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => setRename(null)}>Cancel</Button>
                      </span>
                    ) : (
                      c.name
                    )}
                  </TableCell>
                  <TableCell>{c.isActive ? <Badge variant="success">Offered</Badge> : <Badge variant="neutral">Not offered</Badge>}</TableCell>
                  <TableCell className="text-right whitespace-nowrap">
                    {rename?.id !== c.id && <Button size="sm" variant="outline" onClick={() => setRename({ id: c.id, name: c.name })}>Rename</Button>}{" "}
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy !== null}
                      onClick={() => void post(`offer-${c.id}`, { action: "update", id: c.id, isActive: !c.isActive }, c.isActive ? `${c.name} is no longer offered on new entries. Entries that already carry it keep it.` : `${c.name} is offered again.`)}
                    >
                      {busy === `offer-${c.id}` ? "Saving…" : c.isActive ? "Stop offering" : "Offer again"}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        <CardContent className="border-t border-[var(--color-border)] pt-3">
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={async (e) => {
              e.preventDefault();
              if (await post("add", { action: "create", name }, `${name.trim()} was added.`)) setName("");
            }}
          >
            <div className="space-y-1 grow max-w-sm">
              <Label htmlFor="cc-name">New cost centre</Label>
              <Input id="cc-name" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
            </div>
            <Button type="submit" disabled={busy !== null || !name.trim()}>
              <Plus className="h-3.5 w-3.5" />
              <span>{busy === "add" ? "Adding…" : "Add cost centre"}</span>
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card className="overflow-hidden">
        <CardHeader>
          <CardTitle className="text-sm font-semibold">Budgets for {fyLabel}</CardTitle>
        </CardHeader>
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Ledger</TableHead>
                <TableHead>Cost centre</TableHead>
                <TableHead className="text-right">Budget for the year (₹)</TableHead>
                <TableHead className="text-right">Actual so far (₹)</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {budgets.length === 0 && (
                <TableRow>
                  <TableCell colSpan={5} className="text-center text-sm text-[var(--color-muted-foreground)] py-6">No budgets set for this year.</TableCell>
                </TableRow>
              )}
              {budgets.map((b) => (
                <TableRow key={`${b.accountId}:${b.costCentreId ?? ""}`}>
                  <TableCell className="font-medium">
                    {b.accountName} <span className="font-normal text-xs text-[var(--color-muted-foreground)]">{b.nature === "income" ? "Income" : "Expense"}</span>
                  </TableCell>
                  <TableCell>{b.costCentreName ?? "All"}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatINR(b.budgetPaise)}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatINR(b.actualPaise)}</TableCell>
                  <TableCell className="text-right">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy !== null}
                      onClick={() => void saveBudget(b.accountId, b.costCentreId, 0, `The budget for ${b.accountName} was removed.`, `remove-${b.accountId}:${b.costCentreId ?? ""}`)}
                    >
                      {busy === `remove-${b.accountId}:${b.costCentreId ?? ""}` ? "Removing…" : "Remove"}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        <CardContent className="border-t border-[var(--color-border)] pt-3 space-y-2">
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4 items-end">
            <div className="space-y-1">
              <Label htmlFor="bud-ledger">Ledger</Label>
              <SearchCombobox
                id="bud-ledger"
                value={ledgerId}
                selectedLabel={ledgerLabel || undefined}
                placeholder="Search income or expense ledger..."
                initialOptions={ledgerOptions.slice(0, 25)}
                onSearch={searchLedgers}
                onSelect={(val, opt) => {
                  setLedgerId(val);
                  setLedgerLabel(opt?.label ?? "");
                }}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="bud-centre">Cost centre</Label>
              <select id="bud-centre" className={selectClass} value={centreId} onChange={(e) => setCentreId(e.target.value)}>
                <option value="">All (the whole ledger)</option>
                {centres.filter((c) => c.isActive).map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="bud-amount">Budget for the year (₹)</Label>
              <Input id="bud-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.,]/g, ""))} />
            </div>
            <Button onClick={() => void addBudget()} disabled={busy !== null}>
              {busy === "budget" ? "Saving…" : "Save budget"}
            </Button>
          </div>
          <p className="text-xs text-[var(--color-muted-foreground)]">Saving a budget for a ledger and cost centre that already has one replaces it. The largest budget is ₹99,99,99,999.</p>
        </CardContent>
      </Card>
    </div>
  );
}
