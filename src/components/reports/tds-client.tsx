"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { SearchCombobox, type ComboboxOption } from "@/components/ui/search-combobox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatBps, formatDateDDMMYYYY, formatINR, parseRupeesToPaise } from "@/lib/accounting/money";
import type { TdsReportRow, TdsSectionDTO } from "@/lib/services/tds";

interface OpenBill {
  id: string;
  refNumber: string;
  pendingAmountPaise: number;
}

interface TdsReport {
  rows: TdsReportRow[];
  deductedByUsPaise: number;
  deductedByCustomersPaise: number;
  payableLedger: { debitPaise: number; creditPaise: number };
  receivableLedger: { debitPaise: number; creditPaise: number };
}

interface TcsReport {
  rows: Array<{ partyId: string | null; partyName: string | null; partyPan: string | null; bills: number; tcsPaise: number }>;
  collectedPaise: number;
  ledger: { debitPaise: number; creditPaise: number };
  isSetUp: boolean;
}

export function TdsClient({
  today,
  fromDate,
  toDate,
  initialSections,
  tds,
  tcs,
  recordNotes = { deducted_by_us: null, deducted_by_customer: null },
}: {
  /** For each kind of entry, why this person cannot record it (null when they can). A kind they cannot record is not offered. */
  recordNotes?: { deducted_by_us: string | null; deducted_by_customer: string | null };
  today: string;
  fromDate: string;
  toDate: string;
  initialSections: TdsSectionDTO[];
  tds: TdsReport;
  tcs: TcsReport;
}) {
  const router = useRouter();
  const [sections, setSections] = React.useState(initialSections);
  const tdsSections = sections.filter((s) => s.kind === "tds" && s.isActive);
  // Sent with each save so that a double click records one entry.
  const [saveKey, setSaveKey] = React.useState(() => crypto.randomUUID());
  const canRecord = !recordNotes.deducted_by_us || !recordNotes.deducted_by_customer;
  const [form, setForm] = React.useState({
    kind: (recordNotes.deducted_by_us && !recordNotes.deducted_by_customer ? "deducted_by_customer" : "deducted_by_us") as "deducted_by_us" | "deducted_by_customer",
    partyId: "",
    partyName: "",
    date: today,
    sectionId: tdsSections[0]?.id ?? "",
    base: "",
    tax: "",
    billId: "",
  });
  const [bills, setBills] = React.useState<OpenBill[]>([]);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [msg, setMsg] = React.useState<string | null>(null);
  const [err, setErr] = React.useState<string | null>(null);
  const [rates, setRates] = React.useState<Record<string, string>>(() =>
    Object.fromEntries(initialSections.map((s) => [s.id, String(s.rateBps / 100)]))
  );

  const post = async (key: string, body: Record<string, unknown>) => {
    setBusy(key);
    setErr(null);
    setMsg(null);
    try {
      const res = await fetch("/api/compliance", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) {
        setErr(data.error ?? "That could not be saved. Please try again.");
        return null;
      }
      return data;
    } catch {
      setErr("That could not be saved. Check that the app is running and try again.");
      return null;
    } finally {
      setBusy(null);
    }
  };

  const searchParties = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/parties?limit=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { parties: Array<{ id: string; name: string; type: string }> };
    return data.parties.map((p) => ({ value: p.id, label: p.name, sublabel: p.type }));
  }, []);

  // Bills this deduction can settle: what we owe the supplier, or what the customer owes us.
  React.useEffect(() => {
    if (!form.partyId) {
      setBills([]);
      return;
    }
    let active = true;
    const qs = new URLSearchParams({ asOfDate: today, direction: form.kind === "deducted_by_us" ? "payable" : "receivable", excludeCredits: "true" });
    fetch(`/api/parties/${form.partyId}/open-bills?${qs.toString()}`)
      .then((r) => (r.ok ? r.json() : { bills: [] }))
      .then((d) => {
        if (active) setBills(d.bills ?? []);
      })
      .catch(() => {
        if (active) setBills([]);
      });
    return () => {
      active = false;
    };
  }, [form.partyId, form.kind, today]);

  const paise = (t: string) => {
    try {
      return t.trim() ? parseRupeesToPaise(t) : 0;
    } catch {
      return 0;
    }
  };
  const section = sections.find((s) => s.id === form.sectionId);
  const suggested = section ? Math.round((paise(form.base) * section.rateBps) / 10000 / 100) * 100 : 0;

  const record = async () => {
    const basePaise = paise(form.base);
    const taxPaise = form.tax.trim() ? paise(form.tax) : suggested;
    if (!form.partyId || !form.sectionId || basePaise <= 0 || taxPaise <= 0) {
      setErr("Choose the party and the section, and enter the amount the tax is worked out on.");
      return;
    }
    const data = await post("record", {
      action: "recordTds", kind: form.kind, partyId: form.partyId, entryDate: form.date, sectionId: form.sectionId, basePaise, taxPaise,
      billReferenceId: form.billId || null,
      idempotencyKey: saveKey,
    });
    if (data) {
      setMsg(`Saved as ${data.entry.voucherNumber}: tax of ${formatINR(data.entry.taxPaise)}.`);
      setForm((f) => ({ ...f, partyId: "", partyName: "", base: "", tax: "", billId: "" }));
      setSaveKey(crypto.randomUUID());
      router.refresh();
    }
  };

  const saveRate = async (s: TdsSectionDTO) => {
    const pct = Number(rates[s.id]);
    if (!Number.isFinite(pct) || pct < 0 || pct > 50) {
      setErr("Enter the rate as a number between 0 and 50.");
      return;
    }
    const data = await post(`rate-${s.id}`, { action: "saveTdsSection", id: s.id, kind: s.kind, code: s.code, description: s.description, rateBps: Math.round(pct * 100), isActive: s.isActive });
    if (data) {
      setSections(data.sections);
      setMsg(`Rate for ${s.code} saved.`);
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <Link href="/reports" className="no-print inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Reports</span>
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">TDS and TCS</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          Tax deducted at source and tax collected at source, from {formatDateDDMMYYYY(fromDate)} to {formatDateDDMMYYYY(toDate)}.
        </p>
      </div>

      <form method="GET" className="no-print flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <label className="text-xs text-[var(--color-muted-foreground)]" htmlFor="td-from">From</label>
          <Input id="td-from" name="fromDate" type="date" defaultValue={fromDate} className="w-40" />
        </div>
        <div className="space-y-1">
          <label className="text-xs text-[var(--color-muted-foreground)]" htmlFor="td-to">To</label>
          <Input id="td-to" name="toDate" type="date" defaultValue={toDate} className="w-40" />
        </div>
        <Button type="submit" variant="outline" size="sm">Apply</Button>
      </form>

      {msg && <div role="status" className="rounded-[6px] border border-[#bbf7d0] bg-[var(--color-success-soft)] px-3 py-2 text-xs text-[var(--color-success)]">{msg}</div>}
      {err && <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">{err}</div>}

      {!canRecord && (
        <p className="no-print text-xs text-[var(--color-muted-foreground)]">TDS cannot be recorded from this sign-in. {recordNotes.deducted_by_us}</p>
      )}
      <Card className={canRecord ? "no-print" : "hidden"}>
        <CardHeader>
          <CardTitle className="text-[var(--color-foreground)] font-semibold">Record TDS</CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-2 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 items-end">
          <div className="space-y-1 lg:col-span-2">
            <Label htmlFor="td-kind">Who deducted the tax</Label>
            <Select id="td-kind" value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value as typeof form.kind, partyId: "", partyName: "", billId: "" })}>
              {!recordNotes.deducted_by_us && <option value="deducted_by_us">We deducted it from a supplier&apos;s payment</option>}
              {!recordNotes.deducted_by_customer && <option value="deducted_by_customer">A customer deducted it from what they paid us</option>}
            </Select>
          </div>
          <div className="space-y-1 lg:col-span-2">
            <Label htmlFor="td-party">{form.kind === "deducted_by_us" ? "Supplier" : "Customer"}</Label>
            <SearchCombobox id="td-party" value={form.partyId} selectedLabel={form.partyName} placeholder="Type to search parties" onSearch={searchParties} onSelect={(val, opt) => setForm((f) => ({ ...f, partyId: val, partyName: opt?.label ?? "", billId: "" }))} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="td-date">Date</Label>
            <Input id="td-date" type="date" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="td-section">Section</Label>
            <Select id="td-section" value={form.sectionId} onChange={(e) => setForm({ ...form, sectionId: e.target.value, tax: "" })}>
              {tdsSections.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.code} · {s.description} ({formatBps(s.rateBps)})
                </option>
              ))}
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="td-base">Amount the tax is on (₹)</Label>
            <Input id="td-base" inputMode="decimal" className="tabular-nums-money" value={form.base} onChange={(e) => setForm({ ...form, base: e.target.value })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="td-tax">Tax (₹)</Label>
            <Input id="td-tax" inputMode="decimal" className="tabular-nums-money" placeholder={suggested > 0 ? String(suggested / 100) : "0.00"} value={form.tax} onChange={(e) => setForm({ ...form, tax: e.target.value })} />
          </div>
          <div className="space-y-1 lg:col-span-2">
            <Label htmlFor="td-bill">Against bill</Label>
            <Select id="td-bill" value={form.billId} disabled={!form.partyId} onChange={(e) => setForm({ ...form, billId: e.target.value })}>
              <option value="">On account (no bill)</option>
              {bills.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.refNumber} ({formatINR(b.pendingAmountPaise)} pending)
                </option>
              ))}
            </Select>
          </div>
          <Button disabled={busy === "record"} onClick={() => void record()}>
            {busy === "record" ? "Saving..." : "Record TDS"}
          </Button>
        </CardContent>
      </Card>

      <Card className="overflow-hidden">
        <CardHeader>
          <CardTitle className="text-[var(--color-foreground)] font-semibold">TDS by section and party</CardTitle>
        </CardHeader>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Who deducted</TableHead>
              <TableHead>Section</TableHead>
              <TableHead>Party</TableHead>
              <TableHead>PAN</TableHead>
              <TableHead className="text-right">Entries</TableHead>
              <TableHead className="text-right">Amount (₹)</TableHead>
              <TableHead className="text-right">Tax (₹)</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {tds.rows.length === 0 ? (
              <TableRow><TableCell colSpan={7} className="text-center py-6 text-[var(--color-muted-foreground)]">No TDS recorded in this period.</TableCell></TableRow>
            ) : (
              tds.rows.map((r) => (
                <TableRow key={`${r.kind}-${r.sectionCode}-${r.partyId}`}>
                  <TableCell>{r.kind === "deducted_by_us" ? "We deducted" : "Customer deducted"}</TableCell>
                  <TableCell className="font-mono text-xs">{r.sectionCode}</TableCell>
                  <TableCell className="font-medium">{r.partyName}</TableCell>
                  <TableCell className="font-mono text-xs">{r.partyPan ?? "—"}</TableCell>
                  <TableCell className="tabular-nums-money">{r.entries}</TableCell>
                  <TableCell className="tabular-nums-money">{formatINR(r.basePaise, { showSymbol: false })}</TableCell>
                  <TableCell className="tabular-nums-money font-medium">{formatINR(r.taxPaise, { showSymbol: false })}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
        <CardContent className="p-4 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs border-t border-[var(--color-border)]">
          <div className="space-y-0.5">
            <div className="font-medium">TDS we deducted: {formatINR(tds.deductedByUsPaise)}</div>
            <div className="text-[var(--color-muted-foreground)]">
              TDS Payable ledger in this period: credited {formatINR(tds.payableLedger.creditPaise)}, paid to the government {formatINR(tds.payableLedger.debitPaise)}
            </div>
          </div>
          <div className="space-y-0.5">
            <div className="font-medium">TDS customers deducted: {formatINR(tds.deductedByCustomersPaise)}</div>
            <div className="text-[var(--color-muted-foreground)]">TDS Receivable ledger in this period: debited {formatINR(tds.receivableLedger.debitPaise)}</div>
          </div>
        </CardContent>
      </Card>

      <Card className="overflow-hidden">
        <CardHeader className="flex-row items-center justify-between gap-2">
          <CardTitle className="text-[var(--color-foreground)] font-semibold">TCS collected on sales</CardTitle>
          {!tcs.isSetUp && (
            <Button
              size="sm"
              variant="outline"
              className="no-print"
              disabled={busy === "tcs"}
              onClick={async () => {
                const data = await post("tcs", { action: "setupTcs" });
                if (data) {
                  setMsg('TCS is set up. Add the "TCS" charge below the items on a sales bill to collect it.');
                  router.refresh();
                }
              }}
            >
              {busy === "tcs" ? "Setting up..." : "Set up TCS on sales"}
            </Button>
          )}
        </CardHeader>
        {tcs.isSetUp ? (
          <>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Customer</TableHead>
                  <TableHead>PAN</TableHead>
                  <TableHead className="text-right">Bills</TableHead>
                  <TableHead className="text-right">TCS (₹)</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {tcs.rows.length === 0 ? (
                  <TableRow><TableCell colSpan={4} className="text-center py-6 text-[var(--color-muted-foreground)]">No TCS collected in this period.</TableCell></TableRow>
                ) : (
                  tcs.rows.map((r) => (
                    <TableRow key={r.partyId ?? "none"}>
                      <TableCell className="font-medium">{r.partyName ?? "—"}</TableCell>
                      <TableCell className="font-mono text-xs">{r.partyPan ?? "—"}</TableCell>
                      <TableCell className="tabular-nums-money">{r.bills}</TableCell>
                      <TableCell className="tabular-nums-money font-medium">{formatINR(r.tcsPaise, { showSymbol: false })}</TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
            <CardContent className="p-4 text-xs border-t border-[var(--color-border)]">
              <span className="font-medium">TCS collected: {formatINR(tcs.collectedPaise)}.</span>{" "}
              <span className="text-[var(--color-muted-foreground)]">
                TCS Payable ledger in this period: credited {formatINR(tcs.ledger.creditPaise)}, debited {formatINR(tcs.ledger.debitPaise)}.
              </span>
            </CardContent>
          </>
        ) : (
          <CardContent className="p-4 pt-0 text-xs text-[var(--color-muted-foreground)]">
            TCS on sales is not set up. Setting it up adds a &quot;TCS Payable&quot; ledger and a &quot;TCS&quot; charge you can add below the items on a sales bill.
          </CardContent>
        )}
      </Card>

      <Card className="no-print overflow-hidden">
        <CardHeader>
          <CardTitle className="text-[var(--color-foreground)] font-semibold">Sections and rates</CardTitle>
          <p className="text-xs text-[var(--color-muted-foreground)]">
            These rates are a starting point. Rates and limits change with each Budget, so check them against the current law and change them here.
          </p>
        </CardHeader>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Kind</TableHead>
              <TableHead>Section</TableHead>
              <TableHead>For</TableHead>
              <TableHead className="text-right w-32">Rate %</TableHead>
              <TableHead className="text-right w-24"></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sections.map((s) => (
              <TableRow key={s.id}>
                <TableCell><Badge variant="neutral">{s.kind === "tds" ? "TDS" : "TCS"}</Badge></TableCell>
                <TableCell className="font-mono text-xs">{s.code}</TableCell>
                <TableCell>{s.description}</TableCell>
                <TableCell>
                  <Input className="h-8 text-xs tabular-nums-money" aria-label={`Rate for ${s.code}`} inputMode="decimal" value={rates[s.id] ?? ""} onChange={(e) => setRates((r) => ({ ...r, [s.id]: e.target.value }))} />
                </TableCell>
                <TableCell className="text-right">
                  <Button size="sm" variant="outline" disabled={busy === `rate-${s.id}` || Number(rates[s.id]) === s.rateBps / 100} onClick={() => void saveRate(s)}>
                    {busy === `rate-${s.id}` ? "Saving..." : "Save"}
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
    </div>
  );
}
