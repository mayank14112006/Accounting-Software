"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, Ban, Download, ExternalLink, MessageCircle, Pencil, Printer, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { en } from "@/lib/i18n/en";
import { GovernmentFiles } from "@/components/vouchers/government-files";
import { SharePdfButton } from "@/components/collect/share-pdf-button";
import { amountInWordsINR, formatDateDDMMYYYY, formatINR } from "@/lib/accounting/money";
import {
  NUMERIC_COLUMN_KEYS,
  formatCustomValue,
  formatLineCell,
  parseVoucherMeta,
  type ColumnSnapshot,
} from "@/lib/customisation/meta";

interface VoucherDetailProps {
  voucher: {
    id: string;
    voucherType: string;
    voucherNumber: string;
    voucherDate: string;
    dueDate: string | null;
    status: string;
    narration: string | null;
    partyBillNo: string | null;
    taxableTotalPaise: number;
    cgstTotalPaise: number;
    sgstTotalPaise: number;
    igstTotalPaise: number;
    cessTotalPaise: number;
    roundOffPaise: number;
    grandTotalPaise: number;
    cancelReason: string | null;
    metadataJson: string | null;
  };
  party: { id: string; name: string; gstin: string | null; phone: string | null } | null;
  lines: Array<{
    id: string;
    description: string | null;
    hsnSac: string | null;
    qtyMilli: number;
    rateTenK: number;
    discountPaise: number;
    taxableValuePaise: number;
    gstRateBps: number;
    cgstPaise: number;
    sgstPaise: number;
    igstPaise: number;
    lineTotalPaise: number;
    cessRateBps: number;
    taxability: string;
    isTaxInclusive: number;
    customValuesJson: string | null;
    unitCode: string | null;
    accountName: string | null;
  }>;
  journalLines: Array<{
    id: string;
    accountName: string;
    debitPaise: number;
    creditPaise: number;
    isReversal: number;
  }>;
  allocations: Array<{
    id: string;
    allocationType: string;
    refNumber: string | null;
    amountPaise: number;
  }>;
  waUrl: string | null;
  /** True when the business has switched on e-invoice and e-way bill files. */
  showGovernmentFiles?: boolean;
  /** Set when "Getting paid" is on: what to say when the bill is shared as a PDF. */
  sharePdf?: { message: string; phone: string | null; email: string | null } | null;
  /** False for someone who may not see what goods cost: the accounting entries are left out. */
  showJournal?: boolean;
  /** False when the signed-in person may not change or cancel this voucher. */
  canChange?: boolean;
  /** False for a voucher that can be cancelled but not edited (a TDS entry). */
  canEdit?: boolean;
  /** Stage 9: the cost centre marked on the voucher; null when none or when the feature is off. */
  costCentreName?: string | null;
  /** The uploaded file this voucher was made from, when there is one. */
  originalBill?: { batchId: string; fileName: string; mimeType: string } | null;
}

/** How the line table looked before a bill remembered its own columns. */
const EARLIER_COLUMNS: readonly ColumnSnapshot[] = [
  { key: "description", label: en.vouchers.form.description },
  { key: "hsn_sac", label: en.vouchers.form.hsn },
  { key: "qty", label: en.vouchers.form.qty },
  { key: "rate", label: en.vouchers.form.rate },
  { key: "taxable_value", label: en.vouchers.form.taxable },
  { key: "gst_pct", label: en.vouchers.form.gst },
  { key: "line_total", label: en.vouchers.form.lineTotal },
];

const PRINTABLE = new Set(["sales", "bill_of_supply", "purchase", "credit_note", "debit_note"]);

export function VoucherDetailClient({
  voucher,
  party,
  lines,
  journalLines,
  allocations,
  waUrl,
  showGovernmentFiles = false,
  sharePdf = null,
  showJournal = true,
  canChange = true,
  canEdit = true,
  costCentreName = null,
  originalBill = null,
}: VoucherDetailProps) {
  const router = useRouter();
  const [cancelOpen, setCancelOpen] = React.useState(false);
  const [reason, setReason] = React.useState("");
  const [detachAllocations, setDetachAllocations] = React.useState(false);
  const [offerDetach, setOfferDetach] = React.useState(false);
  const [stockConfirm, setStockConfirm] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const handleCancel = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/vouchers/${voucher.id}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason, detachAllocations, ...(stockConfirm ? { confirmNegativeStock: true } : {}) }),
      });
      const data = await res.json();
      if (!res.ok) {
        const msg: string = data.error ?? "This could not be cancelled.";
        setError(msg);
        // Cancelling would take stock below zero: pressing the button again is the user's yes.
        if (data.code === "NEGATIVE_STOCK_CONFIRM") setStockConfirm(true);
        if (msg.toLowerCase().includes("allocated to it")) {
          setOfferDetach(true);
        }
        return;
      }
      setCancelOpen(false);
      setOfferDetach(false);
      setDetachAllocations(false);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to cancel voucher");
    } finally {
      setBusy(false);
    }
  };

  const meta = React.useMemo(() => parseVoucherMeta(voucher.metadataJson), [voucher.metadataJson]);
  const typeLabel =
    meta.title ??
    en.vouchers.types[voucher.voucherType as keyof typeof en.vouchers.types] ??
    voucher.voucherType;
  const columns = meta.columns ?? EARLIER_COLUMNS;
  const isNumericColumn = (key: string) =>
    NUMERIC_COLUMN_KEYS.has(key) ||
    (key.startsWith("cf:") && meta.lineFields.find((f) => f.key === key.slice(3))?.fieldType === "number");
  const headerFacts = meta.headerFields
    .map((f) => ({ label: f.label, value: formatCustomValue(meta.customValues[f.key], f.fieldType), type: f.fieldType }))
    .filter((f) => f.value);

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <Link
            href="/vouchers"
            className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>{en.vouchers.title}</span>
          </Link>
          <div className="flex items-center gap-2 flex-wrap">
            <h1 className="text-xl font-semibold tracking-tight font-mono">
              {voucher.voucherNumber}
            </h1>
            <Badge variant="neutral">{typeLabel}</Badge>
            <Badge
              variant={
                voucher.status === "posted"
                  ? "success"
                  : voucher.status === "cancelled"
                    ? "danger"
                    : "neutral"
              }
            >
              {en.vouchers.statuses[voucher.status as keyof typeof en.vouchers.statuses] ??
                voucher.status}
            </Badge>
          </div>
          <div className="text-xs text-[var(--color-subtle-foreground)] flex flex-wrap gap-3">
            <span>Date: {formatDateDDMMYYYY(voucher.voucherDate)}</span>
            {voucher.dueDate && <span>Due: {formatDateDDMMYYYY(voucher.dueDate)}</span>}
            {party && (
              <Link href={`/parties/${party.id}`} className="text-[var(--color-primary)] hover:underline">
                {party.name}
              </Link>
            )}
            {costCentreName && <span>Cost centre: {costCentreName}</span>}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {PRINTABLE.has(voucher.voucherType) && (
            <Link href={`/vouchers/${voucher.id}/print`}>
              <Button variant="outline" size="sm">
                <Printer className="h-3.5 w-3.5" />
                <span>{en.common.print}</span>
              </Button>
            </Link>
          )}
          {sharePdf && ["sales", "bill_of_supply", "purchase", "credit_note", "debit_note"].includes(voucher.voucherType) && (
            <SharePdfButton
              pdfUrl={`/api/vouchers/${voucher.id}/pdf`}
              fileName={`${voucher.voucherNumber.replace(/[^A-Za-z0-9_-]/g, "_")}.pdf`}
              message={sharePdf.message}
              subject={`${voucher.voucherNumber} from us`}
              phone={sharePdf.phone}
              email={sharePdf.email}
            />
          )}
          {showGovernmentFiles &&
            voucher.status === "posted" &&
            (voucher.voucherType === "sales" || voucher.voucherType === "credit_note" || voucher.voucherType === "debit_note") &&
            party?.gstin &&
            voucher.cgstTotalPaise + voucher.sgstTotalPaise + voucher.igstTotalPaise > 0 && (
              <GovernmentFiles voucherId={voucher.id} voucherType={voucher.voucherType} />
            )}
          {waUrl && (
            <a href={waUrl} target="_blank" rel="noopener noreferrer">
              <Button variant="outline" size="sm">
                <MessageCircle className="h-3.5 w-3.5 text-[var(--color-success)]" />
                <span>{en.common.shareWhatsApp}</span>
              </Button>
            </a>
          )}
          {voucher.status === "posted" && canChange && (
            <>
              {canEdit && (
                <Link href={`/vouchers/${voucher.id}/edit`}>
                  <Button variant="outline" size="sm">
                    <Pencil className="h-3.5 w-3.5" />
                    <span>Edit</span>
                  </Button>
                </Link>
              )}
              <Button variant="danger" size="sm" onClick={() => setCancelOpen(true)}>
                <Ban className="h-3.5 w-3.5" />
                <span>{en.vouchers.detail.cancelVoucher}</span>
              </Button>
            </>
          )}
        </div>
      </div>

      {originalBill && (
        <Card className="no-print overflow-hidden">
          <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-[var(--color-foreground)] font-semibold">
              {voucher.voucherType === "purchase" || voucher.voucherType === "debit_note" ? "The supplier's own bill" : "The uploaded bill"}
            </CardTitle>
            <div className="flex flex-wrap items-center gap-2">
              <a href={`/api/uploads/bills/${originalBill.batchId}/file`} target="_blank" rel="noopener noreferrer">
                <Button variant="outline" size="sm">
                  <ExternalLink className="h-3.5 w-3.5" />
                  <span>Open original bill</span>
                </Button>
              </a>
              <a href={`/api/uploads/bills/${originalBill.batchId}/file?download=1`}>
                <Button variant="outline" size="sm">
                  <Download className="h-3.5 w-3.5" />
                  <span>Download</span>
                </Button>
              </a>
            </div>
          </CardHeader>
          <CardContent className="p-3 pt-0">
            {originalBill.mimeType.startsWith("image/") ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={`/api/uploads/bills/${originalBill.batchId}/file`}
                alt={`Uploaded bill ${originalBill.fileName}`}
                className="max-h-[420px] w-auto max-w-full rounded-[6px] border border-[var(--color-border)]"
              />
            ) : originalBill.mimeType === "application/pdf" ? (
              <iframe
                src={`/api/uploads/bills/${originalBill.batchId}/file`}
                title={`Uploaded bill ${originalBill.fileName}`}
                className="h-[420px] w-full rounded-[6px] border border-[var(--color-border)]"
              />
            ) : (
              <p className="text-xs text-[var(--color-muted-foreground)]">{originalBill.fileName}</p>
            )}
            <p className="mt-2 text-xs text-[var(--color-muted-foreground)]">
              This entry was made from this file ({originalBill.fileName}). The figures below are what was entered in your books.
            </p>
          </CardContent>
        </Card>
      )}

      {voucher.status === "cancelled" && voucher.cancelReason && (
        <div className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
          Cancelled: {voucher.cancelReason}
        </div>
      )}

      {headerFacts.length > 0 && (
        <Card>
          <CardContent className="p-4 grid grid-cols-2 sm:grid-cols-4 gap-x-6 gap-y-2 text-sm">
            {headerFacts.map((f) => (
              <div key={f.label}>
                <div className="text-xs text-[var(--color-muted-foreground)]">{f.label}</div>
                {f.type === "url" && /^https?:\/\//i.test(f.value) ? (
                  <a href={f.value} target="_blank" rel="noopener noreferrer" className="text-[var(--color-primary)] hover:underline break-all">
                    {f.value}
                  </a>
                ) : (
                  <div className="break-words">{f.value}</div>
                )}
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {/* Line Items */}
      {lines.length > 0 && (
        <Card className="overflow-hidden">
          <CardHeader>
            <CardTitle className="text-[var(--color-foreground)] font-semibold">
              {en.vouchers.detail.linesTitle}
            </CardTitle>
          </CardHeader>
          <Table>
            <TableHeader>
              <TableRow>
                {columns.map((c) => (
                  <TableHead key={c.key} className={isNumericColumn(c.key) ? "text-right" : undefined}>
                    {c.label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {lines.map((l) => (
                <TableRow key={l.id}>
                  {columns.map((c) => (
                    <TableCell
                      key={c.key}
                      className={
                        isNumericColumn(c.key)
                          ? `tabular-nums-money ${c.key === "line_total" ? "font-medium" : ""}`
                          : c.key === "hsn_sac"
                            ? "font-mono text-xs"
                            : undefined
                      }
                    >
                      {formatLineCell(c.key, l, meta.lineFields) || "—"}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <CardContent className="p-4 flex flex-col sm:flex-row justify-between gap-4 border-t border-[var(--color-border)] bg-[var(--color-surface-muted)]/20">
            <div className="text-xs text-[var(--color-muted-foreground)] max-w-md">
              <span className="font-medium text-[var(--color-foreground)]">
                {en.vouchers.detail.amountInWords}:{" "}
              </span>
              {amountInWordsINR(voucher.grandTotalPaise)}
            </div>
            <div className="w-72 max-w-full space-y-1 text-sm">
              {meta.charges.length > 0 && (
                <div className="flex justify-between text-xs">
                  <span>Items</span>
                  <span className="tabular-nums-money">
                    {formatINR(lines.reduce((sum, l) => sum + l.taxableValuePaise, 0))}
                  </span>
                </div>
              )}
              {meta.charges
                .filter((c) => c.timing === "before_tax")
                .map((c, i) => (
                  <div key={`b${i}`} className="flex justify-between text-xs">
                    <span>{c.effect === "deduct" ? `Less: ${c.name}` : c.name}</span>
                    <span className="tabular-nums-money">
                      {c.effect === "deduct" ? "-" : ""}
                      {formatINR(c.amountPaise)}
                    </span>
                  </div>
                ))}
              {voucher.cgstTotalPaise > 0 && (
                <div className="flex justify-between text-xs">
                  <span>{en.vouchers.form.cgst}</span>
                  <span className="tabular-nums-money">{formatINR(voucher.cgstTotalPaise)}</span>
                </div>
              )}
              {voucher.sgstTotalPaise > 0 && (
                <div className="flex justify-between text-xs">
                  <span>{en.vouchers.form.sgst}</span>
                  <span className="tabular-nums-money">{formatINR(voucher.sgstTotalPaise)}</span>
                </div>
              )}
              {voucher.igstTotalPaise > 0 && (
                <div className="flex justify-between text-xs">
                  <span>{en.vouchers.form.igst}</span>
                  <span className="tabular-nums-money">{formatINR(voucher.igstTotalPaise)}</span>
                </div>
              )}
              {meta.charges
                .filter((c) => c.timing !== "before_tax")
                .map((c, i) => (
                  <div key={`a${i}`} className="flex justify-between text-xs">
                    <span>{c.effect === "deduct" ? `Less: ${c.name}` : c.name}</span>
                    <span className="tabular-nums-money">
                      {c.effect === "deduct" ? "-" : ""}
                      {formatINR(c.amountPaise)}
                    </span>
                  </div>
                ))}
              {voucher.roundOffPaise !== 0 && meta.charges.length > 0 && (
                <div className="flex justify-between text-xs">
                  <span>{en.vouchers.form.roundOff}</span>
                  <span className="tabular-nums-money">{formatINR(voucher.roundOffPaise)}</span>
                </div>
              )}
              <div className="flex justify-between font-semibold text-base pt-1 border-t border-[var(--color-border)]">
                <span>{en.vouchers.form.grandTotal}</span>
                <span className="tabular-nums-money">{formatINR(voucher.grandTotalPaise)}</span>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Bill-wise Allocations */}
      {allocations.length > 0 && (
        <Card className="overflow-hidden">
          <CardHeader>
            <CardTitle className="text-[var(--color-foreground)] font-semibold">
              {en.vouchers.detail.allocationsTitle}
            </CardTitle>
          </CardHeader>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{en.vouchers.form.allocationType}</TableHead>
                <TableHead>Ref No.</TableHead>
                <TableHead className="text-right">{en.vouchers.form.amount}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {allocations.map((a) => (
                <TableRow key={a.id}>
                  <TableCell className="capitalize text-xs">
                    {a.allocationType.replace("_", " ")}
                  </TableCell>
                  <TableCell className="font-mono text-xs">{a.refNumber ?? "—"}</TableCell>
                  <TableCell className="tabular-nums-money font-medium">
                    {formatINR(a.amountPaise)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      {/* Double-Entry Journal Impact */}
      {showJournal && (
      <Card className="overflow-hidden">
        <CardHeader>
          <CardTitle className="text-[var(--color-foreground)] font-semibold">
            {en.vouchers.detail.journalTitle}
          </CardTitle>
        </CardHeader>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{en.vouchers.form.account}</TableHead>
              <TableHead className="text-right">{en.vouchers.form.debit}</TableHead>
              <TableHead className="text-right">{en.vouchers.form.credit}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {journalLines.map((jl) => (
              <TableRow key={jl.id} className={jl.isReversal === 1 ? "opacity-65 italic" : undefined}>
                <TableCell>
                  {jl.accountName}
                  {jl.isReversal === 1 && (
                    <Badge variant="danger" className="ml-2">
                      Reversal
                    </Badge>
                  )}
                </TableCell>
                <TableCell className="tabular-nums-money">
                  {jl.debitPaise > 0 ? formatINR(jl.debitPaise, { showSymbol: false }) : ""}
                </TableCell>
                <TableCell className="tabular-nums-money">
                  {jl.creditPaise > 0 ? formatINR(jl.creditPaise, { showSymbol: false }) : ""}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
      )}

      {/* Cancel Modal */}
      {cancelOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4"
          role="dialog"
          aria-modal="true"
          onClick={() => setCancelOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between pb-3 border-b border-[var(--color-border)]">
              <h2 className="text-base font-semibold">{en.vouchers.detail.cancelTitle}</h2>
              <Button variant="ghost" size="icon" onClick={() => setCancelOpen(false)} aria-label={en.common.close}>
                <X className="h-4 w-4" />
              </Button>
            </div>
            <form onSubmit={handleCancel} className="mt-4 space-y-3">
              <p className="text-xs text-[var(--color-muted-foreground)]">
                {en.vouchers.detail.cancelDescription}
              </p>
              {error && (
                <div className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
                  {error}
                </div>
              )}
              {offerDetach && (
                <label className="flex items-start gap-2 rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface-muted)]/50 p-2.5 text-xs text-[var(--color-foreground)] cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={detachAllocations}
                    onChange={(e) => setDetachAllocations(e.target.checked)}
                  />
                  <span>
                    Move the allocated receipts/notes to on-account and cancel this voucher in the same step
                  </span>
                </label>
              )}
              <div className="space-y-1">
                <Label htmlFor="cancel-reason">{en.vouchers.detail.cancelReason}</Label>
                <Input
                  id="cancel-reason"
                  required
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <Button variant="outline" onClick={() => setCancelOpen(false)}>
                  {en.common.close}
                </Button>
                <Button variant="danger" type="submit" disabled={busy}>
                  {busy ? en.common.saving : en.vouchers.detail.confirmCancel}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
