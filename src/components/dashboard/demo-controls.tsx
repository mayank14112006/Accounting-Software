"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { en } from "@/lib/i18n/en";

export function DemoControls({ hasDemo }: { hasDemo: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);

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

  const handleClear = async () => {
    if (!window.confirm(en.demo.confirmClear)) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch("/api/demo", { method: "DELETE" });
      const data = await res.json();
      if (!res.ok) {
        const msg: string = data.error ?? "Could not clear demo data.";
        if (
          res.status === 409 &&
          window.confirm(`${msg}\n\nClick OK to remove those entries along with the demo data.`)
        ) {
          const res2 = await fetch("/api/demo?includeUserEntries=true", { method: "DELETE" });
          const data2 = await res2.json();
          setMessage(res2.ok ? (data2.message ?? "Cleared.") : (data2.error ?? "Could not clear data."));
          router.refresh();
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
        <Button variant="outline" size="sm" onClick={handleClear} disabled={busy}>
          {busy ? en.demo.loading : en.demo.clear}
        </Button>
      )}
      {message && (
        <span className="text-xs text-[var(--color-muted-foreground)]">{message}</span>
      )}
    </div>
  );
}
