"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowLeft, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { en } from "@/lib/i18n/en";

interface BankItem {
  id: string;
  bankName: string;
  accountNumberMasked: string | null;
  ifsc: string | null;
  branch: string | null;
}

interface RuleItem {
  id: string;
  priority: number;
  matchField: string;
  matchType: string;
  pattern: string;
  targetAccountName: string;
  voucherType: string;
  hitCount: number;
  isActive: boolean;
}

interface AccountOption {
  id: string;
  name: string;
  groupName: string;
}

export function BankRulesClient({
  initialBanks,
  initialRules,
  accounts,
}: {
  initialBanks: BankItem[];
  initialRules: RuleItem[];
  accounts: AccountOption[];
}) {
  const [banks, setBanks] = React.useState(initialBanks);
  const [rules, setRules] = React.useState(initialRules);
  const [error, setError] = React.useState<string | null>(null);

  const [bankName, setBankName] = React.useState("");
  const [acctNo, setAcctNo] = React.useState("");
  const [ifsc, setIfsc] = React.useState("");
  const [branch, setBranch] = React.useState("");

  const [pattern, setPattern] = React.useState("");
  const [priority, setPriority] = React.useState("50");
  const [matchType, setMatchType] = React.useState<"contains" | "starts_with" | "exact" | "regex">("contains");
  const [targetAccountId, setTargetAccountId] = React.useState(accounts[0]?.id ?? "");
  const [voucherType, setVoucherType] = React.useState<"receipt" | "payment" | "contra" | "journal">("payment");

  const addBank = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const res = await fetch("/api/bank-accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bankName, accountNumber: acctNo || null, ifsc: ifsc || null, branch: branch || null }),
    });
    const data = await res.json();
    if (!res.ok) {
      setError(data.error ?? "Failed to add bank");
      return;
    }
    setBanks((p) => [...p, data.bankAccount]);
    setBankName("");
    setAcctNo("");
    setIfsc("");
    setBranch("");
  };

  const addRule = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const res = await fetch("/api/bank-rules", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pattern,
        priority: Number.parseInt(priority, 10) || 100,
        matchType,
        targetAccountId,
        voucherType,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      setError(data.error ?? "Failed to add rule");
      return;
    }
    const listRes = await fetch("/api/bank-rules", { cache: "no-store" });
    if (listRes.ok) {
      const ld = await listRes.json();
      setRules(ld.rules);
    }
    setPattern("");
  };

  const removeRule = async (id: string) => {
    await fetch(`/api/bank-rules/${id}`, { method: "DELETE" });
    setRules((p) => p.filter((r) => r.id !== id));
  };

  return (
    <div className="space-y-5">
      <div>
        <Link
          href="/uploads"
          className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>{en.uploads.title}</span>
        </Link>
        <h1 className="text-xl font-semibold tracking-tight mt-1">{en.uploads.rules.title}</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">{en.uploads.rules.subtitle}</p>
      </div>

      {error && (
        <div className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
          {error}
        </div>
      )}

      {/* Bank Accounts */}
      <Card>
        <CardHeader>
          <CardTitle className="text-[var(--color-foreground)] font-semibold">
            {en.uploads.rules.addBankTitle}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <form onSubmit={addBank} className="grid grid-cols-1 sm:grid-cols-5 gap-2">
            <Input required placeholder={en.uploads.rules.bankName} value={bankName} onChange={(e) => setBankName(e.target.value)} />
            <Input placeholder={en.uploads.rules.accountNo} value={acctNo} onChange={(e) => setAcctNo(e.target.value)} />
            <Input placeholder={en.uploads.rules.ifsc} value={ifsc} onChange={(e) => setIfsc(e.target.value.toUpperCase())} />
            <Input placeholder={en.uploads.rules.branch} value={branch} onChange={(e) => setBranch(e.target.value)} />
            <Button type="submit" size="sm">{en.common.save}</Button>
          </form>
          {banks.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {banks.map((b) => (
                <Badge key={b.id} variant="neutral">
                  {b.bankName} {b.accountNumberMasked ? `· ${b.accountNumberMasked}` : ""}
                </Badge>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Priority Rules */}
      <Card className="overflow-hidden">
        <CardHeader>
          <CardTitle className="text-[var(--color-foreground)] font-semibold">
            {en.uploads.rules.addRuleTitle}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <form onSubmit={addRule} className="grid grid-cols-1 sm:grid-cols-6 gap-2 items-end">
            <div className="space-y-1">
              <Label>{en.uploads.rules.pattern}</Label>
              <Input required value={pattern} onChange={(e) => setPattern(e.target.value)} placeholder="e.g. SMS CHGS" />
            </div>
            <div className="space-y-1">
              <Label>{en.uploads.rules.matchType}</Label>
              <Select value={matchType} onChange={(e) => setMatchType(e.target.value as typeof matchType)}>
                <option value="contains">Contains</option>
                <option value="starts_with">Starts with</option>
                <option value="exact">Exact</option>
                <option value="regex">Regex</option>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>{en.uploads.rules.targetAccount}</Label>
              <Select value={targetAccountId} onChange={(e) => setTargetAccountId(e.target.value)}>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </Select>
            </div>
            <div className="space-y-1">
              <Label>{en.uploads.rules.voucherType}</Label>
              <Select value={voucherType} onChange={(e) => setVoucherType(e.target.value as typeof voucherType)}>
                <option value="payment">Payment</option>
                <option value="receipt">Receipt</option>
                <option value="contra">Contra</option>
                <option value="journal">Journal</option>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>{en.uploads.rules.priority}</Label>
              <Input type="number" min={1} value={priority} onChange={(e) => setPriority(e.target.value)} />
            </div>
            <Button type="submit" size="sm">{en.common.save}</Button>
          </form>
        </CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Priority</TableHead>
              <TableHead>{en.uploads.rules.pattern}</TableHead>
              <TableHead>{en.uploads.rules.matchType}</TableHead>
              <TableHead>{en.uploads.rules.targetAccount}</TableHead>
              <TableHead>{en.uploads.rules.voucherType}</TableHead>
              <TableHead className="text-right">{en.uploads.rules.hits}</TableHead>
              <TableHead className="text-right">{en.common.actions}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rules.map((r) => (
              <TableRow key={r.id}>
                <TableCell className="tabular-nums">{r.priority}</TableCell>
                <TableCell className="font-mono text-xs">{r.pattern}</TableCell>
                <TableCell className="text-xs capitalize">{r.matchType.replace("_", " ")}</TableCell>
                <TableCell className="text-xs">{r.targetAccountName}</TableCell>
                <TableCell className="text-xs capitalize">{r.voucherType}</TableCell>
                <TableCell className="tabular-nums-money text-xs">{r.hitCount}</TableCell>
                <TableCell className="text-right">
                  <Button variant="ghost" size="icon" onClick={() => void removeRule(r.id)} aria-label={en.uploads.rules.delete}>
                    <Trash2 className="h-3.5 w-3.5" />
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
