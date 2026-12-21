"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { en } from "@/lib/i18n/en";

export function DemoControls({ hasDemo }: { hasDemo: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);
  const [confirmClearOpen, setConfirmClearOpen] = React.useState(false);
  const [confirmForceMessage, setConfirmForceMessage] = React.useState<string | null>(null);

  const handleLoad = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch("/api/demo", { method: "POST" });
      const data = await res.json();
      setMessage(data.message ?? null);
      router.refresh();
    } finally {
      setBusy(false);
    }
  };

  const executeClear = async (includeUserEntries: boolean) => {
    setBusy(true);
    setMessage(null);
    setConfirmClearOpen(false);
    setConfirmForceMessage(null);
    try {
      const url = includeUserEntries ? "/api/demo?includeUserEntries=true" : "/api/demo";
      const res = await fetch(url, { method: "DELETE" });
      const data = await res.json();
      if (!res.ok) {
        const msg: string = data.error ?? "Could not clear demo data.";
        if (res.status === 409 && !includeUserEntries) {
          setConfirmForceMessage(
            `${msg}\n\nRemove those entries along with the demo data?`
          );
          return;
        }
        setMessage(msg);
        return;
      }
      setMessage(data.message ?? null);
      router.refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      {!hasDemo ? (
        <Button variant="secondary" size="sm" onClick={handleLoad} disabled={busy}>
          {busy ? en.demo.loading : en.demo.load}
        </Button>
      ) : (
        <Button variant="outline" size="sm" onClick={() => setConfirmClearOpen(true)} disabled={busy}>
          {busy ? en.demo.loading : en.demo.clear}
        </Button>
      )}
      {message && (
        <span className="text-xs text-[var(--color-muted-foreground)]">{message}</span>
      )}

      <ConfirmDialog
        open={confirmClearOpen}
        title="Clear demo data"
        description={en.demo.confirmClear}
        confirmLabel="Clear demo data"
        variant="danger"
        busy={busy}
        onConfirm={() => void executeClear(false)}
        onCancel={() => setConfirmClearOpen(false)}
      />

      <ConfirmDialog
        open={Boolean(confirmForceMessage)}
        title="Remove linked entries too?"
        description={confirmForceMessage ?? ""}
        confirmLabel="Remove all and clear"
        variant="danger"
        busy={busy}
        onConfirm={() => void executeClear(true)}
        onCancel={() => setConfirmForceMessage(null)}
      />
    </div>
  );
}
