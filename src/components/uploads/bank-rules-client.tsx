"use client";

import { parseRupeesToPaise } from "@/lib/accounting/money";
import * as React from "react";
import Link from "next/link";
import { ArrowLeft, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { SearchCombobox, type ComboboxOption } from "@/components/ui/search-combobox";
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
  const [openingBal, setOpeningBal] = React.useState("");

  const [pattern, setPattern] = React.useState("");
  const [priority, setPriority] = React.useState("50");
  const [matchType, setMatchType] = React.useState<"contains" | "starts_with" | "exact" | "regex">("contains");
  const [targetAccountId, setTargetAccountId] = React.useState(accounts[0]?.id ?? "");
  const [voucherType, setVoucherType] = React.useState<"receipt" | "payment" | "contra" | "journal">("payment");

  const [busy, setBusy] = React.useState<string | null>(null);
  const [toDelete, setToDelete] = React.useState<{ id: string; pattern: string } | null>(null);
  const [targetLabel, setTargetLabel] = React.useState(accounts[0]?.name ?? "");
  const ledgerOptions = React.useMemo<ComboboxOption[]>(() => accounts.map((a) => ({ value: a.id, label: a.name })), [accounts]);
  const searchLedgers = React.useCallback(
    async (q: string) => {
      const t = q.trim().toLowerCase();
      return (t ? ledgerOptions.filter((o) => o.label.toLowerCase().includes(t)) : ledgerOptions).slice(0, 25);
    },
    [ledgerOptions]
  );

  const addBank = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setBusy("bank");
    try {
      const res = await fetch("/api/bank-accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bankName, accountNumber: acctNo || null, ifsc: ifsc || null, branch: branch || null, ...(openingBal.trim() ? { openingBalancePaise: parseRupeesToPaise(openingBal) } : {}) }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "The bank account could not be added.");
        return;
      }
      setBanks((p) => [...p, data.bankAccount]);
      setBankName("");
      setAcctNo("");
      setIfsc("");
      setBranch("");
      setOpeningBal("");
    } catch {
      setError("The bank account could not be added. Check that the app is running and try again.");
    } finally {
      setBusy(null);
    }
  };

  const addRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!targetAccountId) {
      setError("Choose the ledger this rule should post to.");
      return;
    }
    setError(null);
    setBusy("rule");
    try {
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
        setError(data.error ?? "The rule could not be saved.");
        return;
      }
      const listRes = await fetch("/api/bank-rules", { cache: "no-store" });
      if (listRes.ok) {
        const ld = await listRes.json();
        setRules(ld.rules);
      }
      setPattern("");
    } catch {
      setError("The rule could not be saved. Check that the app is running and try again.");
    } finally {
      setBusy(null);
    }
  };

  const removeRule = async () => {
    if (!toDelete) return;
    setBusy("delete");
    setError(null);
    try {
      const res = await fetch(`/api/bank-rules/${toDelete.id}`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data.error ?? "The rule could not be removed.");
        return;
      }
      // The row goes only once the rule is really gone.
      setRules((p) => p.filter((r) => r.id !== toDelete.id));
    } catch {
      setError("The rule could not be removed. Check that the app is running and try again.");
    } finally {
      setBusy(null);
      setToDelete(null);
    }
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
          <form onSubmit={addBank} className="grid grid-cols-1 sm:grid-cols-6 gap-2">
            <Input required placeholder={en.uploads.rules.bankName} value={bankName} onChange={(e) => setBankName(e.target.value)} />
            <Input placeholder={en.uploads.rules.accountNo} value={acctNo} onChange={(e) => setAcctNo(e.target.value)} />
            <Input placeholder={en.uploads.rules.ifsc} value={ifsc} onChange={(e) => setIfsc(e.target.value.toUpperCase())} />
            <Input placeholder={en.uploads.rules.branch} value={branch} onChange={(e) => setBranch(e.target.value)} />
            <Input aria-label="Opening balance in rupees" inputMode="decimal" className="tabular-nums-money" placeholder="Opening balance (₹)" value={openingBal} onChange={(e) => setOpeningBal(e.target.value)} />
            <Button type="submit" size="sm" disabled={busy !== null}>{busy === "bank" ? en.common.saving : en.common.save}</Button>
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
                <option value="regex">Pattern (advanced)</option>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>{en.uploads.rules.targetAccount}</Label>
              <SearchCombobox
                value={targetAccountId}
                selectedLabel={targetLabel || undefined}
                placeholder="Search ledger..."
                initialOptions={ledgerOptions.slice(0, 25)}
                onSearch={searchLedgers}
                onSelect={(val, opt) => {
                  setTargetAccountId(val);
                  setTargetLabel(opt?.label ?? "");
                }}
              />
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
            <Button type="submit" size="sm" disabled={busy !== null}>{busy === "rule" ? en.common.saving : en.common.save}</Button>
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
                <TableCell className="text-xs">{r.matchType === "regex" ? "Pattern (advanced)" : r.matchType === "starts_with" ? "Starts with" : r.matchType === "exact" ? "Exact" : "Contains"}</TableCell>
                <TableCell className="text-xs">{r.targetAccountName}</TableCell>
                <TableCell className="text-xs capitalize">{r.voucherType}</TableCell>
                <TableCell className="tabular-nums-money text-xs">{r.hitCount}</TableCell>
                <TableCell className="text-right">
                  <Button variant="ghost" size="icon" disabled={busy !== null} onClick={() => setToDelete({ id: r.id, pattern: r.pattern })} aria-label={en.uploads.rules.delete}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
      <ConfirmDialog
        open={Boolean(toDelete)}
        title="Remove this rule?"
        description={toDelete ? `Bank lines that match "${toDelete.pattern}" will no longer be filled in for you. Lines already posted are not changed.` : ""}
        confirmLabel="Remove rule"
        variant="danger"
        busy={busy === "delete"}
        onCancel={() => setToDelete(null)}
        onConfirm={() => void removeRule()}
      />
    </div>
  );
}
