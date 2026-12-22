"use client";

import * as React from "react";
import { FileDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";

/** Downloads a file made by the app, or shows why it could not be made. */
async function download(url: string): Promise<string | null> {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    return data.error ?? "The file could not be made. Please try again.";
  }
  const blob = await res.blob();
  const name = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1] ?? "file.json";
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(a.href);
  return null;
}

/** e-invoice and e-way bill files for one sales bill, for the user to upload on the government portals. */
export function GovernmentFiles({ voucherId, voucherType }: { voucherId: string; voucherType: string }) {
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [ewayOpen, setEwayOpen] = React.useState(false);
  const [eway, setEway] = React.useState({ distanceKm: "", transMode: "1", vehicleNo: "", transporterName: "", transporterId: "" });

  const run = async (key: string, url: string) => {
    setBusy(key);
    setError(null);
    try {
      const problem = await download(url);
      if (problem) setError(problem);
      else if (key === "eway") setEwayOpen(false);
    } catch {
      setError("The file could not be made. Check that the app is running and try again.");
    } finally {
      setBusy(null);
    }
  };

  const ewayUrl = () => {
    const qs = new URLSearchParams({ file: "eway", voucherId, distanceKm: eway.distanceKm || "0", transMode: eway.transMode });
    if (eway.vehicleNo.trim()) qs.set("vehicleNo", eway.vehicleNo.trim());
    if (eway.transporterName.trim()) qs.set("transporterName", eway.transporterName.trim());
    if (eway.transporterId.trim()) qs.set("transporterId", eway.transporterId.trim());
    return `/api/compliance?${qs.toString()}`;
  };

  return (
    <>
      <Button variant="outline" size="sm" disabled={busy === "einvoice"} onClick={() => void run("einvoice", `/api/compliance?file=einvoice&voucherId=${voucherId}`)}>
        <FileDown className="h-3.5 w-3.5" />
        <span>{busy === "einvoice" ? "Making..." : "e-invoice file"}</span>
      </Button>
      {voucherType === "sales" && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            setError(null);
            setEwayOpen(true);
          }}
        >
          <FileDown className="h-3.5 w-3.5" />
          <span>e-way bill file</span>
        </Button>
      )}
      {error && !ewayOpen && (
        <div role="alert" className="basis-full rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
          {error}
        </div>
      )}

      {ewayOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label="e-way bill file">
          <div className="w-full max-w-md rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] p-5 space-y-3">
            <h2 className="text-base font-semibold">e-way bill file</h2>
            <p className="text-xs text-[var(--color-muted-foreground)]">
              Enter how the goods are travelling. The file is for you to upload on the e-way bill portal; nothing is sent from here.
            </p>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label htmlFor="ew-km">Distance (km)</Label>
                <Input id="ew-km" inputMode="numeric" className="tabular-nums-money" value={eway.distanceKm} onChange={(e) => setEway({ ...eway, distanceKm: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="ew-mode">Going by</Label>
                <Select id="ew-mode" value={eway.transMode} onChange={(e) => setEway({ ...eway, transMode: e.target.value })}>
                  <option value="1">Road</option>
                  <option value="2">Rail</option>
                  <option value="3">Air</option>
                  <option value="4">Ship</option>
                </Select>
              </div>
              <div className="space-y-1 col-span-2">
                <Label htmlFor="ew-veh">Vehicle number</Label>
                <Input id="ew-veh" className="font-mono" placeholder="DL01AB1234" value={eway.vehicleNo} onChange={(e) => setEway({ ...eway, vehicleNo: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="ew-tn">Transporter name</Label>
                <Input id="ew-tn" value={eway.transporterName} onChange={(e) => setEway({ ...eway, transporterName: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="ew-tid">Transporter ID or GSTIN</Label>
                <Input id="ew-tid" className="font-mono" value={eway.transporterId} onChange={(e) => setEway({ ...eway, transporterId: e.target.value })} />
              </div>
            </div>
            {error && (
              <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
                {error}
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2 border-t border-[var(--color-border)]">
              <Button variant="outline" size="sm" onClick={() => setEwayOpen(false)}>
                Cancel
              </Button>
              <Button size="sm" disabled={busy === "eway"} onClick={() => void run("eway", ewayUrl())}>
                {busy === "eway" ? "Making..." : "Download file"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
