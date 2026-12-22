"use client";

import * as React from "react";
import { Share2 } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * Shares a bill or statement as a PDF file. On a phone the share sheet opens with the PDF
 * attached (WhatsApp, email and so on). On a computer the PDF is downloaded and links open
 * WhatsApp or the email program with the message ready, for the user to attach the file.
 */
export function SharePdfButton({
  pdfUrl,
  fileName,
  label = "Share PDF",
  message,
  phone,
  email,
  subject,
}: {
  pdfUrl: string;
  fileName: string;
  label?: string;
  message: string;
  phone?: string | null;
  email?: string | null;
  subject: string;
}) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [downloaded, setDownloaded] = React.useState(false);

  const digits = (phone ?? "").replace(/\D/g, "");
  const waNumber = digits.length === 10 ? `91${digits}` : digits.length > 10 ? digits : "";
  const waUrl = `https://wa.me/${waNumber}?text=${encodeURIComponent(message)}`;
  const mailUrl = `mailto:${email ?? ""}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(message)}`;

  const share = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(pdfUrl, { cache: "no-store" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data.error ?? "The PDF could not be made. Please try again.");
        return;
      }
      const blob = await res.blob();
      const file = new File([blob], fileName, { type: "application/pdf" });
      if (typeof navigator.canShare === "function" && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({ files: [file], title: subject, text: message });
          return;
        } catch (e) {
          // The user closed the share sheet: nothing more to do.
          if (e instanceof DOMException && e.name === "AbortError") return;
        }
      }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(a.href);
      setDownloaded(true);
    } catch {
      setError("The PDF could not be made. Check that the app is running and try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button variant="outline" size="sm" disabled={busy} onClick={() => void share()}>
        <Share2 className="h-3.5 w-3.5" />
        <span>{busy ? "Making PDF..." : label}</span>
      </Button>
      {error && (
        <div role="alert" className="basis-full rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
          {error}
        </div>
      )}
      {downloaded && (
        <div role="status" className="basis-full rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface-muted)] px-3 py-2 text-xs flex flex-wrap items-center gap-2">
          <span>The PDF is in your downloads as {fileName}. Attach it to your message:</span>
          <a href={waUrl} target="_blank" rel="noopener noreferrer" className="text-[var(--color-primary)] underline">
            Open WhatsApp
          </a>
          <a href={mailUrl} className="text-[var(--color-primary)] underline">
            Open email
          </a>
          <button type="button" className="ml-auto text-[var(--color-muted-foreground)]" onClick={() => setDownloaded(false)}>
            Close
          </button>
        </div>
      )}
    </>
  );
}
