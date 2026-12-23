"use client";

import { PayeeCards } from "./payee-cards";
import { extractPayee } from "@/lib/bank/payee";
import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, Check, RotateCcw, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { SearchCombobox, type ComboboxOption } from "@/components/ui/search-combobox";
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
import { formatDateDDMMYYYY, formatINR, parseRupeesToPaise } from "@/lib/accounting/money";
import { Split, Trash2 } from "lucide-react";

interface AccountOption {
  id: string;
  name: string;
  groupName: string;
  isPartyLedger: number;
}

interface BankRowItem {
  id: string;
  txnDate: string;
  narration: string;
  referenceNo: string | null;
  debitPaise: number;
  creditPaise: number;
  balancePaise: number | null;
  isDuplicate: boolean;
  matchSource: string;
  suggestedAccountId: string | null;
  suggestedPartyId: string | null;
  suggestedVoucherType: string | null;
  confidenceBps: number;
  reviewStatus: string;
  postedVoucherId: string | null;
  rawJson?: string | null;
}

interface BatchInfo {
  id: string;
  fileName: string;
  status: string;
  openingBalancePaise: number | null;
  closingBalancePaise: number | null;
  computedClosingPaise: number | null;
  balanceCheckPassed: number | null;
  totalDebitPaise: number;
  totalCreditPaise: number;
  totalRows: number;
  postedRows: number;
  statementInfo?: {
    balance: { firstBreak: { lineNumber: number; txnDate: string; narration: string; expectedBalancePaise: number; statedBalancePaise: number } | null; closingFrom: string | null } | null;
    detectedBank: string | null;
    differentBank: boolean;
  };
}

interface BankReviewClientProps {
  /** Why this person cannot post from a statement; the reason is shown in place of the button. */
  postNote?: string | null;
  initialBatch: BatchInfo;
  bankAccount: { bankName: string; accountNumberMasked: string | null } | null;
  initialRows: BankRowItem[];
  accounts: AccountOption[];
  mappingPreview: {
    headers: string[];
    headerRowIndex: number;
    sampleRows: string[][];
  } | null;
  openBillsByParty?: Record<
    string,
    Array<{ id: string; refNumber: string; direction?: "receivable" | "payable"; pendingAmountPaise: number }>
  >;
  creditsByParty?: Record<
    string,
    Array<{ id: string; refNumber: string; pendingAmountPaise: number }>
  >;
  initialUnreadableRows?: Array<{ rowNumber: number; rawText: string; reason: string }>;
}

export function BankReviewClient({
  initialBatch,
  bankAccount,
  initialRows,
  initialUnreadableRows = [],
  accounts,
  mappingPreview,
  openBillsByParty = {},
  creditsByParty = {},
  postNote = null,
}: BankReviewClientProps) {
  const router = useRouter();
  const [batch, setBatch] = React.useState(initialBatch);
  const [rows, setRows] = React.useState(initialRows);
  const [unreadableRows, setUnreadableRows] = React.useState(initialUnreadableRows);
  const [filter, setFilter] = React.useState<"all" | "pending" | "matched" | "duplicates" | "suspense">("all");
  const [busy, setBusy] = React.useState(false);
  const [confirmUndoOpen, setConfirmUndoOpen] = React.useState(false);
  // Round 5: one card per payee is the usual way in; the line-by-line table holds the accounting details.
  const [view, setView] = React.useState<"payees" | "lines">("payees");
  const [payeeRefresh, setPayeeRefresh] = React.useState(0);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [partiesLeft, setPartiesLeft] = React.useState<Array<{ id: string; name: string; unused: boolean }>>([]);
  const [removingParties, setRemovingParties] = React.useState(false);
  // "I have checked the statement; post anyway" for a statement that does not add up.
  const [mismatchChecked, setMismatchChecked] = React.useState(false);
  const [movingBank, setMovingBank] = React.useState(false);
  const mismatch = batch.balanceCheckPassed === 0;
  const postBlocked = mismatch && !mismatchChecked;
  const [error, setError] = React.useState<string | null>(null);
  const [splitRow, setSplitRow] = React.useState<BankRowItem | null>(null);
  const [rulePromptRow, setRulePromptRow] = React.useState<{ rowId: string; pattern: string } | null>(null);
  const accountOptions = React.useMemo<ComboboxOption[]>(
    () => accounts.map((a) => ({ value: a.id, label: a.name, sublabel: a.groupName })),
    [accounts]
  );
  const searchAccounts = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/accounts?limit=25&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { accounts: AccountOption[] };
    return data.accounts.map((a) => ({ value: a.id, label: a.name, sublabel: a.groupName }));
  }, []);
  const [skippedPostRows, setSkippedPostRows] = React.useState<
    Array<{ rowId: string; rowIndex: number; narration: string; reason: string }>
  >([]);

  // Manual column mapping state
  const headers = mappingPreview?.headers ?? [];
  const [mapBankName, setMapBankName] = React.useState(bankAccount?.bankName ?? "Custom Bank");
  const [dateCol, setDateCol] = React.useState(headers[0] ?? "");
  const [narrationCol, setNarrationCol] = React.useState(headers[1] ?? "");
  const [refCol, setRefCol] = React.useState("");
  const [debitCol, setDebitCol] = React.useState("");
  const [creditCol, setCreditCol] = React.useState("");
  const [amountCol, setAmountCol] = React.useState("");
  const [typeCol, setTypeCol] = React.useState("");
  const [balanceCol, setBalanceCol] = React.useState("");
  const [saveMapping, setSaveMapping] = React.useState(true);

  const reloadRowsOnly = async () => {
    try {
      const res = await fetch(`/api/uploads/${batch.id}`, { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      if (data.batch) setBatch(data.batch);
      if (Array.isArray(data.rows)) setRows(data.rows);
    } catch {
      // the cards themselves already show the answer; the counts follow on the next reload
    }
  };

  const reloadDetail = async () => {
    const res = await fetch(`/api/uploads/${batch.id}`, { cache: "no-store" });
    if (res.ok) {
      const data = await res.json();
      setBatch(data.batch);
      setRows(data.rows);
      setPayeeRefresh((n) => n + 1);
    }
    router.refresh();
  };

  const handleApplyMapping = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/uploads/${batch.id}/map`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bankName: mapBankName,
          dateCol,
          narrationCol,
          refCol: refCol || null,
          debitCol: debitCol || null,
          creditCol: creditCol || null,
          amountCol: amountCol || null,
          typeCol: typeCol || null,
          balanceCol: balanceCol || null,
          headerRowIndex: mappingPreview?.headerRowIndex ?? 0,
          saveMapping,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Failed to apply column mapping");
        return;
      }
      setBatch(data.batch);
      setRows(data.rows);
      setPayeeRefresh((n) => n + 1);
      if (Array.isArray(data.unreadableRows)) setUnreadableRows(data.unreadableRows);
      router.refresh();
    } catch {
      setError("That could not be done. Check that the app is running and try again.");
    } finally {
      setBusy(false);
    }
  };

  const patchRow = async (
    rowId: string,
    patch: Record<string, unknown>,
    promptPattern?: string
  ) => {
    setError(null);
    const res = await fetch(`/api/uploads/${batch.id}/rows/${rowId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    const data = await res.json();
    if (!res.ok) {
      setError(data.error ?? "Failed to update row");
      return;
    }
    setRows((prev) =>
      prev.map((r) => (r.id === rowId ? { ...r, ...data.row, isDuplicate: r.isDuplicate } : r))
    );
    if (typeof data.ruleAppliedCount === "number") {
      setNotice(data.ruleAppliedCount > 0 ? `Rule saved. Applied to ${data.ruleAppliedCount} more line${data.ruleAppliedCount === 1 ? "" : "s"}.` : "Rule saved. No other waiting line matches it.");
      await reloadDetail();
    }
    if (promptPattern) {
      const payee = extractPayee(promptPattern);
      setRulePromptRow({ rowId, pattern: payee.payeeName ?? payee.remark ?? promptPattern.replace(/[0-9]{5,}/g, " ").replace(/\s+/g, " ").trim().slice(0, 40) });
    }
  };

  const handleApproveHigh = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/uploads/${batch.id}/approve-high`, { method: "POST" });
      if (!res.ok) {
        const d = await res.json();
        setError(d.error ?? "Failed");
        return;
      }
      await reloadDetail();
    } catch {
      setError("That could not be done. Check that the app is running and try again.");
    } finally {
      setBusy(false);
    }
  };

  const handlePost = async () => {
    setBusy(true);
    setError(null);
    setSkippedPostRows([]);
    try {
      const res = await fetch(`/api/uploads/${batch.id}/post`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(mismatch && mismatchChecked ? { confirmBalanceMismatch: true } : {}),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "The entries could not be posted.");
        return;
      }
      setNotice(
        `Posted ${data.postedCount} entr${data.postedCount === 1 ? "y" : "ies"}.` +
          (data.alreadyEnteredCount > 0 ? ` ${data.alreadyEnteredCount} transfer${data.alreadyEnteredCount === 1 ? " was" : "s were"} already entered from your other account's statement and ${data.alreadyEnteredCount === 1 ? "was" : "were"} not entered again.` : "")
      );
      if (Array.isArray(data.skipped) && data.skipped.length > 0) {
        setSkippedPostRows(data.skipped);
      }
      await reloadDetail();
    } catch {
      setError("That could not be done. Check that the app is running and try again.");
    } finally {
      setBusy(false);
    }
  };

  const handleUndo = () => {
    setConfirmUndoOpen(true);
  };

  const executeUndo = async () => {
    setConfirmUndoOpen(false);
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/uploads/${batch.id}/undo`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "The import could not be undone.");
        return;
      }
      setPartiesLeft(Array.isArray(data.partiesLeft) ? data.partiesLeft : []);
      setNotice(`Undone: ${data.cancelledCount} entr${data.cancelledCount === 1 ? "y was" : "ies were"} removed from your books.`);
      await reloadDetail();
    } catch {
      setError("That could not be done. Check that the app is running and try again.");
    } finally {
      setBusy(false);
    }
  };

  const counts = React.useMemo(() => {
    return {
      all: rows.length,
      pending: rows.filter((r) => r.reviewStatus === "pending").length,
      matched: rows.filter((r) => r.matchSource !== "suspense").length,
      duplicates: rows.filter((r) => r.isDuplicate).length,
      suspense: rows.filter((r) => r.matchSource === "suspense").length,
      confirmed: rows.filter((r) => r.reviewStatus === "confirmed").length,
      highPending: rows.filter(
        (r) =>
          r.reviewStatus === "pending" &&
          !r.isDuplicate &&
          r.matchSource !== "suspense" &&
          r.confidenceBps >= 8000
      ).length,
    };
  }, [rows]);

  const filtered = React.useMemo(() => {
    return rows.filter((r) => {
      if (filter === "pending") return r.reviewStatus === "pending";
      if (filter === "matched") return r.matchSource !== "suspense";
      if (filter === "duplicates") return r.isDuplicate;
      if (filter === "suspense") return r.matchSource === "suspense";
      return true;
    });
  }, [rows, filter]);

  // If mapping step is needed
  if (batch.status === "uploaded" && mappingPreview) {
    return (
      <div className="space-y-4">
        <Link
          href="/uploads"
          className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>{en.uploads.title}</span>
        </Link>

        <Card>
          <CardHeader>
            <CardTitle className="text-[var(--color-foreground)] font-semibold">
              {en.uploads.mapping.title}
            </CardTitle>
            <p className="text-xs text-[var(--color-muted-foreground)]">
              {en.uploads.mapping.description}
            </p>
          </CardHeader>
          <CardContent className="space-y-4">
            {error && (
              <div className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
                {error}
              </div>
            )}
            <form onSubmit={handleApplyMapping} className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="space-y-1">
                <Label>{en.uploads.mapping.bankLabel}</Label>
                <Input value={mapBankName} onChange={(e) => setMapBankName(e.target.value)} required />
              </div>
              <div className="space-y-1">
                <Label>{en.uploads.mapping.dateCol}</Label>
                <Select value={dateCol} onChange={(e) => setDateCol(e.target.value)} required>
                  {headers.map((h) => (
                    <option key={h} value={h}>{h}</option>
                  ))}
                </Select>
              </div>
              <div className="space-y-1">
                <Label>{en.uploads.mapping.narrationCol}</Label>
                <Select value={narrationCol} onChange={(e) => setNarrationCol(e.target.value)} required>
                  {headers.map((h) => (
                    <option key={h} value={h}>{h}</option>
                  ))}
                </Select>
              </div>
              <div className="space-y-1">
                <Label>{en.uploads.mapping.debitCol}</Label>
                <Select value={debitCol} onChange={(e) => setDebitCol(e.target.value)}>
                  <option value="">—</option>
                  {headers.map((h) => (
                    <option key={h} value={h}>{h}</option>
                  ))}
                </Select>
              </div>
              <div className="space-y-1">
                <Label>{en.uploads.mapping.creditCol}</Label>
                <Select value={creditCol} onChange={(e) => setCreditCol(e.target.value)}>
                  <option value="">—</option>
                  {headers.map((h) => (
                    <option key={h} value={h}>{h}</option>
                  ))}
                </Select>
              </div>
              <div className="space-y-1">
                <Label>{en.uploads.mapping.balanceCol}</Label>
                <Select value={balanceCol} onChange={(e) => setBalanceCol(e.target.value)}>
                  <option value="">—</option>
                  {headers.map((h) => (
                    <option key={h} value={h}>{h}</option>
                  ))}
                </Select>
              </div>
              <div className="space-y-1">
                <Label>{en.uploads.mapping.amountCol}</Label>
                <Select value={amountCol} onChange={(e) => setAmountCol(e.target.value)}>
                  <option value="">—</option>
                  {headers.map((h) => (
                    <option key={h} value={h}>{h}</option>
                  ))}
                </Select>
              </div>
              <div className="space-y-1">
                <Label>{en.uploads.mapping.typeCol}</Label>
                <Select value={typeCol} onChange={(e) => setTypeCol(e.target.value)}>
                  <option value="">—</option>
                  {headers.map((h) => (
                    <option key={h} value={h}>{h}</option>
                  ))}
                </Select>
              </div>
              <div className="space-y-1">
                <Label>{en.uploads.mapping.refCol}</Label>
                <Select value={refCol} onChange={(e) => setRefCol(e.target.value)}>
                  <option value="">—</option>
                  {headers.map((h) => (
                    <option key={h} value={h}>{h}</option>
                  ))}
                </Select>
              </div>
              <div className="sm:col-span-3 flex items-center justify-between pt-2">
                <label className="inline-flex items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={saveMapping}
                    onChange={(e) => setSaveMapping(e.target.checked)}
                  />
                  <span>{en.uploads.mapping.saveForBank}</span>
                </label>
                <Button type="submit" disabled={busy}>
                  {en.uploads.mapping.applyMapping}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <Link
            href="/uploads"
            className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>{en.uploads.title}</span>
          </Link>
          <div className="flex items-center gap-2 flex-wrap mt-1">
            <h1 className="text-lg font-semibold tracking-tight">
              {bankAccount?.bankName ?? "Bank"} · {batch.fileName}
            </h1>
            <Badge
              variant={
                batch.status === "posted"
                  ? "success"
                  : batch.status === "undone"
                    ? "neutral"
                    : "warning"
              }
            >
              {en.uploads.statuses[batch.status as keyof typeof en.uploads.statuses] ?? batch.status}
            </Badge>
          </div>
          <p className="text-xs text-[var(--color-subtle-foreground)]">
            {view === "lines" ? en.uploads.review.keyboardHint : "Answer who each payee is, then post. Nothing is entered in your books until you post."}
          </p>
        </div>

        {batch.postedRows > 0 && (
          <Button variant="outline" size="sm" onClick={() => void handleUndo()} disabled={busy}>
            <RotateCcw className="h-3.5 w-3.5" />
            <span>{en.uploads.undoImport}</span>
          </Button>
        )}
      </div>

      {/* Balance Verification Strip */}
      <Card className="p-3">
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-4">
            <span>
              {en.uploads.review.opening}:{" "}
              <strong className="tabular-nums">
                {batch.openingBalancePaise !== null ? formatINR(batch.openingBalancePaise) : "—"}
              </strong>
            </span>
            <span className="text-[var(--color-success)]">
              {en.uploads.review.credits}:{" "}
              <strong className="tabular-nums">{formatINR(batch.totalCreditPaise)}</strong>
            </span>
            <span className="text-[var(--color-danger)]">
              {en.uploads.review.debits}:{" "}
              <strong className="tabular-nums">{formatINR(batch.totalDebitPaise)}</strong>
            </span>
            <span>
              {en.uploads.review.computed}:{" "}
              <strong className="tabular-nums">
                {batch.computedClosingPaise !== null ? formatINR(batch.computedClosingPaise) : "—"}
              </strong>
            </span>
            <span>
              {en.uploads.review.closing}:{" "}
              <strong className="tabular-nums">
                {batch.closingBalancePaise !== null ? formatINR(batch.closingBalancePaise) : "—"}
              </strong>
            </span>
          </div>
          {batch.balanceCheckPassed === 1 ? (
            <Badge variant="success">{en.uploads.review.balanced}</Badge>
          ) : batch.balanceCheckPassed === 0 ? (
            <Badge variant="danger">{en.uploads.review.mismatch}</Badge>
          ) : null}
        </div>
      </Card>

      {batch.statementInfo?.balance?.closingFrom === "last_line" && batch.balanceCheckPassed === 1 && (
        <div className="text-xs text-[var(--color-muted-foreground)]">The statement&apos;s own closing balance was not found, so it was taken from the balance shown on the last line.</div>
      )}

      {mismatch && batch.status !== "posted" && batch.status !== "undone" && (
        <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs space-y-1.5">
          <div className="font-semibold text-[var(--color-danger)]">This statement does not add up, so it cannot be posted yet.</div>
          {batch.statementInfo?.balance?.firstBreak ? (
            <div>
              The balance first stops agreeing at <strong>line {batch.statementInfo.balance.firstBreak.lineNumber}</strong> ({formatDateDDMMYYYY(batch.statementInfo.balance.firstBreak.txnDate)}, &quot;
              {batch.statementInfo.balance.firstBreak.narration}&quot;). Going by the line before it, the balance should be{" "}
              <strong className="tabular-nums">{formatINR(batch.statementInfo.balance.firstBreak.expectedBalancePaise)}</strong>, but the statement shows{" "}
              <strong className="tabular-nums">{formatINR(batch.statementInfo.balance.firstBreak.statedBalancePaise)}</strong>, a difference of{" "}
              <strong className="tabular-nums">{formatINR(Math.abs(batch.statementInfo.balance.firstBreak.expectedBalancePaise - batch.statementInfo.balance.firstBreak.statedBalancePaise))}</strong>. A line just
              before it may be missing, or this line&apos;s amount may have been read wrongly.
            </div>
          ) : (
            <div>
              Opening balance plus money in, less money out, comes to{" "}
              <strong className="tabular-nums">{batch.computedClosingPaise !== null ? formatINR(batch.computedClosingPaise) : "an unknown amount"}</strong>, but the statement closes at{" "}
              <strong className="tabular-nums">{batch.closingBalancePaise !== null ? formatINR(batch.closingBalancePaise) : "an unknown amount"}</strong>. A line may be missing or read wrongly.
            </div>
          )}
          <label className="inline-flex items-center gap-1.5 font-medium">
            <input type="checkbox" checked={mismatchChecked} onChange={(e) => setMismatchChecked(e.target.checked)} />
            <span>I have checked the statement; post anyway</span>
          </label>
        </div>
      )}

      {batch.statementInfo?.differentBank && batch.statementInfo.detectedBank && batch.status !== "posted" && batch.status !== "undone" && (
        <div role="alert" className="rounded-[6px] border border-[#fde68a] bg-[var(--color-warning-soft)] px-3 py-2 text-xs space-y-1.5">
          <div>
            This looks like a statement from <strong>{batch.statementInfo.detectedBank}</strong>, but it was uploaded into the account &quot;{bankAccount?.bankName}&quot;. Entries would go into the wrong bank account.
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              className="h-7 text-xs"
              disabled={movingBank || rows.some((r) => r.reviewStatus === "posted")}
              onClick={async () => {
                setMovingBank(true);
                setError(null);
                try {
                  const res = await fetch(`/api/uploads/${batch.id}/payees`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "moveToBank", newBankName: batch.statementInfo!.detectedBank }) });
                  const data = await res.json();
                  if (!res.ok) setError(data.error ?? "The statement could not be moved.");
                  else {
                    setNotice(`This statement is now in the account "${data.result.bankName}".`);
                    router.refresh();
                    await reloadDetail();
                  }
                } catch {
                  setError("The statement could not be moved. Check that the app is running and try again.");
                } finally {
                  setMovingBank(false);
                }
              }}
            >
              {movingBank ? "Moving…" : `Create an account for ${batch.statementInfo.detectedBank} and move this statement there`}
            </Button>
            <span className="text-[var(--color-muted-foreground)]">If the account name is simply your own name for it, you can leave it as it is.</span>
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
          {error}
        </div>
      )}

      {skippedPostRows.length > 0 && (
        <div className="rounded-[6px] border border-[#fde68a] bg-[var(--color-warning-soft)] px-3 py-2 text-xs text-[var(--color-warning)] space-y-1">
          <div className="font-semibold">
            {skippedPostRows.length} row(s) could not be posted and stayed confirmed for review:
          </div>
          <ul className="list-disc pl-4 space-y-0.5">
            {skippedPostRows.map((s) => (
              <li key={s.rowId}>
                Row {s.rowIndex} ({s.narration}): {s.reason}
              </li>
            ))}
          </ul>
        </div>
      )}

      {unreadableRows.length > 0 && (
        <div className="rounded-[6px] border border-[#fde68a] bg-[var(--color-warning-soft)] p-3 text-xs text-[var(--color-warning)] space-y-2">
          <div className="font-semibold">
            Could not read {unreadableRows.length} row(s) from this statement (kept for review, not skipped silently):
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#fcd34d]/60">
                  <th className="py-1 pr-3 font-medium">Row</th>
                  <th className="py-1 pr-3 font-medium">Reason</th>
                  <th className="py-1 font-medium">Raw text</th>
                </tr>
              </thead>
              <tbody>
                {unreadableRows.map((u, idx) => (
                  <tr key={`${u.rowNumber}-${idx}`} className="border-b border-[#fcd34d]/40 last:border-0">
                    <td className="py-1 pr-3 tabular-nums whitespace-nowrap">{u.rowNumber}</td>
                    <td className="py-1 pr-3 whitespace-nowrap">{u.reason}</td>
                    <td className="py-1 font-mono break-all">{u.rawText}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {notice && (
        <div role="status" className="rounded-[6px] border border-[#bbf7d0] bg-[var(--color-success-soft)] px-3 py-2 text-xs text-[var(--color-success)]">
          {notice}
        </div>
      )}
      {partiesLeft.length > 0 && (
        <div className="rounded-[6px] border border-[var(--color-border)] px-3 py-2 text-xs space-y-1.5">
          <div>
            This statement had added {partiesLeft.length} part{partiesLeft.length === 1 ? "y" : "ies"} to your books: {partiesLeft.map((p) => p.name).join(", ")}. They are kept.
          </div>
          {partiesLeft.some((p) => p.unused) && (
            <div className="flex flex-wrap items-center gap-2">
              <span>
                {partiesLeft.filter((p) => p.unused).length} of them {partiesLeft.filter((p) => p.unused).length === 1 ? "has" : "have"} nothing else in your books ({partiesLeft.filter((p) => p.unused).map((p) => p.name).join(", ")}).
              </span>
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-xs"
                disabled={removingParties}
                onClick={async () => {
                  setRemovingParties(true);
                  try {
                    const res = await fetch(`/api/uploads/${batch.id}/payees`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "removeParties", partyIds: partiesLeft.filter((p) => p.unused).map((p) => p.id) }) });
                    const data = await res.json();
                    if (!res.ok) setError(data.error ?? "The unused parties could not be removed.");
                    else {
                      setNotice(`Removed ${data.result.removed} unused part${data.result.removed === 1 ? "y" : "ies"}.`);
                      setPartiesLeft([]);
                    }
                  } catch {
                    setError("The unused parties could not be removed. Check that the app is running and try again.");
                  } finally {
                    setRemovingParties(false);
                  }
                }}
              >
                {removingParties ? "Removing…" : "Remove the unused ones"}
              </Button>
              <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setPartiesLeft([])}>
                Keep them all
              </Button>
            </div>
          )}
        </div>
      )}

      {/* By payee (the usual way) or line by line (with the accounting details) */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-[6px] border border-[var(--color-border)] p-0.5 text-xs" role="tablist" aria-label="How to review this statement">
          {(
            [
              ["payees", "By payee"],
              ["lines", "Line by line (accounting details)"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={view === key}
              onClick={() => setView(key)}
              className={`rounded-[4px] px-3 py-1 ${view === key ? "bg-[var(--color-primary)] text-white" : "text-[var(--color-muted-foreground)]"}`}
            >
              {label}
            </button>
          ))}
        </div>
        {view === "payees" &&
          (!postNote ? (
            <Button size="sm" onClick={() => void handlePost()} disabled={busy || counts.confirmed === 0 || postBlocked}>
              {busy ? "Posting…" : `Post the answered lines (${counts.confirmed})`}
            </Button>
          ) : (
            <span className="text-xs text-[var(--color-muted-foreground)]">{postNote}</span>
          ))}
      </div>

      {view === "payees" && (
        <PayeeCards batchId={batch.id} canAnswer={batch.status !== "undone"} refreshKey={payeeRefresh} onChanged={() => void reloadRowsOnly()} />
      )}

      {view === "lines" && (
      <>
      {/* Optional Save Rule Prompt */}
      {rulePromptRow && (
        <div className="rounded-[6px] border border-[#bfd9df] bg-[var(--color-primary-soft)] px-3 py-2 flex flex-wrap items-center gap-2 text-xs">
          <span>{en.uploads.review.saveRuleLabel}</span>
          <Input
            className="h-7 w-56 text-xs"
            value={rulePromptRow.pattern}
            onChange={(e) =>
              setRulePromptRow((p) => (p ? { ...p, pattern: e.target.value } : null))
            }
          />
          <Button
            size="sm"
            onClick={async () => {
              await patchRow(rulePromptRow.rowId, {
                saveRulePattern: rulePromptRow.pattern,
              });
              setRulePromptRow(null);
            }}
          >
            {en.uploads.review.saveRuleBtn}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setRulePromptRow(null)}>
            {en.common.close}
          </Button>
        </div>
      )}

      {/* Filter Bar & Batch Actions */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              ["all", en.uploads.review.filterAll, counts.all],
              ["pending", en.uploads.review.filterPending, counts.pending],
              ["matched", en.uploads.review.filterMatched, counts.matched],
              ["duplicates", en.uploads.review.filterDuplicates, counts.duplicates],
              ["suspense", en.uploads.review.filterSuspense, counts.suspense],
            ] as const
          ).map(([id, label, count]) => (
            <Button
              key={id}
              size="sm"
              variant={filter === id ? "default" : "outline"}
              onClick={() => setFilter(id)}
            >
              {label} ({count})
            </Button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {counts.suspense > 0 && (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setError(null);
                try {
                  const res = await fetch(`/api/uploads/${batch.id}/ai-suggest`, {
                    method: "POST",
                  });
                  const d = await res.json();
                  if (!res.ok) {
                    setError(d.error ?? "AI suggestion failed");
                    return;
                  }
                  await reloadDetail();
                } catch {
                  setError("That could not be done. Check that the app is running and try again.");
                } finally {
                  setBusy(false);
                }
              }}
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>AI suggest unmatched ({counts.suspense})</span>
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => void handleApproveHigh()}
            disabled={busy || counts.highPending === 0}
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>
              {en.uploads.review.approveHigh} ({counts.highPending})
            </span>
          </Button>
          {!postNote ? (
            <Button
              size="sm"
              onClick={() => void handlePost()}
              disabled={busy || counts.confirmed === 0 || postBlocked}
            >
              {en.uploads.review.postConfirmed} ({counts.confirmed})
            </Button>
          ) : (
            <span className="text-xs text-[var(--color-muted-foreground)]">{postNote}</span>
          )}
        </div>
      </div>

      {/* Review Grid */}
      <Card className="overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{en.uploads.review.columns.status}</TableHead>
              <TableHead>{en.uploads.review.columns.date}</TableHead>
              <TableHead>{en.uploads.review.columns.narration}</TableHead>
              <TableHead className="text-right">{en.uploads.review.columns.amount}</TableHead>
              <TableHead>{en.uploads.review.columns.type}</TableHead>
              <TableHead>{en.uploads.review.columns.account}</TableHead>
              <TableHead>{en.uploads.review.columns.confidence}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {filtered.map((row) => {
              const isCredit = row.creditPaise > 0;
              const amt = isCredit ? row.creditPaise : row.debitPaise;
              const isPosted = row.reviewStatus === "posted";
              const isLowConf = row.matchSource === "suspense" || row.confidenceBps < 7500;
              return (
                <TableRow
                  key={row.id}
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !isPosted && (e.target as HTMLElement).tagName === "TR") {
                      e.preventDefault();
                      void patchRow(row.id, {
                        reviewStatus: row.reviewStatus === "confirmed" ? "pending" : "confirmed",
                      });
                    }
                  }}
                  className={row.reviewStatus === "skipped" ? "opacity-50" : undefined}
                >
                  <TableCell>
                    {isPosted ? (
                      <Badge variant="success">Posted</Badge>
                    ) : (
                      <div className="flex items-center gap-1">
                        <Button
                          size="sm"
                          variant={row.reviewStatus === "confirmed" ? "default" : "outline"}
                          className="h-7 px-2 text-xs"
                          onClick={() =>
                            void patchRow(row.id, {
                              reviewStatus:
                                row.reviewStatus === "confirmed" ? "pending" : "confirmed",
                            })
                          }
                        >
                          <Check className="h-3 w-3" />
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 text-[11px]"
                          onClick={() =>
                            void patchRow(row.id, {
                              reviewStatus: row.reviewStatus === "skipped" ? "pending" : "skipped",
                            })
                          }
                        >
                          {en.uploads.review.skipBtn}
                        </Button>
                        <Button
                          size="sm"
                          variant={splitCount(row) > 0 ? "default" : "ghost"}
                          className="h-7 px-2 text-[11px]"
                          title="Share this line between several bills or ledgers"
                          onClick={() => setSplitRow(row)}
                        >
                          <Split className="h-3 w-3" />
                          <span>{splitCount(row) > 0 ? `Split in ${splitCount(row)}` : "Split"}</span>
                        </Button>
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="text-xs">{formatDateDDMMYYYY(row.txnDate)}</TableCell>
                  <TableCell className="max-w-xs">
                    <div className="text-xs font-medium truncate" title={row.narration}>
                      {row.narration}
                    </div>
                    <div className="text-[11px] font-mono text-[var(--color-subtle-foreground)]">
                      {row.referenceNo ?? "—"}
                      {row.isDuplicate && (
                        <Badge variant="danger" className="ml-2">
                          {en.uploads.review.duplicateBadge}
                        </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell
                    className={`tabular-nums-money font-medium text-xs ${
                      isCredit ? "text-[var(--color-success)]" : "text-[var(--color-danger)]"
                    }`}
                  >
                    {isCredit ? "+" : "-"}
                    {formatINR(amt)}
                  </TableCell>
                  <TableCell>
                    <Select
                      className="h-7 text-xs w-28"
                      disabled={isPosted || splitCount(row) > 0}
                      value={row.suggestedVoucherType ?? (isCredit ? "receipt" : "payment")}
                      onChange={(e) =>
                        void patchRow(row.id, { suggestedVoucherType: e.target.value })
                      }
                    >
                      <option value="receipt">Receipt</option>
                      <option value="payment">Payment</option>
                      <option value="contra">Contra</option>
                      <option value="journal">Journal</option>
                    </Select>
                  </TableCell>
                  <TableCell>
                    <div className="space-y-1 w-56">
                      <div className={isLowConf && !isPosted ? "rounded-[6px] ring-1 ring-[#f59e0b]" : undefined}>
                        <SearchCombobox
                          value={row.suggestedAccountId ?? ""}
                          selectedLabel={
                            accounts.find((a) => a.id === row.suggestedAccountId)?.name ?? undefined
                          }
                          placeholder="Search ledger..."
                          initialOptions={accountOptions.slice(0, 25)}
                          onSearch={searchAccounts}
                          disabled={isPosted || splitCount(row) > 0}
                          onSelect={(val) => {
                            if (!val) return;
                            void patchRow(row.id, { suggestedAccountId: val }, row.narration);
                          }}
                        />
                      </div>
                      {splitCount(row) > 0 && (
                        <div className="text-[10px] text-[var(--color-muted-foreground)] px-1">
                          Shared between {splitCount(row)} parts. Open Split to change.
                        </div>
                      )}
                      {!isPosted && splitCount(row) === 0 && row.suggestedPartyId && (() => {
                        const rowVType = row.suggestedVoucherType ?? (isCredit ? "receipt" : "payment");
                        const targetDir = rowVType === "receipt" ? "receivable" : rowVType === "payment" ? "payable" : null;
                        const matchingBills = (openBillsByParty[row.suggestedPartyId] ?? []).filter(
                          (b) => b.pendingAmountPaise > 0 && (!targetDir || !b.direction || b.direction === targetDir)
                        );
                        const availCredits = creditsByParty[row.suggestedPartyId] ?? [];
                        return (
                          <div className="space-y-1">
                            {matchingBills.length > 0 && (
                              <Select
                                className="h-6 text-[11px] w-full"
                                defaultValue=""
                                onChange={(e) =>
                                  void patchRow(row.id, { reconcileBillId: e.target.value || null })
                                }
                              >
                                <option value="">On account (no bill link)</option>
                                {matchingBills.map((b) => (
                                  <option key={b.id} value={b.id}>
                                    Settle {b.refNumber} ({formatINR(b.pendingAmountPaise)})
                                  </option>
                                ))}
                              </Select>
                            )}
                            {availCredits.length > 0 && (
                              <div className="text-[10px] text-[var(--color-muted-foreground)] px-1">
                                Available credit:{" "}
                                {availCredits
                                  .map((c) => `${c.refNumber.replace(/\s*\((On Account|Advance)\)/i, "")} ${formatINR(c.pendingAmountPaise)}`)
                                  .join(", ")}
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  </TableCell>
                  <TableCell>
                    <Badge variant={isLowConf ? "warning" : "success"}>
                      {en.uploads.review.sources[row.matchSource as keyof typeof en.uploads.review.sources] ??
                        row.matchSource}{" "}
                      {Math.round(row.confidenceBps / 100)}%
                    </Badge>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </Card>
      </>
      )}

      {splitRow && (
        <SplitDialog
          row={splitRow}
          asOfDate={(() => {
            // Bills raised after the bank date can be settled too, as on the row itself.
            const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
            return today > splitRow.txnDate ? today : splitRow.txnDate;
          })()}
          onClose={() => setSplitRow(null)}
          onSave={async (parts) => {
            await patchRow(splitRow.id, { splits: parts });
            setSplitRow(null);
          }}
        />
      )}

      <ConfirmDialog
        open={confirmUndoOpen}
        title="Undo import"
        description={en.uploads.confirmUndo}
        confirmLabel="Undo import"
        variant="danger"
        busy={busy}
        onConfirm={() => void executeUndo()}
        onCancel={() => setConfirmUndoOpen(false)}
      />
    </div>
  );
}

interface SplitPartDraft {
  key: string;
  kind: "party" | "ledger";
  partyId: string;
  partyName: string;
  billId: string;
  accountId: string;
  accountName: string;
  amount: string;
}

interface SplitPartSaved {
  partyId?: string | null;
  billReferenceId?: string | null;
  accountId?: string | null;
  amountPaise: number;
}

function savedSplits(row: BankRowItem): SplitPartSaved[] {
  if (!row.rawJson) return [];
  try {
    const meta = JSON.parse(row.rawJson) as { splits?: SplitPartSaved[] };
    return Array.isArray(meta?.splits) ? meta.splits : [];
  } catch {
    return [];
  }
}

function splitCount(row: BankRowItem): number {
  return savedSplits(row).length;
}

const partKey = () => Math.random().toString(36).slice(2, 10);

/** Shares one bank line between several bills of one or more parties, or several ledgers. */
function SplitDialog({
  row,
  asOfDate,
  onClose,
  onSave,
}: {
  row: BankRowItem;
  asOfDate: string;
  onClose: () => void;
  onSave: (parts: SplitPartSaved[] | null) => Promise<void>;
}) {
  const isInflow = row.creditPaise > 0;
  const total = isInflow ? row.creditPaise : row.debitPaise;
  const existing = React.useMemo(() => savedSplits(row), [row]);
  const [parts, setParts] = React.useState<SplitPartDraft[]>(() =>
    existing.length > 0
      ? existing.map((p) => ({
          key: partKey(),
          kind: p.partyId ? "party" : "ledger",
          partyId: p.partyId ?? "",
          partyName: p.partyId ? "Chosen party" : "",
          billId: p.billReferenceId ?? "",
          accountId: p.accountId ?? "",
          accountName: p.accountId ? "Chosen ledger" : "",
          amount: String(p.amountPaise / 100),
        }))
      : [
          { key: partKey(), kind: "party", partyId: "", partyName: "", billId: "", accountId: "", accountName: "", amount: "" },
          { key: partKey(), kind: "ledger", partyId: "", partyName: "", billId: "", accountId: "", accountName: "", amount: "" },
        ]
  );
  const [billsByParty, setBillsByParty] = React.useState<
    Record<string, Array<{ id: string; refNumber: string; pendingAmountPaise: number }>>
  >({});
  const [saving, setSaving] = React.useState(false);
  const [localError, setLocalError] = React.useState<string | null>(null);

  const patchPart = (key: string, patch: Partial<SplitPartDraft>) =>
    setParts((p) => p.map((x) => (x.key === key ? { ...x, ...patch } : x)));

  const loadBills = React.useCallback(
    async (partyId: string) => {
      if (!partyId || billsByParty[partyId]) return;
      const qs = new URLSearchParams({
        asOfDate,
        direction: isInflow ? "receivable" : "payable",
        excludeCredits: "true",
      });
      const res = await fetch(`/api/parties/${partyId}/open-bills?${qs.toString()}`);
      const data = res.ok ? await res.json() : { bills: [] };
      setBillsByParty((prev) => ({ ...prev, [partyId]: data.bills ?? [] }));
    },
    [asOfDate, isInflow, billsByParty]
  );

  React.useEffect(() => {
    for (const p of existing) if (p.partyId) void loadBills(p.partyId);
    // Bills for parts saved earlier are loaded once when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const searchParties = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/parties?limit=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { parties: Array<{ id: string; name: string; type: string }> };
    return data.parties.map((p) => ({ value: p.id, label: p.name, sublabel: p.type }));
  }, []);
  const searchLedgers = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/accounts?onlyNonParty=true&limit=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { accounts: Array<{ id: string; name: string; groupName: string }> };
    return data.accounts.map((a) => ({ value: a.id, label: a.name, sublabel: a.groupName }));
  }, []);

  const paiseOf = (text: string): number => {
    try {
      return text.trim() ? parseRupeesToPaise(text) : 0;
    } catch {
      return 0;
    }
  };
  const allocated = parts.reduce((s, p) => s + paiseOf(p.amount), 0);
  const remaining = total - allocated;

  const save = async () => {
    setLocalError(null);
    const out: SplitPartSaved[] = [];
    for (const [i, p] of parts.entries()) {
      const amountPaise = paiseOf(p.amount);
      if (amountPaise <= 0) return setLocalError(`Part ${i + 1}: enter an amount greater than zero.`);
      if (p.kind === "party") {
        if (!p.partyId) return setLocalError(`Part ${i + 1}: choose a party.`);
        out.push({ partyId: p.partyId, billReferenceId: p.billId || null, amountPaise });
      } else {
        if (!p.accountId) return setLocalError(`Part ${i + 1}: choose a ledger.`);
        out.push({ accountId: p.accountId, amountPaise });
      }
    }
    if (out.length < 2) return setLocalError("A split needs at least two parts.");
    if (remaining !== 0) return setLocalError("The parts must add up to the bank amount.");
    setSaving(true);
    try {
      await onSave(out);
    } catch {
      setLocalError("That could not be done. Check that the app is running and try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label="Split bank line">
      <div className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] p-5 space-y-4">
        <div>
          <h2 className="text-base font-semibold">Split this bank line</h2>
          <p className="text-xs text-[var(--color-muted-foreground)]">
            {formatDateDDMMYYYY(row.txnDate)} · {row.narration} · {isInflow ? "Money in" : "Money out"}{" "}
            <span className="font-medium text-[var(--color-foreground)]">{formatINR(total)}</span>
          </p>
        </div>

        <div className="space-y-2">
          {parts.map((p, i) => (
            <div key={p.key} className="grid grid-cols-1 sm:grid-cols-[110px_minmax(0,1fr)_minmax(0,1fr)_110px_32px] gap-2 items-center">
              <Select
                className="h-8 text-xs"
                aria-label={`Part ${i + 1} goes to`}
                value={p.kind}
                onChange={(e) => patchPart(p.key, { kind: e.target.value as SplitPartDraft["kind"], partyId: "", partyName: "", billId: "", accountId: "", accountName: "" })}
              >
                <option value="party">Party</option>
                <option value="ledger">Ledger</option>
              </Select>
              {p.kind === "party" ? (
                <>
                  <SearchCombobox
                    value={p.partyId}
                    selectedLabel={p.partyName}
                    placeholder="Search party..."
                    inputClassName="h-8 text-xs"
                    onSearch={searchParties}
                    onSelect={(val, opt) => {
                      patchPart(p.key, { partyId: val, partyName: opt?.label ?? "", billId: "" });
                      void loadBills(val);
                    }}
                  />
                  <Select
                    className="h-8 text-xs"
                    aria-label={`Part ${i + 1} bill`}
                    value={p.billId}
                    disabled={!p.partyId}
                    onChange={(e) => {
                      const bill = (billsByParty[p.partyId] ?? []).find((b) => b.id === e.target.value);
                      patchPart(p.key, {
                        billId: e.target.value,
                        ...(bill && !p.amount.trim() ? { amount: String(Math.min(bill.pendingAmountPaise, Math.max(0, remaining)) / 100) } : {}),
                      });
                    }}
                  >
                    <option value="">On account (no bill)</option>
                    {(billsByParty[p.partyId] ?? []).map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.refNumber} ({formatINR(b.pendingAmountPaise)})
                      </option>
                    ))}
                  </Select>
                </>
              ) : (
                <div className="sm:col-span-2">
                  <SearchCombobox
                    value={p.accountId}
                    selectedLabel={p.accountName}
                    placeholder="Search ledger..."
                    inputClassName="h-8 text-xs"
                    onSearch={searchLedgers}
                    onSelect={(val, opt) => patchPart(p.key, { accountId: val, accountName: opt?.label ?? "" })}
                  />
                </div>
              )}
              <Input
                className="h-8 text-xs tabular-nums-money"
                aria-label={`Part ${i + 1} amount in rupees`}
                inputMode="decimal"
                placeholder="0.00"
                value={p.amount}
                onChange={(e) => patchPart(p.key, { amount: e.target.value })}
              />
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                aria-label={`Remove part ${i + 1}`}
                disabled={parts.length <= 2}
                onClick={() => setParts((prev) => prev.filter((x) => x.key !== p.key))}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          ))}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              setParts((prev) => [
                ...prev,
                { key: partKey(), kind: "party", partyId: "", partyName: "", billId: "", accountId: "", accountName: "", amount: remaining > 0 ? String(remaining / 100) : "" },
              ])
            }
          >
            Add part
          </Button>
          <span className={remaining === 0 ? "text-[var(--color-success)]" : "text-[var(--color-danger)]"}>
            {remaining === 0
              ? "The parts add up to the bank amount."
              : remaining > 0
                ? `${formatINR(remaining)} still to share out.`
                : `${formatINR(-remaining)} more than the bank amount.`}
          </span>
        </div>

        {localError && (
          <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
            {localError}
          </div>
        )}

        <div className="flex flex-wrap justify-end gap-2 pt-2 border-t border-[var(--color-border)]">
          {existing.length > 0 && (
            <Button
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={async () => {
                setSaving(true);
                try {
                  await onSave(null);
                } catch {
                  setLocalError("That could not be done. Check that the app is running and try again.");
                } finally {
                  setSaving(false);
                }
              }}
            >
              Remove the split
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={saving || remaining !== 0} onClick={() => void save()}>
            {saving ? "Saving..." : "Save split"}
          </Button>
        </div>
      </div>
    </div>
  );
}
