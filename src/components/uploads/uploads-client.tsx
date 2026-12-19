"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { FileSpreadsheet, Settings2, UploadCloud } from "lucide-react";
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
import { formatDateDDMMYYYY } from "@/lib/accounting/money";

interface BankOption {
  id: string;
  bankName: string;
  accountNumberMasked: string | null;
}

interface BatchRow {
  id: string;
  fileName: string;
  bankName: string | null;
  accountNumberMasked: string | null;
  status: string;
  totalRows: number;
  matchedRows: number;
  postedRows: number;
  balanceCheckPassed: number | null;
  createdAt: string;
}

interface UploadsClientProps {
  initialBanks: BankOption[];
  initialBatches: BatchRow[];
}

export function UploadsClient({ initialBanks, initialBatches }: UploadsClientProps) {
  const router = useRouter();
  const [banks, setBanks] = React.useState(initialBanks);
  const [bankAccountId, setBankAccountId] = React.useState(initialBanks[0]?.id ?? "");
  const [selectedFile, setSelectedFile] = React.useState<File | null>(null);
  const [dragOver, setDragOver] = React.useState(false);
  const [uploading, setUploading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // Quick add bank account
  const [showAddBank, setShowAddBank] = React.useState(initialBanks.length === 0);
  const [newBankName, setNewBankName] = React.useState("");
  const [newBankAcctNo, setNewBankAcctNo] = React.useState("");
  const [newBankIfsc, setNewBankIfsc] = React.useState("");

  const handleQuickAddBank = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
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
    if (!selectedFile) {
      setError("Choose a CSV or Excel statement first.");
      return;
    }
    if (!bankAccountId) {
      setError("Add and select a bank account first.");
      return;
    }
    setUploading(true);
    setError(null);
    try {
      const fd = new FormData();
      fd.append("file", selectedFile);
      fd.append("bankAccountId", bankAccountId);
      const res = await fetch("/api/uploads", { method: "POST", body: fd });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Upload failed");
        return;
      }
      router.push(`/uploads/${data.batch.id}`);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{en.uploads.title}</h1>
          <p className="text-sm text-[var(--color-muted-foreground)] max-w-2xl">
            {en.uploads.subtitle}
          </p>
        </div>
        <Link href="/uploads/rules">
          <Button variant="outline" size="sm">
            <Settings2 className="h-3.5 w-3.5" />
            <span>{en.uploads.manageRules}</span>
          </Button>
        </Link>
      </div>

      {error && (
        <div className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
          {error}
        </div>
      )}

      {/* Drag & Drop Upload Card */}
      <Card>
        <CardContent className="p-5 space-y-4">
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
          </div>

          {showAddBank && (
            <form
              onSubmit={handleQuickAddBank}
              className="grid grid-cols-1 sm:grid-cols-4 gap-3 rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface-muted)]/40 p-3"
            >
              <Input
                required
                placeholder={en.uploads.rules.bankName}
                value={newBankName}
                onChange={(e) => setNewBankName(e.target.value)}
              />
              <Input
                placeholder={en.uploads.rules.accountNo}
                value={newBankAcctNo}
                onChange={(e) => setNewBankAcctNo(e.target.value)}
              />
              <Input
                placeholder={en.uploads.rules.ifsc}
                value={newBankIfsc}
                onChange={(e) => setNewBankIfsc(e.target.value.toUpperCase())}
              />
              <Button type="submit" size="sm">
                {en.common.save}
              </Button>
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
              const f = e.dataTransfer.files?.[0];
              if (f) setSelectedFile(f);
            }}
            className={`rounded-[8px] border-2 border-dashed p-8 text-center transition-colors ${
              dragOver
                ? "border-[var(--color-primary)] bg-[var(--color-primary-soft)]"
                : "border-[var(--color-border-strong)] bg-[var(--color-background)]"
            }`}
          >
            <UploadCloud className="h-8 w-8 mx-auto text-[var(--color-primary)] mb-2" />
            <div className="text-sm font-medium">{en.uploads.dropTitle}</div>
            <p className="text-xs text-[var(--color-subtle-foreground)] mt-1">
              {en.uploads.dropHint}
            </p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
              <label className="cursor-pointer">
                <input
                  type="file"
                  accept=".csv,.xlsx,.xls"
                  className="sr-only"
                  onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
                />
                <span className="inline-flex h-9 items-center rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-4 text-sm font-medium hover:bg-[var(--color-surface-muted)]">
                  {en.uploads.selectFile}
                </span>
              </label>
              {selectedFile && (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--color-foreground)]">
                  <FileSpreadsheet className="h-4 w-4 text-[var(--color-success)]" />
                  <span>{selectedFile.name}</span>
                </span>
              )}
              <Button onClick={() => void handleUpload()} disabled={uploading || !selectedFile}>
                {uploading ? en.uploads.uploading : en.uploads.uploadButton}
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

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
              <TableHead>{en.uploads.bankAccount}</TableHead>
              <TableHead className="text-right">Rows</TableHead>
              <TableHead className="text-right">Posted</TableHead>
              <TableHead>Check</TableHead>
              <TableHead>{en.common.status}</TableHead>
              <TableHead className="text-right">{en.common.actions}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {initialBatches.length === 0 ? (
              <TableRow>
                <TableCell colSpan={8} className="text-center py-8 text-[var(--color-muted-foreground)]">
                  {en.uploads.noBatches}
                </TableCell>
              </TableRow>
            ) : (
              initialBatches.map((b) => (
                <TableRow key={b.id}>
                  <TableCell>{formatDateDDMMYYYY(b.createdAt.slice(0, 10))}</TableCell>
                  <TableCell className="font-medium max-w-[220px] truncate">{b.fileName}</TableCell>
                  <TableCell className="text-xs text-[var(--color-muted-foreground)]">
                    {b.bankName ?? "—"}
                  </TableCell>
                  <TableCell className="tabular-nums-money">{b.totalRows}</TableCell>
                  <TableCell className="tabular-nums-money">{b.postedRows}</TableCell>
                  <TableCell>
                    {b.balanceCheckPassed === 1 ? (
                      <Badge variant="success">{en.uploads.review.balanced}</Badge>
                    ) : b.balanceCheckPassed === 0 ? (
                      <Badge variant="danger">{en.uploads.review.mismatch}</Badge>
                    ) : (
                      "—"
                    )}
                  </TableCell>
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
                  </TableCell>
                  <TableCell className="text-right">
                    <Link href={`/uploads/${b.id}`}>
                      <Button variant="outline" size="sm">
                        {en.uploads.openReview}
                      </Button>
                    </Link>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </Card>
    </div>
  );
}
