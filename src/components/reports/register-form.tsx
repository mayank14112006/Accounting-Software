"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** Enters numbers in the register of an "issue, then use" field: one on each line, or pasted from a sheet. */
export function RegisterForm({ fieldKey, label, today }: { fieldKey: string; label: string; today: string }) {
  const router = useRouter();
  const [values, setValues] = React.useState("");
  const [date, setDate] = React.useState(today);
  const [note, setNote] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<{ text: string; ok: boolean } | null>(null);
  const count = new Set(values.split(/[,;\n\t]+/).map((s) => s.trim()).filter(Boolean)).size;
  const add = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/tracked", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "issue", fieldKey, values, date, note: note.trim() || null }) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMsg({ text: j.error ?? "That could not be saved. Please try again.", ok: false });
        return;
      }
      setMsg({ text: `${j.added} added to the register.`, ok: true });
      setValues("");
      setNote("");
      router.refresh();
    } catch {
      setMsg({ text: "That could not be saved. Check that the app is running and try again.", ok: false });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="no-print space-y-2 rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] p-3">
      <div className="text-sm font-medium">Enter {label} in the register</div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_auto_1fr_auto] sm:items-end">
        <div className="space-y-1">
          <Label htmlFor="reg-values">{label}{count > 0 ? ` (${count})` : ""}</Label>
          <textarea id="reg-values" rows={2} className="w-full rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1.5 font-mono text-xs" placeholder="One on each line, or paste a column from Excel" value={values} onChange={(e) => setValues(e.target.value)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="reg-date">Date</Label>
          <Input id="reg-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="reg-note">Note (optional)</Label>
          <Input id="reg-note" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
        </div>
        <Button size="sm" onClick={() => void add()} disabled={busy || count === 0}>{busy ? "Adding…" : "Add to register"}</Button>
      </div>
      {msg && <div role={msg.ok ? "status" : "alert"} className={`text-xs ${msg.ok ? "text-[var(--color-success)]" : "text-[var(--color-danger)]"}`}>{msg.text}</div>}
    </div>
  );
}
