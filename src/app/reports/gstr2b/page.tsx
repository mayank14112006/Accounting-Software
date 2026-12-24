import { SwitchedOff } from "@/components/ui/switched-off";
import { notFound } from "next/navigation";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { getGstr2bUpload, matchGstr2b } from "@/lib/services/gstr2b.ts";
import { Gstr2bClient } from "@/components/reports/gstr2b-client";

export const dynamic = "force-dynamic";

export default function Gstr2bPage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  if (!getFeatureSwitches(db, businessId).gst) return <SwitchedOff feature="gst" />;
  const upload = getGstr2bUpload(db, businessId);
  return (
    <Gstr2bClient
      initialUpload={
        upload
          ? { fileName: upload.fileName, uploadedAt: upload.uploadedAt, fromDate: upload.fromDate, toDate: upload.toDate, invoiceCount: upload.invoices.length }
          : null
      }
      initialResult={upload ? matchGstr2b(db, businessId, upload) : null}
    />
  );
}
