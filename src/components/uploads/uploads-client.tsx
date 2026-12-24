"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Camera, FileSpreadsheet, ReceiptText, Settings2, Sparkles, UploadCloud } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PaginationBar } from "@/components/ui/pagination-bar";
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
import { formatDateDDMMYYYY } from "@/lib/accounting/money";

interface BankOption {
  id: string;
  bankName: string;
  accountNumberMasked: string | null;
}

interface BatchRow {
  id: string;
  fileName: string;
  confirmedType: string;
  bankName: string | null;
  status: string;
  totalRows: number;
  postedRows: number;
  balanceCheckPassed: number | null;
  createdAt: string;
}

interface AiUsageInfo {
  dailyLimit: number;
  docsUsedToday: number;
  remainingToday: number;
  estimatedCostMicroUsdToday: number;
  configured: boolean;
  model: string;
}

interface UploadsClientProps {
  /** False until the owner has answered "About my business"; a short invitation is shown then. */
  aboutAnswered?: boolean;
  initialBanks: BankOption[];
  initialBatches: BatchRow[];
  initialAiUsage: AiUsageInfo;
  billQueue?: {
    states: Record<string, "ready" | "attention" | "failed" | "reading" | "done">;
    counts: { ready: number; attention: number; failed: number; reading: number };
  };
  /** Which "bills to review" filter the list was loaded with. */
  queueFilter?: "all" | "ready" | "attention" | "failed";
  /** The next bill to review, wherever it is in the list. */
  nextToReviewId?: string | null;
  /** The list is loaded one page at a time. */
  paging?: { page: number; pageSize: number; totalCount: number; totalPages: number };
}

export function UploadsClient({
  aboutAnswered = true,
  initialBanks,
  initialBatches,
  initialAiUsage,
  billQueue,
  queueFilter = "all",
  nextToReviewId = null,
  paging,
}: UploadsClientProps) {
  const router = useRouter();

  // D3: while bills are still being read, keep the reader going and the counts fresh, so a bill
  // never sits unread just because nobody opened it.
  const readingId = billQueue ? Object.entries(billQueue.states).find(([, st]) => st === "reading")?.[0] : undefined;
  React.useEffect(() => {
    if (!readingId) return;
    const timer = setInterval(async () => {
      try {
        await fetch(`/api/uploads/bills/${readingId}`, { cache: "no-store" });
      } catch {
        // tried again on the next tick
      }
      router.refresh();
    }, 5000);
    return () => clearInterval(timer);
  }, [readingId, router]);
  // The filter and the page are chosen on the server, so the list never holds more than one page.
  const setQueueFilter = (next: "all" | "ready" | "attention" | "failed") => router.push(next === "all" ? "/uploads" : `/uploads?queue=${next}`);
  const shownBatches = initialBatches;
  const nextToReview = nextToReviewId ? { id: nextToReviewId } : null;
  const [uploadKind, setUploadKind] = React.useState<"bank_statement" | "bill">("bank_statement");
  const [banks, setBanks] = React.useState(initialBanks);
  const [bankAccountId, setBankAccountId] = React.useState(initialBanks[0]?.id ?? "");
  const [selectedFiles, setSelectedFiles] = React.useState<File[]>([]);
  const [pdfPassword, setPdfPassword] = React.useState("");
  const [dragOver, setDragOver] = React.useState(false);
  const [uploading, setUploading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const [aiUsage, setAiUsage] = React.useState(initialAiUsage);
  const [limitInput, setLimitInput] = React.useState(String(initialAiUsage.dailyLimit));

  const [showAddBank, setShowAddBank] = React.useState(false);
  const [newBankName, setNewBankName] = React.useState("");
  const [newBankAcctNo, setNewBankAcctNo] = React.useState("");
  const [newBankIfsc, setNewBankIfsc] = React.useState("");

  const handleFilesPicked = (list: FileList | null) => {
    if (!list || list.length === 0) return;
    const arr = Array.from(list);
    setSelectedFiles(arr);
    // Auto-detect type from extension (user can still override with one click)
    const first = arr[0]!;
    const lower = first.name.toLowerCase();
    if (lower.endsWith(".jpg") || lower.endsWith(".jpeg") || lower.endsWith(".png") || lower.endsWith(".webp")) {
      setUploadKind("bill");
    } else if (lower.endsWith(".csv") || lower.endsWith(".xlsx") || lower.endsWith(".xls")) {
      setUploadKind("bank_statement");
    }
  };

  const [addingBank, setAddingBank] = React.useState(false);
  const handleQuickAddBank = async (e: React.FormEvent) => {
    e.preventDefault();
    if (addingBank) return;
    setError(null);
    setAddingBank(true);
    try {
      await quickAddBank();
    } catch {
      setError("The bank account could not be added. Check that the app is running and try again.");
    } finally {
      setAddingBank(false);
    }
  };
  const quickAddBank = async () => {
    const res = await fetch("/api/bank-accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        bankName: newBankName,
        accountNumber: newBankAcctNo || null,
        ifsc: newBankIfsc || null,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      setError(data.error ?? "Failed to create bank account");
      return;
    }
    const created = data.bankAccount as BankOption;
    setBanks((prev) => [...prev, created]);
    setBankAccountId(created.id);
    setNewBankName("");
    setNewBankAcctNo("");
    setNewBankIfsc("");
    setShowAddBank(false);
  };

  const handleUpload = async () => {
    if (selectedFiles.length === 0) {
      setError("Choose at least one file.");
      return;
    }
    setUploading(true);
    setError(null);
    try {
      if (uploadKind === "bill") {
        const fd = new FormData();
        for (const f of selectedFiles) fd.append("files", f);
        const res = await fetch("/api/uploads/bills", { method: "POST", body: fd });
        const data = await res.json();
        if (!res.ok) {
          setError(data.error ?? "Bill upload failed");
          return;
        }
        const firstBatch = data.batches?.[0]?.batchId;
        if (firstBatch) {
          router.push(`/uploads/bills/${firstBatch}`);
        }
        router.refresh();
        return;
      }

      // Bank statement (CSV / Excel / PDF)
      const file = selectedFiles[0]!;
      if (!bankAccountId) {
        setError("Add and select a bank account first.");
        return;
      }
      const fd = new FormData();
      fd.append("file", file);
      fd.append("bankAccountId", bankAccountId);

      const isPdf = file.name.toLowerCase().endsWith(".pdf");
      if (isPdf && pdfPassword) {
        fd.append("password", pdfPassword);
      }
      const res = await fetch(isPdf ? "/api/uploads/bank-pdf" : "/api/uploads", {
        method: "POST",
        body: fd,
      });
      const data = await res.json();
      setPdfPassword(""); // Clear from memory immediately
      if (!res.ok) {
        setError(data.error ?? "Statement upload failed");
        return;
      }
      router.push(`/uploads/${data.batch?.id ?? data.batchId}`);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setUploading(false);
    }
  };

  const [savingLimit, setSavingLimit] = React.useState(false);
  const saveAiLimit = async () => {
    const val = Number.parseInt(limitInput, 10);
    if (!Number.isFinite(val) || val < 0) {
      setError("Enter the daily limit as a whole number of 0 or more.");
      return;
    }
    setSavingLimit(true);
    setError(null);
    try {
      const res = await fetch("/api/ai/usage", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dailyLimit: val }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(d.error ?? "The daily limit could not be saved.");
        return;
      }
      setAiUsage((prev) => ({ ...prev, ...d }));
    } catch {
      setError("The daily limit could not be saved. Check that the app is running and try again.");
    } finally {
      setSavingLimit(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{en.uploads.title}</h1>
          <p className="text-sm text-[var(--color-muted-foreground)] max-w-2xl">
            Upload bank statements (CSV, Excel, PDF) or bill photos (JPG, PNG, PDF). Review before posting.
          </p>
        </div>
        <Link href="/uploads/rules">
          <Button variant="outline" size="sm">
            <Settings2 className="h-3.5 w-3.5" />
            <span>{en.uploads.manageRules}</span>
          </Button>
        </Link>
      </div>

      {!aboutAnswered && (
        <Card className="p-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span>
              <strong>Before your first upload:</strong> answer a few plain questions about your business (what you sell, who the owners and staff are). Your statements and bills are then
              understood with far fewer questions.
            </span>
            <Link href="/settings/about-business?from=uploads">
              <Button size="sm">Tell us about your business</Button>
            </Link>
          </div>
        </Card>
      )}

      {/* AI Cost Guard Strip */}
      <Card className="p-3">
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <Sparkles className="h-3.5 w-3.5 text-[var(--color-primary)]" />
              <span>AI bill and statement reading</span>
            </span>
            <Badge variant={aiUsage.configured ? "success" : "warning"}>
              {aiUsage.configured ? "Switched on" : "Not set up (add a key in Settings)"}
            </Badge>
            <span>
              Today: <strong className="tabular-nums">{aiUsage.docsUsedToday}</strong> /{" "}
              <strong className="tabular-nums">{aiUsage.dailyLimit}</strong> docs
            </span>

          </div>
          <div className="flex items-center gap-2">
            <Label htmlFor="ai-limit" className="text-xs">Daily limit</Label>
            <Input
              id="ai-limit"
              type="number"
              min={0}
              value={limitInput}
              onChange={(e) => setLimitInput(e.target.value)}
              className="h-7 w-20 text-xs tabular-nums"
            />
            <Button size="sm" variant="outline" className="h-7 text-xs" disabled={savingLimit} onClick={() => void saveAiLimit()}>
              {savingLimit ? en.common.saving : en.common.save}
            </Button>
          </div>
        </div>
      </Card>

      {error && (
        <div className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
          {error}
        </div>
      )}

      {/* Drag & Drop Area */}
      <Card>
        <CardContent className="p-5 space-y-4">
          {/* One-click type toggle */}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant={uploadKind === "bank_statement" ? "default" : "outline"}
              onClick={() => setUploadKind("bank_statement")}
            >
              <FileSpreadsheet className="h-3.5 w-3.5" />
              <span>Bank Statement (CSV / Excel / PDF)</span>
            </Button>
            <Button
              size="sm"
              variant={uploadKind === "bill" ? "default" : "outline"}
              onClick={() => setUploadKind("bill")}
            >
              <ReceiptText className="h-3.5 w-3.5" />
              <span>Bill Photo / PDF (AI)</span>
            </Button>
          </div>

          {uploadKind === "bank_statement" && (
            <div className="flex flex-col sm:flex-row sm:items-end gap-3">
              <div className="space-y-1 flex-1 max-w-sm">
                <Label htmlFor="bank-select">{en.uploads.bankAccount}</Label>
                <Select
                  id="bank-select"
                  value={bankAccountId}
                  onChange={(e) => setBankAccountId(e.target.value)}
                >
                  <option value="">Select bank...</option>
                  {banks.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.bankName} {b.accountNumberMasked ? `(${b.accountNumberMasked})` : ""}
                    </option>
                  ))}
                </Select>
              </div>
              <Button variant="outline" size="sm" onClick={() => setShowAddBank((v) => !v)}>
                {en.uploads.addBankQuick}
              </Button>
              {selectedFiles[0]?.name.toLowerCase().endsWith(".pdf") && (
                <div className="space-y-1 w-48">
                  <Label htmlFor="pdf-pwd">PDF password (never stored)</Label>
                  <Input
                    id="pdf-pwd"
                    type="password"
                    autoComplete="off"
                    value={pdfPassword}
                    onChange={(e) => setPdfPassword(e.target.value)}
                    placeholder="If protected"
                  />
                </div>
              )}
            </div>
          )}

          {showAddBank && (
            <form
              onSubmit={handleQuickAddBank}
              className="grid grid-cols-1 sm:grid-cols-4 gap-3 rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface-muted)]/40 p-3"
            >
              <Input required placeholder={en.uploads.rules.bankName} value={newBankName} onChange={(e) => setNewBankName(e.target.value)} />
              <Input placeholder={en.uploads.rules.accountNo} value={newBankAcctNo} onChange={(e) => setNewBankAcctNo(e.target.value)} />
              <Input placeholder={en.uploads.rules.ifsc} value={newBankIfsc} onChange={(e) => setNewBankIfsc(e.target.value.toUpperCase())} />
              <Button type="submit" size="sm" disabled={addingBank}>{addingBank ? en.common.saving : en.common.save}</Button>
            </form>
          )}

          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              handleFilesPicked(e.dataTransfer.files);
            }}
            className={`rounded-[8px] border-2 border-dashed p-8 text-center transition-colors ${
              dragOver
                ? "border-[var(--color-primary)] bg-[var(--color-primary-soft)]"
                : "border-[var(--color-border-strong)] bg-[var(--color-background)]"
            }`}
          >
            <UploadCloud className="h-8 w-8 mx-auto text-[var(--color-primary)] mb-2" />
            <div className="text-sm font-medium">
              {uploadKind === "bill"
                ? "Drag & drop bill photos (JPG/PNG) or PDFs"
                : en.uploads.dropTitle}
            </div>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
              <label className="cursor-pointer">
                <input
                  type="file"
                  multiple={uploadKind === "bill"}
                  accept={uploadKind === "bill" ? "image/*,.pdf" : ".csv,.xlsx,.xls,.pdf"}
                  className="sr-only"
                  onChange={(e) => handleFilesPicked(e.target.files)}
                />
                <span className="inline-flex h-9 items-center rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-4 text-sm font-medium hover:bg-[var(--color-surface-muted)]">
                  {en.uploads.selectFile}
                </span>
              </label>

              {uploadKind === "bill" && (
                <label className="cursor-pointer sm:hidden">
                  <input
                    type="file"
                    accept="image/*"
                    capture="environment"
                    className="sr-only"
                    onChange={(e) => handleFilesPicked(e.target.files)}
                  />
                  <span className="inline-flex h-9 items-center gap-1.5 rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-4 text-sm font-medium">
                    <Camera className="h-4 w-4" />
                    <span>Camera</span>
                  </span>
                </label>
              )}

              {selectedFiles.length > 0 && (
                <span className="text-xs font-medium text-[var(--color-foreground)]">
                  {selectedFiles.length === 1
                    ? selectedFiles[0]!.name
                    : `${selectedFiles.length} files selected`}
                </span>
              )}
              <Button onClick={() => void handleUpload()} disabled={uploading || selectedFiles.length === 0}>
                {uploading ? en.uploads.uploading : en.uploads.uploadButton}
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Bills waiting for review */}
      {billQueue && billQueue.counts.ready + billQueue.counts.attention + billQueue.counts.failed + billQueue.counts.reading > 0 && (
        <Card>
          <CardContent className="p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-semibold text-sm text-[var(--color-foreground)]">Bills to review</span>
              {(
                [
                  ["ready", "Ready", billQueue.counts.ready],
                  ["attention", "Needs attention", billQueue.counts.attention],
                  ["failed", "Failed", billQueue.counts.failed],
                ] as const
              ).map(([key, label, count]) => (
                <Button
                  key={key}
                  size="sm"
                  variant={queueFilter === key ? "default" : "outline"}
                  aria-pressed={queueFilter === key}
                  onClick={() => setQueueFilter(queueFilter === key ? "all" : key)}
                >
                  {label}: {count}
                </Button>
              ))}
              {billQueue.counts.reading > 0 && (
                <span className="text-[var(--color-muted-foreground)]">{billQueue.counts.reading} still being read</span>
              )}
            </div>
            {nextToReview && (
              <Link href={`/uploads/bills/${nextToReview.id}`}>
                <Button size="sm">Review next bill</Button>
              </Link>
            )}
          </CardContent>
        </Card>
      )}

      {/* Recent Import Batches */}
      <Card className="overflow-hidden">
        <CardHeader>
          <CardTitle className="text-[var(--color-foreground)] font-semibold">
            {en.uploads.recentBatches}
          </CardTitle>
        </CardHeader>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{en.common.date}</TableHead>
              <TableHead>File</TableHead>
              <TableHead>Type</TableHead>
              <TableHead className="text-right">Rows</TableHead>
              <TableHead className="text-right">Posted</TableHead>
              <TableHead>{en.common.status}</TableHead>
              <TableHead className="text-right">{en.common.actions}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shownBatches.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="text-center py-8 text-[var(--color-muted-foreground)]">
                  {en.uploads.noBatches}
                </TableCell>
              </TableRow>
            ) : (
              shownBatches.map((b) => {
                const href = b.confirmedType === "bill" ? `/uploads/bills/${b.id}` : `/uploads/${b.id}`;
                return (
                  <TableRow key={b.id}>
                    <TableCell>{formatDateDDMMYYYY(b.createdAt.slice(0, 10))}</TableCell>
                    <TableCell className="font-medium max-w-[220px] truncate">{b.fileName}</TableCell>
                    <TableCell className="text-xs capitalize">{b.confirmedType.replace("_", " ")}</TableCell>
                    <TableCell className="tabular-nums-money">{b.totalRows}</TableCell>
                    <TableCell className="tabular-nums-money">{b.postedRows}</TableCell>
                    <TableCell>
                      <Badge
                        variant={
                          b.status === "posted"
                            ? "success"
                            : b.status === "failed_retry"
                              ? "danger"
                              : b.status === "undone"
                                ? "neutral"
                                : "warning"
                        }
                      >
                        {en.uploads.statuses[b.status as keyof typeof en.uploads.statuses] ?? b.status}
                      </Badge>
                      {billQueue?.states[b.id] === "ready" && (
                        <Badge variant="success" className="ml-1">Ready</Badge>
                      )}
                      {billQueue?.states[b.id] === "attention" && b.status === "ready_to_review" && (
                        <Badge variant="warning" className="ml-1">Needs attention</Badge>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      <Link href={href}>
                        <Button variant="outline" size="sm">
                          {en.uploads.openReview}
                        </Button>
                      </Link>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
        {paging && paging.totalCount > paging.pageSize && (
          <PaginationBar
            page={paging.page}
            pageSize={paging.pageSize}
            totalCount={paging.totalCount}
            totalPages={paging.totalPages}
            basePath="/uploads"
            query={queueFilter === "all" ? {} : { queue: queueFilter }}
          />
        )}
      </Card>
    </div>
  );
}
