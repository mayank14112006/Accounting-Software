"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { INDIAN_STATES } from "@/lib/constants/gst";

export function OnboardingClient({
  initialName,
  initialStateCode,
}: {
  initialName: string;
  initialStateCode: string;
}) {
  const router = useRouter();
  const [step, setStep] = React.useState<1 | 2 | 3>(1);
  const [name, setName] = React.useState(initialName);
  const [gstin, setGstin] = React.useState("");
  const [stateCode, setStateCode] = React.useState(initialStateCode);
  const [regType, setRegType] = React.useState<"regular" | "composition" | "unregistered">("regular");
  const [bankName, setBankName] = React.useState("");
  const [acctNo, setAcctNo] = React.useState("");
  const [ifsc, setIfsc] = React.useState("");
  const [upiId, setUpiId] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const saveStep1 = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          gstin: gstin.trim() || null,
          stateCode,
          gstRegistrationType: regType,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Invalid business details");
        return;
      }
      setStep(2);
    } finally {
      setBusy(false);
    }
  };

  const saveStep2 = async () => {
    setBusy(true);
    setError(null);
    try {
      if (bankName.trim()) {
        await fetch("/api/bank-accounts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            bankName: bankName.trim(),
            accountNumber: acctNo.trim() || null,
            ifsc: ifsc.trim().toUpperCase() || null,
          }),
        });
      }
      if (upiId.trim() || bankName.trim()) {
        await fetch("/api/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            bankName: bankName.trim() || null,
            bankAccountNo: acctNo.trim() || null,
            bankIfsc: ifsc.trim().toUpperCase() || null,
            upiId: upiId.trim() || null,
          }),
        });
      }
      setStep(3);
    } finally {
      setBusy(false);
    }
  };

  const finish = async (withDemo: boolean) => {
    setBusy(true);
    try {
      if (withDemo) {
        await fetch("/api/demo", { method: "POST" });
      }
      router.push("/");
      router.refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="max-w-xl mx-auto space-y-5 py-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Setup Wizard</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          Get your local books ready in 3 quick steps.
        </p>
      </div>

      <div className="flex items-center gap-2 text-xs">
        {[1, 2, 3].map((n) => (
          <span
            key={n}
            className={`px-2.5 py-1 rounded-[6px] border ${
              step === n
                ? "border-[var(--color-primary)] bg-[var(--color-primary-soft)] text-[var(--color-primary)] font-semibold"
                : step > n
                  ? "border-[#bbf7d0] bg-[var(--color-success-soft)] text-[var(--color-success)]"
                  : "border-[var(--color-border)] text-[var(--color-subtle-foreground)]"
            }`}
          >
            Step {n}
          </span>
        ))}
      </div>

      {error && (
        <div className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
          {error}
        </div>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="font-semibold text-[var(--color-foreground)]">
            {step === 1
              ? "1. Business & GST Details"
              : step === 2
                ? "2. Bank Account & UPI (Optional)"
                : "3. Ready to Start"}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {step === 1 && (
            <>
              <div className="space-y-1">
                <Label>Business Name</Label>
                <Input value={name} onChange={(e) => setName(e.target.value)} required />
              </div>
              <div className="space-y-1">
                <Label>GSTIN (optional, checksum validated)</Label>
                <Input maxLength={15} value={gstin} onChange={(e) => setGstin(e.target.value.toUpperCase())} />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label>State</Label>
                  <Select value={stateCode} onChange={(e) => setStateCode(e.target.value)}>
                    {INDIAN_STATES.map((s) => (
                      <option key={s.code} value={s.code}>{s.code} - {s.name}</option>
                    ))}
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label>GST Type</Label>
                  <Select value={regType} onChange={(e) => setRegType(e.target.value as typeof regType)}>
                    <option value="regular">Regular</option>
                    <option value="composition">Composition</option>
                    <option value="unregistered">Unregistered</option>
                  </Select>
                </div>
              </div>
              <div className="flex justify-end">
                <Button onClick={() => void saveStep1()} disabled={busy || !name.trim()}>
                  Continue
                </Button>
              </div>
            </>
          )}

          {step === 2 && (
            <>
              <div className="space-y-1"><Label>Bank Name</Label><Input placeholder="e.g. HDFC Bank" value={bankName} onChange={(e) => setBankName(e.target.value)} /></div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1"><Label>Account Number</Label><Input value={acctNo} onChange={(e) => setAcctNo(e.target.value)} /></div>
                <div className="space-y-1"><Label>IFSC Code</Label><Input value={ifsc} onChange={(e) => setIfsc(e.target.value.toUpperCase())} /></div>
              </div>
              <div className="space-y-1"><Label>UPI ID (for invoice QR)</Label><Input placeholder="business@bank" value={upiId} onChange={(e) => setUpiId(e.target.value)} /></div>
              <div className="flex justify-between">
                <Button variant="ghost" onClick={() => setStep(1)}>Back</Button>
                <Button onClick={() => void saveStep2()} disabled={busy}>Continue</Button>
              </div>
            </>
          )}

          {step === 3 && (
            <div className="space-y-4">
              <div className="flex items-center gap-2 text-sm text-[var(--color-success)]">
                <CheckCircle2 className="h-5 w-5" />
                <span>Your Tally-style Chart of Accounts and SQLite ledger are ready.</span>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button onClick={() => void finish(false)} disabled={busy}>
                  Start with clean books
                </Button>
                <Button variant="outline" onClick={() => void finish(true)} disabled={busy}>
                  Load demo data & explore
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
