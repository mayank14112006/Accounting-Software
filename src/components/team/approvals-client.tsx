"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { PaginationBar } from "@/components/ui/pagination-bar";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { formatINR } from "@/lib/accounting/money";

interface Request {
  id: string;
  typeName: string;
  summary: string;
  amountPaise: number;
  status: "pending" | "approved" | "rejected";
  requestedBy: string;
  requestedAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  voucherId: string | null;
  voucherNumber: string | null;
}
interface ListData {
  rows: Request[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  canApprove: boolean;
  canChangeSettings: boolean;
  settings: { voucherTypes: string[] };
  voucherTypes: Array<{ type: string; label: string }>;
}
interface Detail {
  request: Request;
  details: Array<{ label: string; value: string }>;
  lines: Array<{ name: string; qty: string; rate: string }>;
}

function when(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
  return parts.replace(",", "");
}

const STATUS: Array<{ key: "pending" | "approved" | "rejected"; label: string }> = [
  { key: "pending", label: "Waiting" },
  { key: "approved", label: "Approved" },
  { key: "rejected", label: "Refused" },
];

export function ApprovalsClient({ justSent }: { justSent: boolean }) {
  const router = useRouter();
  const [status, setStatus] = React.useState<"pending" | "approved" | "rejected">("pending");
  const [page, setPage] = React.useState(1);
  const [data, setData] = React.useState<ListData | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [err, setErr] = React.useState<string | null>(null);
  const [msg, setMsg] = React.useState<string | null>(justSent ? "Sent for approval. It will be posted when an approver accepts it; until then it is not in the books." : null);
  const [open, setOpen] = React.useState<Detail | null>(null);
  const [opening, setOpening] = React.useState<string | null>(null);
  const [note, setNote] = React.useState("");
  const [busy, setBusy] = React.useState<"approve" | "reject" | "settings" | null>(null);
  const [types, setTypes] = React.useState<string[] | null>(null);

  const latest = React.useRef(0);
  const load = React.useCallback(async (s: string, p: number) => {
    const mine = ++latest.current;
    setLoading(true);
    try {
      const res = await fetch(`/api/approvals?status=${s}&page=${p}`);
      const json = await res.json();
      // Only the answer to the latest choice of tab or page is shown.
      if (mine !== latest.current) return;
      if (!res.ok) {
        setErr(json.error ?? "The list could not be loaded.");
        return;
      }
      setData(json as ListData);
      setTypes((prev) => prev ?? (json as ListData).settings.voucherTypes);
    } catch {
      if (mine === latest.current) setErr("The list could not be loaded. Check that the app is running and try again.");
    } finally {
      if (mine === latest.current) setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void load(status, page);
  }, [load, status, page]);

  const openRequest = async (id: string) => {
    setOpening(id);
    setErr(null);
    try {
      const res = await fetch(`/api/approvals?id=${encodeURIComponent(id)}`);
      const json = await res.json();
      if (!res.ok) {
        setErr(json.error ?? "That request could not be opened.");
        return;
      }
      setOpen(json as Detail);
      setNote("");
    } catch {
      setErr("That request could not be opened. Please try again.");
    } finally {
      setOpening(null);
    }
  };

  const decide = async (decision: "approve" | "reject") => {
    if (!open) return;
    setBusy(decision);
    setErr(null);
    setMsg(null);
    try {
      const res = await fetch("/api/approvals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "decide", id: open.request.id, decision, note }),
      });
      const json = await res.json();
      if (!res.ok) {
        setErr(json.error ?? "That could not be done. Please try again.");
        return;
      }
      const r = json.request as Request;
      setMsg(decision === "approve" ? `Approved and posted as ${r.voucherNumber ?? "a voucher"}.` : "Refused. The person who entered it can see your reason.");
      setOpen(null);
      await load(status, page);
      router.refresh();
    } catch {
      setErr("That could not be done. Check that the app is running and try again.");
    } finally {
      setBusy(null);
    }
  };

  const saveSettings = async () => {
    if (!types) return;
    setBusy("settings");
    setErr(null);
    setMsg(null);
    try {
      const res = await fetch("/api/approvals", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "saveSettings", voucherTypes: types }) });
      const json = await res.json();
      if (!res.ok) {
        setErr(json.error ?? "That could not be saved. Please try again.");
        return;
      }
      setTypes(json.settings.voucherTypes);
      setMsg(json.settings.voucherTypes.length ? "Saved. Entries of the ticked kinds now wait for approval unless an approver enters them." : "Saved. Approval is switched off; every entry is posted when it is saved.");
      await load(status, page);
      router.refresh();
    } catch {
      setErr("That could not be saved. Check that the app is running and try again.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Approvals</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          Entries that wait for approval are not in the books, the stock or any party&apos;s account until an approver accepts them.
        </p>
      </div>

      {msg && <div role="status" className="rounded-[6px] border border-[#bbf7d0] bg-[var(--color-success-soft)] px-3 py-2 text-xs text-[var(--color-success)]">{msg}</div>}
      {err && <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">{err}</div>}

      <div className="flex gap-1" role="tablist" aria-label="Show">
        {STATUS.map((s) => (
          <Button
            key={s.key}
            role="tab"
            aria-selected={status === s.key}
            size="sm"
            variant={status === s.key ? "default" : "outline"}
            onClick={() => {
              // The other tab's rows are cleared at once, so they are never shown under this heading.
              if (s.key !== status) setData((d) => (d ? { ...d, rows: [], totalCount: 0 } : d));
              setStatus(s.key);
              setPage(1);
              setOpen(null);
            }}
          >
            {s.label}
          </Button>
        ))}
      </div>

      <Card className="overflow-hidden">
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Entry</TableHead>
                <TableHead className="text-right">Amount</TableHead>
                <TableHead>Entered by</TableHead>
                <TableHead>Sent on</TableHead>
                <TableHead>{status === "pending" ? "Status" : "Decision"}</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading && (!data || data.rows.length === 0) && (
                <TableRow>
                  <TableCell colSpan={6} className="text-center text-sm text-[var(--color-muted-foreground)] py-6">Loading…</TableCell>
                </TableRow>
              )}
              {data && !loading && data.rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={6} className="text-center text-sm text-[var(--color-muted-foreground)] py-6">
                    {status === "pending" ? "Nothing is waiting for approval." : status === "approved" ? "Nothing has been approved yet." : "Nothing has been refused."}
                  </TableCell>
                </TableRow>
              )}
              {data?.rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="font-medium">{r.summary}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatINR(r.amountPaise)}</TableCell>
                  <TableCell>{r.requestedBy}</TableCell>
                  <TableCell className="tabular-nums whitespace-nowrap">{when(r.requestedAt)}</TableCell>
                  <TableCell>
                    {r.status === "pending" && <Badge variant="warning">Waiting</Badge>}
                    {r.status === "approved" && (
                      <span>
                        <Badge variant="success">Approved</Badge>{" "}
                        {r.voucherId && (
                          <Link href={`/vouchers/${r.voucherId}`} className="text-[var(--color-primary)] hover:underline">{r.voucherNumber ?? "Open"}</Link>
                        )}
                        <span className="block text-xs text-[var(--color-muted-foreground)]">by {r.decidedBy} on {when(r.decidedAt)}</span>
                      </span>
                    )}
                    {r.status === "rejected" && (
                      <span>
                        <Badge variant="danger">Refused</Badge>
                        <span className="block text-xs text-[var(--color-muted-foreground)]">by {r.decidedBy}: {r.decisionNote}</span>
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    <Button variant="outline" size="sm" disabled={opening === r.id} onClick={() => void openRequest(r.id)}>
                      {opening === r.id ? "Opening…" : r.status === "pending" && data.canApprove ? "Review" : "View"}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        {data && data.totalCount > data.pageSize && (
          <PaginationBar page={data.page} pageSize={data.pageSize} totalCount={data.totalCount} totalPages={data.totalPages} onPageChange={setPage} />
        )}
      </Card>

      {open && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2">
            <CardTitle className="text-sm font-semibold">{open.request.summary}</CardTitle>
            <Button variant="ghost" size="icon" aria-label="Close" onClick={() => setOpen(null)}>
              <X className="h-4 w-4" />
            </Button>
          </CardHeader>
          <CardContent className="space-y-3">
            <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
              {[...open.details, { label: "Amount", value: formatINR(open.request.amountPaise) }, { label: "Entered by", value: open.request.requestedBy }].map((d) => (
                <div key={d.label} className="flex gap-2">
                  <dt className="w-32 shrink-0 text-[var(--color-muted-foreground)]">{d.label}</dt>
                  <dd className="font-medium">{d.value}</dd>
                </div>
              ))}
            </dl>
            {open.lines.length > 0 && (
              <div className="overflow-x-auto rounded-[6px] border border-[var(--color-border)]">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Line</TableHead>
                      <TableHead className="text-right">Quantity</TableHead>
                      <TableHead className="text-right">Rate or amount</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {open.lines.map((l, i) => (
                      <TableRow key={i}>
                        <TableCell>{l.name}</TableCell>
                        <TableCell className="text-right tabular-nums">{l.qty}</TableCell>
                        <TableCell className="text-right tabular-nums">{l.rate}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
            {open.request.status === "pending" && data?.canApprove && (
              <div className="space-y-2">
                <div className="space-y-1 max-w-xl">
                  <Label htmlFor="approval-note">Note (needed when refusing)</Label>
                  <Textarea id="approval-note" rows={2} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
                </div>
                <div className="flex gap-2">
                  <Button onClick={() => void decide("approve")} disabled={busy !== null}>
                    <Check className="h-3.5 w-3.5" />
                    <span>{busy === "approve" ? "Posting…" : "Approve and post"}</span>
                  </Button>
                  <Button variant="danger" onClick={() => void decide("reject")} disabled={busy !== null}>
                    <X className="h-3.5 w-3.5" />
                    <span>{busy === "reject" ? "Refusing…" : "Refuse"}</span>
                  </Button>
                </div>
              </div>
            )}
            {open.request.status === "pending" && data && !data.canApprove && (
              <p className="text-sm text-[var(--color-muted-foreground)]">Waiting for an approver.</p>
            )}
          </CardContent>
        </Card>
      )}

      {data?.canChangeSettings && types && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm font-semibold">Which entries need approval</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-sm text-[var(--color-muted-foreground)]">
              Tick the kinds of entry that must be approved before they are posted. People who can approve post directly. With nothing ticked, approval is switched off.
            </p>
            <div className="grid gap-x-6 gap-y-1.5 sm:grid-cols-3">
              {data.voucherTypes.map((t) => (
                <label key={t.type} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={types.includes(t.type)}
                    onChange={(e) => setTypes(e.target.checked ? [...types, t.type] : types.filter((k) => k !== t.type))}
                  />
                  <span>{t.label}</span>
                </label>
              ))}
            </div>
            <Button onClick={() => void saveSettings()} disabled={busy !== null}>{busy === "settings" ? "Saving…" : "Save"}</Button>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
