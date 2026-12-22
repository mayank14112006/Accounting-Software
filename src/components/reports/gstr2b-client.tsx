"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowLeft, FileUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDateDDMMYYYY, formatINR } from "@/lib/accounting/money";
import type { Gstr2bMatchRow, Gstr2bStatus } from "@/lib/services/gstr2b";

interface UploadInfo {
  fileName: string;
  uploadedAt: string;
  fromDate: string;
  toDate: string;
  invoiceCount: number;
}
interface Result {
  rows: Gstr2bMatchRow[];
  counts: Record<Gstr2bStatus, number>;
}

const STATUS_LABEL: Record<Gstr2bStatus, string> = {
  mismatch: "Amounts differ",
  only_in_2b: "Not in your books",
  only_in_books: "Not filed by supplier",
  matched: "Matched",
};
const PAGE_SIZE = 50;

export function Gstr2bClient({ initialUpload, initialResult }: { initialUpload: UploadInfo | null; initialResult: Result | null }) {
  const [upload, setUpload] = React.useState(initialUpload);
  const [result, setResult] = React.useState(initialResult);
  const [filter, setFilter] = React.useState<Gstr2bStatus | "all">("all");
  const [page, setPage] = React.useState(1);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const fileRef = React.useRef<HTMLInputElement>(null);

  const send = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch("/api/gstr2b", { method: "POST", body: form });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "The file could not be read. Please try again.");
        return;
      }
      setUpload(data.upload);
      setResult(data.result);
      setFilter("all");
      setPage(1);
    } catch {
      setError("The file could not be uploaded. Check that the app is running and try again.");
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const rows = result ? (filter === "all" ? result.rows : result.rows.filter((r) => r.status === filter)) : [];
  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const shown = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <Link href="/reports" className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Reports</span>
          </Link>
          <h1 className="text-xl font-semibold tracking-tight">GSTR-2B matching</h1>
          <p className="text-sm text-[var(--color-muted-foreground)]">
            Upload the GSTR-2B file from the GST portal to see which purchase bills match what your suppliers filed.
          </p>
        </div>
        <div>
          <input
            ref={fileRef}
            type="file"
            accept=".json,.xlsx,.csv"
            className="hidden"
            aria-label="GSTR-2B file"
            onChange={(e) => void send(e.target.files?.[0])}
          />
          <Button disabled={busy} onClick={() => fileRef.current?.click()}>
            <FileUp className="h-3.5 w-3.5" />
            <span>{busy ? "Reading the file..." : upload ? "Upload another file" : "Upload GSTR-2B file"}</span>
          </Button>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
          {error}
        </div>
      )}

      {!upload || !result ? (
        <Card>
          <CardContent className="p-6 text-sm text-[var(--color-muted-foreground)]">
            Nothing uploaded yet. On the GST portal open Returns, GSTR-2B, choose the month and download the JSON or Excel file, then upload it here.
            Nothing is posted to your books from this screen.
          </CardContent>
        </Card>
      ) : (
        <>
          <Card>
            <CardContent className="p-4 flex flex-wrap items-center gap-2 text-xs">
              <span className="text-[var(--color-muted-foreground)]">
                {upload.fileName} · {upload.invoiceCount} supplier bills · {formatDateDDMMYYYY(upload.fromDate)} to {formatDateDDMMYYYY(upload.toDate)}
              </span>
              <span className="flex-1" />
              {(["all", "mismatch", "only_in_2b", "only_in_books", "matched"] as const).map((k) => (
                <Button
                  key={k}
                  size="sm"
                  variant={filter === k ? "default" : "outline"}
                  aria-pressed={filter === k}
                  onClick={() => {
                    setFilter(k);
                    setPage(1);
                  }}
                >
                  {k === "all" ? `All: ${result.rows.length}` : `${STATUS_LABEL[k]}: ${result.counts[k]}`}
                </Button>
              ))}
            </CardContent>
          </Card>

          <Card className="overflow-hidden">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Result</TableHead>
                  <TableHead>Supplier</TableHead>
                  <TableHead>Bill No.</TableHead>
                  <TableHead>Bill date</TableHead>
                  <TableHead className="text-right">Portal taxable</TableHead>
                  <TableHead className="text-right">Portal GST</TableHead>
                  <TableHead className="text-right">Books taxable</TableHead>
                  <TableHead className="text-right">Books GST</TableHead>
                  <TableHead>In your books as</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {shown.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={9} className="text-center py-8 text-[var(--color-muted-foreground)]">
                      No bills in this group.
                    </TableCell>
                  </TableRow>
                ) : (
                  shown.map((r, i) => (
                    <TableRow key={`${r.supplierGstin}-${r.invoiceNumber}-${r.voucherId ?? i}`}>
                      <TableCell>
                        <Badge variant={r.status === "matched" ? "success" : r.status === "mismatch" ? "danger" : "warning"}>
                          {STATUS_LABEL[r.status]}
                        </Badge>
                        {r.note && <div className="text-[11px] text-[var(--color-muted-foreground)] mt-0.5 max-w-[240px]">{r.note}</div>}
                      </TableCell>
                      <TableCell>
                        <div className="font-medium">{r.supplierName || "—"}</div>
                        <div className="font-mono text-[11px] text-[var(--color-subtle-foreground)]">{r.supplierGstin}</div>
                      </TableCell>
                      <TableCell className="font-mono text-xs">{r.invoiceNumber || "—"}</TableCell>
                      <TableCell>{r.invoiceDate ? formatDateDDMMYYYY(r.invoiceDate) : "—"}</TableCell>
                      {[r.portalTaxablePaise, r.portalTaxPaise, r.booksTaxablePaise, r.booksTaxPaise].map((v, k) => (
                        <TableCell key={k} className="tabular-nums-money">
                          {v === null ? "—" : formatINR(v, { showSymbol: false })}
                        </TableCell>
                      ))}
                      <TableCell className="font-mono text-xs">
                        {r.voucherId ? (
                          <Link href={`/vouchers/${r.voucherId}`} className="hover:text-[var(--color-primary)]">
                            {r.voucherNumber}
                          </Link>
                        ) : (
                          "—"
                        )}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
            <div className="flex items-center justify-between gap-2 border-t border-[var(--color-border)] px-4 py-2 text-xs">
              <span className="text-[var(--color-muted-foreground)]">
                Showing {rows.length === 0 ? 0 : (page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, rows.length)} of {rows.length}
              </span>
              <div className="flex items-center gap-2">
                <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>
                  Prev
                </Button>
                <span>
                  Page {page} of {totalPages}
                </span>
                <Button size="sm" variant="outline" disabled={page >= totalPages} onClick={() => setPage(page + 1)}>
                  Next
                </Button>
              </div>
            </div>
          </Card>
        </>
      )}
    </div>
  );
}
