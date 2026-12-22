"use client";

import * as React from "react";
import { Link2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";

/** Makes, copies and withdraws the view-only link through which a customer sees their own account. */
export function CustomerLinkControl({ partyId, partyName, initialUrl }: { partyId: string; partyName: string; initialUrl: string | null }) {
  const [url, setUrl] = React.useState(initialUrl);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [note, setNote] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [confirmStop, setConfirmStop] = React.useState(false);

  const post = async (key: string, action: "createLink" | "revokeLink") => {
    setBusy(key);
    setError(null);
    setNote(null);
    try {
      const res = await fetch("/api/collect", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, partyId }) });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "That could not be done. Please try again.");
        return;
      }
      setUrl(data.url);
      setNote(action === "createLink" ? "Link ready. Anyone who has it can see this party's account, so share it only with them." : "The link no longer works.");
    } catch {
      setError("That could not be done. Check that the app is running and try again.");
    } finally {
      setBusy(null);
      setConfirmStop(false);
    }
  };

  const copy = async () => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setNote("Link copied.");
    } catch {
      setNote("Select the link and copy it.");
    }
  };

  return (
    <div className="rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] p-3 space-y-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium inline-flex items-center gap-1.5">
          <Link2 className="h-3.5 w-3.5" />
          View-only link for {partyName}
        </span>
        <span className="flex flex-wrap gap-2">
          {url ? (
            <>
              <Button size="sm" variant="outline" onClick={() => void copy()}>Copy link</Button>
              <Button size="sm" variant="outline" disabled={busy === "new"} onClick={() => void post("new", "createLink")}>
                {busy === "new" ? "Making..." : "Make a new link"}
              </Button>
              <Button size="sm" variant="outline" onClick={() => setConfirmStop(true)}>Stop this link</Button>
            </>
          ) : (
            <Button size="sm" variant="outline" disabled={busy === "new"} onClick={() => void post("new", "createLink")}>
              {busy === "new" ? "Making..." : "Make a link"}
            </Button>
          )}
        </span>
      </div>
      {url ? (
        <input readOnly aria-label="View-only link" value={url} onFocus={(e) => e.currentTarget.select()} className="w-full rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface-muted)] px-2 py-1.5 font-mono text-[11px]" />
      ) : (
        <p className="text-[var(--color-muted-foreground)]">
          With a link, this party can open a page that shows only their own balance, open bills and recent entries. They cannot change anything.
        </p>
      )}
      {url && (
        <p className="text-[var(--color-muted-foreground)]">
          The link opens only where this app can be reached. If the app runs on this computer alone, the customer can open it only on the same network.
        </p>
      )}
      {note && <p role="status" className="text-[var(--color-success)]">{note}</p>}
      {error && <p role="alert" className="text-[var(--color-danger)]">{error}</p>}
      <ConfirmDialog
        open={confirmStop}
        title="Stop this link?"
        description={`${partyName} will no longer be able to open their account with the link they have.`}
        confirmLabel="Stop the link"
        variant="danger"
        busy={busy === "stop"}
        onConfirm={() => void post("stop", "revokeLink")}
        onCancel={() => setConfirmStop(false)}
      />
    </div>
  );
}
