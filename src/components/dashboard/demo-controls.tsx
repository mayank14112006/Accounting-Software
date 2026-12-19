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
