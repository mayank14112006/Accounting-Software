"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Download, Lock, Unlock, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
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
import { INDIAN_STATES } from "@/lib/constants/gst";
import { formatDateDDMMYYYY, formatBps } from "@/lib/accounting/money";
import { getCurrentFyDatesIST } from "@/lib/accounting/dates";
import {
  formatAuditAction,
  formatAuditEntity,
  formatAuditTimestampIST,
} from "@/lib/accounting/audit-format";
import { GST_RATE_BPS_OPTIONS } from "@/lib/constants/gst";

interface BusinessData {
  name: string;
  legalName: string | null;
  gstin: string | null;
  stateCode: string;
  gstRegistrationType: string;
  address: string | null;
  city: string | null;
  pincode: string | null;
  phone: string | null;
  email: string | null;
  bankName: string | null;
  bankAccountNo: string | null;
  bankIfsc: string | null;
  bankBranch: string | null;
  upiId: string | null;
  defaultTemplate: string;
  invoiceHeaderText: string | null;
  invoiceFooterText: string | null;
  invoiceWatermark: string | null;
  negativeStockPolicy: string;
  cashBelowZeroPolicy?: string;
  creditLimitPolicy?: string;
  booksBeginFrom?: string | null;
}

interface LockRow {
  id: string;
  fromDate: string;
  toDate: string;
  isLocked: number;
  reason: string | null;
  lockedAt: string;
}

interface AuditRow {
  id: string;
  entityType: string;
  entityId: string;
  action: string;
  actorName: string;
  reason: string | null;
  createdAt: string;
}

interface UserRow {
  id: string;
  name: string;
  email: string | null;
  role: string;
}

type TabKey = "profile" | "locks" | "audit" | "opening" | "backup" | "gst" | "ai";

export function SettingsClient({
  initialBusiness,
  initialLocks,
  initialLogs,
  initialUsers,
  isOwner = true,
  canSeeLog = true,
  costCentresOn = false,
  companiesNotInBackup = [],
}: {
  /** Stage 9: shows the link to cost centres and budgets while that feature is switched on. */
  costCentresOn?: boolean;
  /** Companies whose data file is missing, so a backup made now would not hold them. */
  companiesNotInBackup?: string[];
  /** Backup, restore, the owner password and users are for the owner only. */
  isOwner?: boolean;
  /** The edit log needs its own permission. */
  canSeeLog?: boolean;
  initialBusiness: BusinessData;
  initialLocks: LockRow[];
  initialLogs: AuditRow[];
  initialUsers: UserRow[];
}) {
  const router = useRouter();
  void initialUsers;
  const [tab, setTab] = React.useState<TabKey>("profile");
  const [biz, setBiz] = React.useState<BusinessData>(initialBusiness);
  const [locks, setLocks] = React.useState(initialLocks);
  const [msg, setMsg] = React.useState<string | null>(null);
  const [err, setErr] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  const currentFy = React.useMemo(() => getCurrentFyDatesIST(), []);
  const [lockFrom, setLockFrom] = React.useState(currentFy.startDate);
  const [lockTo, setLockTo] = React.useState(currentFy.startDate.slice(0, 7) + "-30");
  const [lockReason, setLockReason] = React.useState("");

  const [csvFile, setCsvFile] = React.useState<File | null>(null);
  const [backupFile, setBackupFile] = React.useState<File | null>(null);
  const [confirmRestoreOpen, setConfirmRestoreOpen] = React.useState(false);
  const [restorePw, setRestorePw] = React.useState("");
  const [protectBackupOn, setProtectBackupOn] = React.useState(false);
  const [backupPw, setBackupPw] = React.useState("");
  const [backupPw2, setBackupPw2] = React.useState("");
  const [backupBusy, setBackupBusy] = React.useState(false);

  const downloadProtectedBackup = async () => {
    setErr(null);
    setMsg(null);
    if (backupPw.length < 8) return setErr("Choose a password of at least 8 letters or digits for the backup.");
    if (backupPw !== backupPw2) return setErr("The two passwords do not match.");
    setBackupBusy(true);
    try {
      const res = await fetch("/api/backup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "protectedBackup", password: backupPw }) });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setErr(data.error ?? "The backup could not be made. Please try again.");
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `accounting-backup-${new Date().toISOString().slice(0, 10)}.locked`;
      a.click();
      URL.revokeObjectURL(url);
      setBackupPw("");
      setBackupPw2("");
      setMsg("The protected backup was downloaded. Keep the password safe: without it the backup cannot be opened.");
    } finally {
      setBackupBusy(false);
    }
  };

  const [curPw, setCurPw] = React.useState("");
  const [newPw, setNewPw] = React.useState("");
  const [confirmNewPw, setConfirmNewPw] = React.useState("");

  const [aiStatus, setAiStatus] = React.useState<{
    configured: boolean;
    source: string;
    keyMasked: string | null;
    model: string;
    dailyLimit: number;
  } | null>(null);
  const [aiKeyInput, setAiKeyInput] = React.useState("");
  const [aiModelInput, setAiModelInput] = React.useState("gemini-2.5-flash");
  const [aiLimitInput, setAiLimitInput] = React.useState("50");

  const [activeGstRates, setActiveGstRates] = React.useState<number[]>([0, 25, 300, 500, 1800, 4000]);
  const [legacyGstRates, setLegacyGstRates] = React.useState<number[]>([1200, 2800]);

  React.useEffect(() => {
    if (tab !== "gst") return;
    fetch("/api/settings/gst-rates")
      .then((r) => r.json())
      .then((d) => {
        if (Array.isArray(d.activeRatesBps)) setActiveGstRates(d.activeRatesBps);
        if (Array.isArray(d.legacyRatesBps)) setLegacyGstRates(d.legacyRatesBps);
      })
      .catch(() => {});
  }, [tab]);

  const toggleGstSlab = (bps: number) => {
    setActiveGstRates((prev) =>
      prev.includes(bps) ? (prev.length > 1 ? prev.filter((x) => x !== bps) : prev) : [...prev, bps].sort((a, b) => a - b)
    );
  };

  const saveGstRates = async () => {
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const legacy = GST_RATE_BPS_OPTIONS.filter((b) => !activeGstRates.includes(b));
      const res = await fetch("/api/settings/gst-rates", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ activeRatesBps: activeGstRates, legacyRatesBps: legacy }),
      });
      const data = await res.json();
      if (!res.ok) {
        setErr(data.error ?? "Failed to save GST rates.");
        return;
      }
      setActiveGstRates(data.activeRatesBps);
      setLegacyGstRates(data.legacyRatesBps);
      setMsg("GST rates saved.");
    } finally {
      setBusy(false);
    }
  };

  React.useEffect(() => {
    if (tab !== "ai") return;
    fetch("/api/settings/ai")
      .then((r) => r.json())
      .then((d) => {
        setAiStatus(d);
        setAiModelInput(d.model ?? "gemini-2.5-flash");
        setAiLimitInput(String(d.dailyLimit ?? 50));
      })
      .catch(() => {});
  }, [tab]);

  const saveAiConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const payload: Record<string, unknown> = {
        model: aiModelInput.trim() || "gemini-2.5-flash",
        dailyLimit: Math.max(0, Number.parseInt(aiLimitInput, 10) || 0),
      };
      if (aiKeyInput.trim()) payload.apiKey = aiKeyInput.trim();
      const res = await fetch("/api/settings/ai", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        setErr(data.error ?? "Failed to save AI settings.");
        return;
      }
      setAiStatus(data);
      setAiKeyInput("");
      setMsg("AI reading settings saved.");
    } finally {
      setBusy(false);
    }
  };

  const handleSignOut = async () => {
    await fetch("/api/auth/logout", { method: "POST" });
    router.replace("/login");
    router.refresh();
  };

  const saveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: biz.name,
          legalName: biz.legalName || null,
          gstin: biz.gstin || null,
          stateCode: biz.stateCode,
          gstRegistrationType: biz.gstRegistrationType,
          address: biz.address || null,
          city: biz.city || null,
          pincode: biz.pincode || null,
          phone: biz.phone || null,
          email: biz.email || null,
          bankName: biz.bankName || null,
          bankAccountNo: biz.bankAccountNo || null,
          bankIfsc: biz.bankIfsc || null,
          bankBranch: biz.bankBranch || null,
          upiId: biz.upiId || null,
          defaultTemplate: biz.defaultTemplate,
          invoiceHeaderText: biz.invoiceHeaderText || null,
          invoiceFooterText: biz.invoiceFooterText || null,
          invoiceWatermark: biz.invoiceWatermark || null,
          negativeStockPolicy: biz.negativeStockPolicy,
          cashBelowZeroPolicy: biz.cashBelowZeroPolicy ?? "ask",
          creditLimitPolicy: biz.creditLimitPolicy ?? "warn",
          booksBeginFrom: biz.booksBeginFrom || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setErr(data.error ?? "Failed to save settings");
        return;
      }
      setBiz(data.business);
      setMsg("Business profile saved.");
      router.refresh();
    } finally {
      setBusy(false);
    }
  };

  const addLock = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    setMsg(null);
    const res = await fetch("/api/settings/period-locks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fromDate: lockFrom, toDate: lockTo, reason: lockReason }),
    });
    const data = await res.json();
    if (!res.ok) {
      setErr(data.error ?? "Could not lock period");
      return;
    }
    setLocks((p) => [data.lock, ...p]);
    setLockReason("");
    setMsg("Period locked.");
  };

  const unlock = async (lockId: string) => {
    const res = await fetch("/api/settings/period-locks", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lockId, reason: "Unlocked from Settings" }),
    });
    if (res.ok) {
      const data = await res.json();
      setLocks((p) => p.map((l) => (l.id === lockId ? data.lock : l)));
      setMsg("Period unlocked.");
    }
  };

  const uploadOpeningCsv = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!csvFile) return;
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const fd = new FormData();
      fd.append("file", csvFile);
      const res = await fetch("/api/settings/opening-balances", { method: "POST", body: fd });
      const data = await res.json();
      if (!res.ok) {
        setErr(data.error ?? "CSV import failed");
        return;
      }
      setMsg(
        `Updated ${data.updated} ledger(s).${
          data.unmatched?.length ? ` Unmatched: ${data.unmatched.join(", ")}` : ""
        }`
      );
      setCsvFile(null);
    } finally {
      setBusy(false);
    }
  };

  const restoreBackup = (e: React.FormEvent) => {
    e.preventDefault();
    if (!backupFile) return;
    setConfirmRestoreOpen(true);
  };

  const executeRestoreBackup = async () => {
    if (!backupFile) return;
    setConfirmRestoreOpen(false);
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const fd = new FormData();
      fd.append("file", backupFile);
      if (restorePw) fd.append("password", restorePw);
      const res = await fetch("/api/backup", { method: "POST", body: fd });
      const data = await res.json();
      if (!res.ok) {
        setErr(data.error ?? "Please choose a backup file made by this app.");
        return;
      }
      setMsg(data.message);
      router.refresh();
    } finally {
      setBusy(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    setMsg(null);
    if (newPw !== confirmNewPw) {
      setErr("New passwords do not match.");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/auth/change-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword: curPw, newPassword: newPw }),
      });
      const data = await res.json();
      if (!res.ok) {
        setErr(data.error ?? "Could not change password.");
        return;
      }
      setCurPw("");
      setNewPw("");
      setConfirmNewPw("");
      router.replace("/login");
      router.refresh();
    } finally {
      setBusy(false);
    }
  };

  const canManageTeam = isOwner;
  const allTabs: Array<[TabKey, string]> = [
    ["profile", "Business Profile"],
    ["gst", "GST Rates"],
    ["locks", "Period Locks"],
    ["audit", "Audit Log"],
    ["opening", "Opening Balances CSV"],
    ["backup", "Backup & Restore"],
    ["ai", isOwner ? "AI & Security" : "AI Reading"],
  ];
  const tabs = allTabs.filter(([key]) => (key === "backup" ? isOwner : key === "audit" ? canSeeLog : true));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Settings</h1>
          <p className="text-sm text-[var(--color-muted-foreground)]">
            Business profile, GST rates, period locking, audit log, CSV opening balances, and backup/restore.{" "}
            <a href="/onboarding" className="text-[var(--color-primary)] hover:underline">Open setup wizard</a>
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <a
            href="/settings/customise"
            className="inline-flex items-center rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5 text-xs font-medium text-[var(--color-primary)] hover:bg-[var(--color-surface-muted)]"
          >
            Customise Bills &amp; Fields
          </a>
          <a
            href="/settings/print"
            className="inline-flex items-center rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5 text-xs font-medium text-[var(--color-primary)] hover:bg-[var(--color-surface-muted)]"
          >
            Print Designer
          </a>
          <a
            href="/settings/pricing"
            className="inline-flex items-center rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5 text-xs font-medium text-[var(--color-primary)] hover:bg-[var(--color-surface-muted)]"
          >
            Price Lists &amp; Schemes
          </a>
          {canManageTeam && (
            <a
              href="/settings/team"
              className="inline-flex items-center rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5 text-xs font-medium text-[var(--color-primary)] hover:bg-[var(--color-surface-muted)]"
            >
              Users &amp; Companies
            </a>
          )}
          <a
            href="/settings/about-business"
            className="inline-flex items-center rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5 text-xs font-medium text-[var(--color-primary)] hover:bg-[var(--color-surface-muted)]"
          >
            About My Business
          </a>
          <a
            href="/settings/payees"
            className="inline-flex items-center rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5 text-xs font-medium text-[var(--color-primary)] hover:bg-[var(--color-surface-muted)]"
          >
            Known Payees
          </a>
          <a
            href="/settings/trade-packs"
            className="inline-flex items-center rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5 text-xs font-medium text-[var(--color-primary)] hover:bg-[var(--color-surface-muted)]"
          >
            Trade Packs
          </a>
          {costCentresOn && (
            <a
              href="/settings/cost-centres"
              className="inline-flex items-center rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5 text-xs font-medium text-[var(--color-primary)] hover:bg-[var(--color-surface-muted)]"
            >
              Cost Centres &amp; Budgets
            </a>
          )}
          <a
            href="/approvals"
            className="inline-flex items-center rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5 text-xs font-medium text-[var(--color-primary)] hover:bg-[var(--color-surface-muted)]"
          >
            Approvals
          </a>
          <a
            href="/settings/year-end"
            className="inline-flex items-center rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5 text-xs font-medium text-[var(--color-primary)] hover:bg-[var(--color-surface-muted)]"
          >
            Year-End Closing
          </a>
          <a
            href="/settings/masters"
            className="inline-flex items-center rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5 text-xs font-medium text-[var(--color-primary)] hover:bg-[var(--color-surface-muted)]"
          >
            Manage Ledgers, Groups &amp; Units
          </a>
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {tabs.map(([k, label]) => (
          <Button key={k} size="sm" variant={tab === k ? "default" : "outline"} onClick={() => setTab(k)}>
            {label}
          </Button>
        ))}
      </div>

      {msg && (
        <div className="rounded-[6px] border border-[#bbf7d0] bg-[var(--color-success-soft)] px-3 py-2 text-xs text-[var(--color-success)]">
          {msg}
        </div>
      )}
      {err && (
        <div className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
          {err}
        </div>
      )}

      {tab === "profile" && (
        <Card>
          <CardContent className="p-5">
            <form onSubmit={saveProfile} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                <div className="space-y-1"><Label>Business name</Label><Input required value={biz.name} onChange={(e) => setBiz({ ...biz, name: e.target.value })} /></div>
                <div className="space-y-1"><Label>GSTIN</Label><Input maxLength={15} value={biz.gstin ?? ""} onChange={(e) => setBiz({ ...biz, gstin: e.target.value.toUpperCase() })} /></div>
                <div className="space-y-1">
                  <Label>State</Label>
                  <Select value={biz.stateCode} onChange={(e) => setBiz({ ...biz, stateCode: e.target.value })}>
                    {INDIAN_STATES.map((s) => <option key={s.code} value={s.code}>{s.code} - {s.name}</option>)}
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label>GST Registration</Label>
                  <Select value={biz.gstRegistrationType} onChange={(e) => setBiz({ ...biz, gstRegistrationType: e.target.value })}>
                    <option value="regular">Regular</option>
                    <option value="composition">Composition</option>
                    <option value="unregistered">Unregistered</option>
                  </Select>
                </div>
                <div className="space-y-1"><Label>Phone</Label><Input value={biz.phone ?? ""} onChange={(e) => setBiz({ ...biz, phone: e.target.value })} /></div>
                <div className="space-y-1"><Label>UPI ID (for invoice QR)</Label><Input value={biz.upiId ?? ""} onChange={(e) => setBiz({ ...biz, upiId: e.target.value })} /></div>
                <div className="space-y-1"><Label>Bank Name</Label><Input value={biz.bankName ?? ""} onChange={(e) => setBiz({ ...biz, bankName: e.target.value })} /></div>
                <div className="space-y-1"><Label>Bank Account No</Label><Input value={biz.bankAccountNo ?? ""} onChange={(e) => setBiz({ ...biz, bankAccountNo: e.target.value })} /></div>
                <div className="space-y-1"><Label>IFSC</Label><Input value={biz.bankIfsc ?? ""} onChange={(e) => setBiz({ ...biz, bankIfsc: e.target.value.toUpperCase() })} /></div>
                <div className="space-y-1">
                  <Label>Default Invoice Template</Label>
                  <Select value={biz.defaultTemplate} onChange={(e) => setBiz({ ...biz, defaultTemplate: e.target.value })}>
                    <option value="a4_classic">A4 GST Classic</option>
                    <option value="a4_modern">A4 Modern</option>
                    <option value="thermal_80mm">Thermal 80mm</option>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label>Negative Stock Policy</Label>
                  <Select value={biz.negativeStockPolicy} onChange={(e) => setBiz({ ...biz, negativeStockPolicy: e.target.value })}>
                    <option value="warn">Warn (non-blocking)</option>
                    <option value="allow">Allow silently</option>
                    <option value="block">Block</option>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label>When a payment takes Cash below zero</Label>
                  <Select value={biz.cashBelowZeroPolicy ?? "ask"} onChange={(e) => setBiz({ ...biz, cashBelowZeroPolicy: e.target.value })}>
                    <option value="ask">Ask first</option>
                    <option value="block">Block</option>
                    <option value="allow">Allow without asking</option>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label>When a bill takes a customer over their credit limit</Label>
                  <Select value={biz.creditLimitPolicy ?? "warn"} onChange={(e) => setBiz({ ...biz, creditLimitPolicy: e.target.value })}>
                    <option value="warn">Warn</option>
                    <option value="block">Block (it can be sent for approval)</option>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="books-begin-from">Books Begin From</Label>
                  <Input
                    id="books-begin-from"
                    type="date"
                    value={biz.booksBeginFrom ?? ""}
                    onChange={(e) => setBiz({ ...biz, booksBeginFrom: e.target.value || null })}
                  />
                </div>
                <div className="space-y-1"><Label>City</Label><Input value={biz.city ?? ""} onChange={(e) => setBiz({ ...biz, city: e.target.value })} /></div>
                <div className="space-y-1 sm:col-span-2"><Label>Address</Label><Input value={biz.address ?? ""} onChange={(e) => setBiz({ ...biz, address: e.target.value })} /></div>
                <div className="space-y-1"><Label>Pincode</Label><Input value={biz.pincode ?? ""} onChange={(e) => setBiz({ ...biz, pincode: e.target.value })} /></div>
              </div>
              <div className="flex justify-end">
                <Button type="submit" disabled={busy}>{busy ? "Saving..." : "Save Profile"}</Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}

      {tab === "gst" && (
        <Card>
          <CardHeader>
            <CardTitle className="font-semibold text-[var(--color-foreground)]">
              Active GST Rates
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-xs text-[var(--color-muted-foreground)]">
              Checked rates appear as active choices on new invoices. Unchecked rates (like 12% and 28%) stay selectable under legacy for older documents.
            </p>
            <div className="flex flex-wrap gap-3">
              {GST_RATE_BPS_OPTIONS.map((bps) => {
                const isActive = activeGstRates.includes(bps);
                const isLegacy = legacyGstRates.includes(bps) && !isActive;
                return (
                  <label
                    key={bps}
                    className="inline-flex items-center gap-2 rounded-[6px] border border-[var(--color-border)] px-3 py-2 text-xs cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={isActive}
                      onChange={() => toggleGstSlab(bps)}
                    />
                    <span className="font-medium tabular-nums">{formatBps(bps)}</span>
                    {isLegacy && <Badge variant="neutral">Legacy</Badge>}
                  </label>
                );
              })}
            </div>
            <div>
              <Button size="sm" onClick={() => void saveGstRates()} disabled={busy}>
                {busy ? "Saving..." : "Save GST Rates"}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {tab === "locks" && (
        <Card className="overflow-hidden">
          <CardHeader><CardTitle className="font-semibold text-[var(--color-foreground)]">Period Locking</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            <form onSubmit={addLock} className="flex flex-wrap items-end gap-2">
              <div className="space-y-1"><Label>From</Label><Input type="date" value={lockFrom} onChange={(e) => setLockFrom(e.target.value)} /></div>
              <div className="space-y-1"><Label>To</Label><Input type="date" value={lockTo} onChange={(e) => setLockTo(e.target.value)} /></div>
              <div className="space-y-1 flex-1 min-w-[180px]"><Label>Reason</Label><Input value={lockReason} onChange={(e) => setLockReason(e.target.value)} placeholder="e.g. Q1 GST filed" /></div>
              <Button type="submit" size="sm"><Lock className="h-3.5 w-3.5" /><span>Lock Period</span></Button>
            </form>
          </CardContent>
          <Table>
            <TableHeader><TableRow><TableHead>Range</TableHead><TableHead>Reason</TableHead><TableHead>Status</TableHead><TableHead className="text-right">Action</TableHead></TableRow></TableHeader>
            <TableBody>
              {locks.map((l) => (
                <TableRow key={l.id}>
                  <TableCell>{formatDateDDMMYYYY(l.fromDate)} – {formatDateDDMMYYYY(l.toDate)}</TableCell>
                  <TableCell className="text-xs">{l.reason ?? "—"}</TableCell>
                  <TableCell><Badge variant={l.isLocked === 1 ? "danger" : "neutral"}>{l.isLocked === 1 ? "Locked" : "Unlocked"}</Badge></TableCell>
                  <TableCell className="text-right">
                    {l.isLocked === 1 && (
                      <Button variant="outline" size="sm" onClick={() => void unlock(l.id)}>
                        <Unlock className="h-3.5 w-3.5" /><span>Unlock</span>
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      {tab === "audit" && (
        <Card className="overflow-hidden">
          <Table>
            <TableHeader><TableRow><TableHead>When (IST)</TableHead><TableHead>By</TableHead><TableHead>What Happened</TableHead><TableHead>Record</TableHead><TableHead>Notes</TableHead></TableRow></TableHeader>
            <TableBody>
              {initialLogs.map((log) => (
                <TableRow key={log.id}>
                  <TableCell className="text-xs whitespace-nowrap">{formatAuditTimestampIST(log.createdAt)}</TableCell>
                  <TableCell className="text-xs">{log.actorName}</TableCell>
                  <TableCell><Badge variant="neutral">{formatAuditAction(log.action)}</Badge></TableCell>
                  <TableCell className="text-xs">{formatAuditEntity(log.entityType)}</TableCell>
                  <TableCell className="text-xs text-[var(--color-muted-foreground)]">{log.reason ?? "—"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      {tab === "opening" && (
        <Card>
          <CardHeader><CardTitle className="font-semibold text-[var(--color-foreground)]">Import Opening Balances (CSV)</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            <p className="text-xs text-[var(--color-muted-foreground)]">
              Expected CSV columns: <code className="font-mono">name,amount,side</code> (where side is <code className="font-mono">dr</code> or <code className="font-mono">cr</code>).
            </p>
            <form onSubmit={uploadOpeningCsv} className="space-y-3">
              <div className="space-y-1">
                <Label htmlFor="opening-csv-file">Opening balances CSV file</Label>
                <input id="opening-csv-file" type="file" accept=".csv" onChange={(e) => setCsvFile(e.target.files?.[0] ?? null)} className="text-xs block" />
              </div>
              <Button type="submit" size="sm" disabled={busy || !csvFile}>
                <Upload className="h-3.5 w-3.5" /><span>Import CSV</span>
              </Button>
            </form>
          </CardContent>
        </Card>
      )}

      {tab === "backup" && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Card>
            <CardHeader><CardTitle className="font-semibold text-[var(--color-foreground)]">One-Click Backup (.zip)</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              <p className="text-xs text-[var(--color-muted-foreground)]">
                Downloads a backup ZIP containing your books and all uploaded bills and statements.
              </p>
              {companiesNotInBackup.length > 0 && (
                <p role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
                  The data file of {companiesNotInBackup.join(", ")} is missing from this computer, so this backup will not hold {companiesNotInBackup.length === 1 ? "that company" : "those companies"}. Your other books are backed up as usual. Keep your earlier backups.
                </p>
              )}
              <p className="text-xs text-[var(--color-muted-foreground)]">
                The AI key is left out of every backup. After a restore, enter it again under AI.
              </p>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={protectBackupOn} onChange={(e) => setProtectBackupOn(e.target.checked)} />
                <span>Protect this backup with a password</span>
              </label>
              {protectBackupOn ? (
                <div className="space-y-2">
                  <div className="space-y-1">
                    <Label htmlFor="backup-pw">Password for the backup</Label>
                    <Input id="backup-pw" type="password" autoComplete="new-password" value={backupPw} onChange={(e) => setBackupPw(e.target.value)} />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="backup-pw2">Type it again</Label>
                    <Input id="backup-pw2" type="password" autoComplete="new-password" value={backupPw2} onChange={(e) => setBackupPw2(e.target.value)} />
                  </div>
                  <p className="text-xs text-[var(--color-muted-foreground)]">If this password is lost, the backup cannot be opened by anyone.</p>
                  <Button size="sm" onClick={() => void downloadProtectedBackup()} disabled={backupBusy}>
                    <Download className="h-3.5 w-3.5" /><span>{backupBusy ? "Making the backup…" : "Download protected backup"}</span>
                  </Button>
                </div>
              ) : (
                <a href="/api/backup">
                  <Button size="sm"><Download className="h-3.5 w-3.5" /><span>Download Backup ZIP</span></Button>
                </a>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle className="font-semibold text-[var(--color-foreground)]">Restore from Backup (.zip)</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              <form onSubmit={restoreBackup} className="space-y-3">
                <div className="space-y-1">
                  <Label htmlFor="backup-zip-file">Backup file</Label>
                  <input id="backup-zip-file" type="file" accept=".zip,.locked" onChange={(e) => setBackupFile(e.target.files?.[0] ?? null)} className="text-xs block" />
                </div>
                {backupFile?.name.toLowerCase().endsWith(".locked") && (
                  <div className="space-y-1">
                    <Label htmlFor="restore-pw">Password of this backup</Label>
                    <Input id="restore-pw" type="password" autoComplete="off" value={restorePw} onChange={(e) => setRestorePw(e.target.value)} />
                  </div>
                )}
                <Button type="submit" size="sm" variant="danger" disabled={busy || !backupFile}>
                  Restore Backup
                </Button>
              </form>
            </CardContent>
          </Card>
        </div>
      )}

      {tab === "ai" && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Card>
            <CardHeader>
              <CardTitle className="font-semibold text-[var(--color-foreground)]">
                AI Bill & Statement Reading
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="text-xs text-[var(--color-muted-foreground)]">
                {aiStatus?.configured ? (
                  <>Status: <Badge variant="success">Configured</Badge> ({aiStatus.keyMasked})</>
                ) : (
                  <>Status: <Badge variant="warning">Not configured</Badge></>
                )}
              </div>
              <form onSubmit={saveAiConfig} className="space-y-3">
                <div className="space-y-1">
                  <Label htmlFor="ai-key">API Key (leave blank to keep current)</Label>
                  <Input
                    id="ai-key"
                    type="password"
                    autoComplete="off"
                    value={aiKeyInput}
                    onChange={(e) => setAiKeyInput(e.target.value)}
                    placeholder="Enter Gemini API key"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="ai-model">Model</Label>
                  <Input
                    id="ai-model"
                    value={aiModelInput}
                    onChange={(e) => setAiModelInput(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="ai-limit">Daily document limit</Label>
                  <Input
                    id="ai-limit"
                    type="number"
                    min={0}
                    max={10000}
                    value={aiLimitInput}
                    onChange={(e) => setAiLimitInput(e.target.value)}
                  />
                </div>
                <Button type="submit" size="sm" disabled={busy}>
                  {busy ? "Saving..." : "Save AI Settings"}
                </Button>
              </form>
            </CardContent>
          </Card>

          {isOwner && (
          <Card>
            <CardHeader>
              <CardTitle className="font-semibold text-[var(--color-foreground)]">
                Owner Password &amp; Session
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4 text-xs text-[var(--color-muted-foreground)]">
              <form onSubmit={handleChangePassword} className="space-y-3">
                <div className="space-y-1">
                  <Label htmlFor="cur-pw">Current password</Label>
                  <Input
                    id="cur-pw"
                    type="password"
                    autoComplete="current-password"
                    required
                    value={curPw}
                    onChange={(e) => setCurPw(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="new-pw">New password (min 6 characters)</Label>
                  <Input
                    id="new-pw"
                    type="password"
                    autoComplete="new-password"
                    required
                    minLength={6}
                    value={newPw}
                    onChange={(e) => setNewPw(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="confirm-new-pw">Confirm new password</Label>
                  <Input
                    id="confirm-new-pw"
                    type="password"
                    autoComplete="new-password"
                    required
                    minLength={6}
                    value={confirmNewPw}
                    onChange={(e) => setConfirmNewPw(e.target.value)}
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="submit" size="sm" disabled={busy}>
                    {busy ? "Saving..." : "Change Password"}
                  </Button>
                  <Button type="button" variant="outline" size="sm" onClick={() => void handleSignOut()}>
                    <Lock className="h-3.5 w-3.5" />
                    <span>Sign Out</span>
                  </Button>
                </div>
              </form>
              <p>Changing your password immediately signs out all open sessions.</p>
            </CardContent>
          </Card>
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirmRestoreOpen}
        title="Restore from backup"
        description="Replace your current books and uploaded files with this backup ZIP? A safety copy of your current books is saved first."
        confirmLabel="Restore Backup"
        variant="danger"
        busy={busy}
        onConfirm={() => void executeRestoreBackup()}
        onCancel={() => setConfirmRestoreOpen(false)}
      />
    </div>
  );
}
