"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

interface About {
  sells: "goods" | "services" | "both" | null;
  manyCustomersWithoutBill: boolean | null;
  dailySpendIs: "business" | "personal" | null;
  ownerNames: string[];
  staffNames: string[];
  loans: string[];
  ownAccounts: string[];
  notes: string;
  answeredAt: string | null;
}

const toLines = (list: string[]) => list.join("\n");
const fromLines = (text: string) =>
  text
    .split(/[\n,;]+/)
    .map((x) => x.trim())
    .filter(Boolean);

function Choice<T extends string>({ name, value, onChange, options }: { name: string; value: T | null; onChange: (v: T) => void; options: Array<[T, string]> }) {
  return (
    <div className="flex flex-wrap gap-x-5 gap-y-1.5 text-sm">
      {options.map(([key, label]) => (
        <label key={key} className="inline-flex items-center gap-2">
          <input type="radio" name={name} checked={value === key} onChange={() => onChange(key)} />
          <span>{label}</span>
        </label>
      ))}
    </div>
  );
}

/**
 * "About my business": a few plain questions, asked once. The answers let the app read bank
 * statements and bills the way the owner would. Nothing here changes the books.
 */
export function AboutBusinessClient({ initial, canSave, backTo }: { initial: About; canSave: boolean; backTo: string }) {
  const [sells, setSells] = React.useState(initial.sells);
  const [noBill, setNoBill] = React.useState<"yes" | "no" | null>(initial.manyCustomersWithoutBill === null ? null : initial.manyCustomersWithoutBill ? "yes" : "no");
  const [daily, setDaily] = React.useState(initial.dailySpendIs);
  const [owners, setOwners] = React.useState(toLines(initial.ownerNames));
  const [staff, setStaff] = React.useState(toLines(initial.staffNames));
  const [loans, setLoans] = React.useState(toLines(initial.loans));
  const [accounts, setAccounts] = React.useState(toLines(initial.ownAccounts));
  const [notes, setNotes] = React.useState(initial.notes);
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<string | null>(null);
  const [err, setErr] = React.useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const res = await fetch("/api/about-business", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sells,
          manyCustomersWithoutBill: noBill === null ? null : noBill === "yes",
          dailySpendIs: daily,
          ownerNames: fromLines(owners),
          staffNames: fromLines(staff),
          loans: fromLines(loans),
          ownAccounts: fromLines(accounts),
          notes,
        }),
      });
      const data = await res.json();
      if (!res.ok) setErr(data.error ?? "Your answers could not be saved.");
      else setMsg("Saved. Your next bank statement and bills will be read with this in mind.");
    } catch {
      setErr("Your answers could not be saved. Check that the app is running and try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4 max-w-3xl">
      <div>
        <Link href={backTo} className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Back</span>
        </Link>
        <h1 className="mt-1 text-xl font-semibold tracking-tight">About my business</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          A few plain questions, asked once. They help the app understand your bank statements and bills without asking you about each line. Nothing here changes your books, and you can
          change the answers at any time.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="font-semibold text-[var(--color-foreground)]">What you sell</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1.5">
            <Label>What do you sell?</Label>
            <Choice name="sells" value={sells} onChange={setSells} options={[["goods", "Goods"], ["services", "Services"], ["both", "Both"]]} />
          </div>
          <div className="space-y-1.5">
            <Label>Do you make a bill in this app for every sale?</Label>
            <Choice name="nobill" value={noBill} onChange={setNoBill} options={[["no", "Yes, a bill for every sale"], ["yes", "No, many customers just pay without a bill"]]} />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="font-semibold text-[var(--color-foreground)]">Money that is yours, not the business&apos;s</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1.5">
            <Label>Food, fuel and travel paid from this bank account are usually</Label>
            <Choice name="daily" value={daily} onChange={setDaily} options={[["business", "Business expenses"], ["personal", "My personal spending"]]} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ab-owners">Names of the owners and family members (one per line)</Label>
            <Textarea id="ab-owners" rows={3} value={owners} onChange={(e) => setOwners(e.target.value)} placeholder={"Neha Goel\nRakesh Goel"} />
            <p className="text-xs text-[var(--color-muted-foreground)]">Money from or to these people is treated as your own money, never as a sale.</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ab-accounts">Other bank accounts and cards that are yours (one per line)</Label>
            <Textarea id="ab-accounts" rows={2} value={accounts} onChange={(e) => setAccounts(e.target.value)} placeholder={"SBI savings\nHDFC credit card"} />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="font-semibold text-[var(--color-foreground)]">Staff and loans</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="ab-staff">Names of your staff (one per line)</Label>
            <Textarea id="ab-staff" rows={3} value={staff} onChange={(e) => setStaff(e.target.value)} placeholder={"Raju Driver\nSita Kumari"} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ab-loans">Loans and EMIs you have (one per line)</Label>
            <Textarea id="ab-loans" rows={2} value={loans} onChange={(e) => setLoans(e.target.value)} placeholder={"Bajaj Finance, EMI 12,500 a month"} />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="font-semibold text-[var(--color-foreground)]">Anything else we should know?</CardTitle>
        </CardHeader>
        <CardContent className="space-y-1.5">
          <Textarea aria-label="Anything else we should know" rows={4} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={"Payments to Sharma Transport are freight.\nMoney from Neha is my wife putting money in."} />
          <p className="text-xs text-[var(--color-muted-foreground)]">Write it the way you would tell a new accountant. This note is used only when the AI helper is set up.</p>
        </CardContent>
      </Card>

      {msg && <div role="status" className="rounded-[6px] border border-[#bbf7d0] bg-[var(--color-success-soft)] px-3 py-2 text-xs text-[var(--color-success)]">{msg}</div>}
      {err && <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">{err}</div>}
      {canSave && (
        <div className="flex items-center gap-2">
          <Button onClick={() => void save()} disabled={busy}>
            {busy ? "Saving…" : "Save my answers"}
          </Button>
          <Link href={backTo}>
            <Button variant="ghost">Not now</Button>
          </Link>
        </div>
      )}
    </div>
  );
}
