import { SwitchedOff } from "@/components/ui/switched-off";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, Download } from "lucide-react";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getTodayIST } from "@/lib/accounting/dates.ts";
import { formatINR } from "@/lib/accounting/money.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { buildGstr1, buildGstr3b, getGstReturnChecks, totalTax, type TaxTotals } from "@/lib/compliance/gst-returns.ts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export const dynamic = "force-dynamic";

const money = (p: number) => formatINR(p, { showSymbol: false });

function TaxRow({ label, t, count }: { label: string; t: TaxTotals; count?: number }) {
  return (
    <TableRow>
      <TableCell className="font-medium">{label}</TableCell>
      <TableCell className="tabular-nums-money">{count ?? ""}</TableCell>
      <TableCell className="tabular-nums-money">{money(t.taxablePaise)}</TableCell>
      <TableCell className="tabular-nums-money">{money(t.cgstPaise)}</TableCell>
      <TableCell className="tabular-nums-money">{money(t.sgstPaise)}</TableCell>
      <TableCell className="tabular-nums-money">{money(t.igstPaise)}</TableCell>
      <TableCell className="tabular-nums-money font-medium">{money(totalTax(t))}</TableCell>
    </TableRow>
  );
}

export default async function GstReturnsPage({ searchParams }: { searchParams: Promise<{ period?: string }> }) {
  const sp = await searchParams;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  if (!getFeatureSwitches(db, businessId).gst) return <SwitchedOff feature="gst" />;
  const period = /^\d{4}-(0[1-9]|1[0-2])$/.test(sp.period ?? "") ? sp.period! : getTodayIST().slice(0, 7);
  const g1 = buildGstr1(db, businessId, period).summary;
  const g3 = buildGstr3b(db, businessId, period).summary;
  const checks = getGstReturnChecks(db, businessId, period);
  const head = (
    <TableHeader>
      <TableRow>
        <TableHead>Part of the return</TableHead>
        <TableHead className="text-right">Bills</TableHead>
        <TableHead className="text-right">Taxable (₹)</TableHead>
        <TableHead className="text-right">CGST</TableHead>
        <TableHead className="text-right">SGST</TableHead>
        <TableHead className="text-right">IGST</TableHead>
        <TableHead className="text-right">Total tax</TableHead>
      </TableRow>
    </TableHeader>
  );
  const check = (label: string, a: number, b: number, bLabel: string) => (
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs border-b border-[var(--color-border)] py-1.5 last:border-0">
      <span>{label}</span>
      <span className="flex items-center gap-2 tabular-nums-money">
        <span>{formatINR(a)}</span>
        <span className="text-[var(--color-muted-foreground)]">{bLabel}: {formatINR(b)}</span>
        <Badge variant={a === b ? "success" : "danger"}>{a === b ? "Agrees" : `Differs by ${formatINR(Math.abs(a - b))}`}</Badge>
      </span>
    </div>
  );

  return (
    <div className="space-y-4">
      <div>
        <Link href="/reports" className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Reports</span>
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">GST return files</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          GSTR-1 and GSTR-3B for one month, as files to upload on the GST portal. Check each file in the portal&apos;s own offline tool before you file; this app does not send anything to the government.
        </p>
      </div>

      <form method="GET" className="flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <label className="text-xs text-[var(--color-muted-foreground)]" htmlFor="gr-period">Month</label>
          <Input id="gr-period" name="period" type="month" defaultValue={period} className="w-44" />
        </div>
        <Button type="submit" variant="outline" size="sm">Show</Button>
      </form>

      <Card>
        <CardHeader>
          <CardTitle className="text-[var(--color-foreground)] font-semibold">Do the returns agree with your books?</CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-0">
          {check("GSTR-1 value of supplies", checks.gstr1TaxablePaise, checks.salesRegister.taxablePaise, "Sales register")}
          {check("GSTR-1 tax", checks.gstr1TaxPaise, checks.salesRegister.taxPaise, "Sales register")}
          {check("GSTR-3B tax payable", checks.gstr3bOutputTaxPaise, checks.outputLedgerPaise, "GST output ledgers")}
          {check("GSTR-3B input tax credit", checks.gstr3bInputTaxPaise, checks.inputLedgerPaise, "GST input ledgers")}
          {check("Purchase register tax", checks.purchaseRegister.taxPaise, checks.gstr3bInputTaxPaise, "GSTR-3B input tax credit")}
        </CardContent>
      </Card>

      <Card className="overflow-hidden">
        <CardHeader className="flex-row items-center justify-between gap-2">
          <CardTitle className="text-[var(--color-foreground)] font-semibold">GSTR-1: outward supplies</CardTitle>
          <a href={`/api/compliance?file=gstr1&period=${period}`}>
            <Button size="sm">
              <Download className="h-3.5 w-3.5" />
              <span>Download GSTR-1 file</span>
            </Button>
          </a>
        </CardHeader>
        <Table>
          {head}
          <TableBody>
            <TaxRow label="Invoices to registered buyers" t={g1.b2b} count={g1.b2b.count} />
            <TaxRow label="Large invoices to unregistered buyers in other states" t={g1.b2cl} count={g1.b2cl.count} />
            <TaxRow label="Other sales to unregistered buyers (net of their credit notes)" t={g1.b2cs} />
            <TaxRow label="Credit notes to registered buyers" t={g1.creditNotesRegistered} count={g1.creditNotesRegistered.count} />
            <TaxRow label="Credit notes to unregistered buyers (large, other states)" t={g1.creditNotesUnregistered} count={g1.creditNotesUnregistered.count} />
            <TaxRow label="Taxable supplies for the month, net" t={g1.netTaxable} />
            <TableRow>
              <TableCell className="font-medium" colSpan={2}>Nil-rated, exempt and outside GST</TableCell>
              <TableCell className="tabular-nums-money">{money(g1.nilExemptNonGst.nilPaise + g1.nilExemptNonGst.exemptPaise + g1.nilExemptNonGst.nonGstPaise)}</TableCell>
              <TableCell colSpan={4}></TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </Card>

      <Card className="overflow-hidden">
        <CardHeader className="flex-row items-center justify-between gap-2">
          <CardTitle className="text-[var(--color-foreground)] font-semibold">GSTR-3B: monthly summary</CardTitle>
          <a href={`/api/compliance?file=gstr3b&period=${period}`}>
            <Button size="sm">
              <Download className="h-3.5 w-3.5" />
              <span>Download GSTR-3B file</span>
            </Button>
          </a>
        </CardHeader>
        <Table>
          {head}
          <TableBody>
            <TaxRow label="3.1(a) Outward taxable supplies" t={g3.outwardTaxable} />
            <TaxRow label="3.1(d) Inward supplies under reverse charge" t={g3.inwardReverseCharge} />
            <TaxRow label="Tax payable before credit" t={g3.outputTax} />
            <TaxRow label="4(A) Input tax credit" t={g3.inputTaxCredit} />
            <TableRow>
              <TableCell className="font-medium" colSpan={2}>3.1(c) Nil-rated and exempt supplies</TableCell>
              <TableCell className="tabular-nums-money">{money(g3.outwardNilExemptPaise)}</TableCell>
              <TableCell colSpan={4}></TableCell>
            </TableRow>
            <TableRow>
              <TableCell className="font-medium" colSpan={2}>3.1(e) Supplies outside GST</TableCell>
              <TableCell className="tabular-nums-money">{money(g3.outwardNonGstPaise)}</TableCell>
              <TableCell colSpan={4}></TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </Card>
    </div>
  );
}
