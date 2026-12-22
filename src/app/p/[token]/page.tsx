import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { findCompanyDbByCustomerToken } from "@/lib/companies.ts";
import { getTodayIST } from "@/lib/accounting/dates.ts";
import { formatDateDDMMYYYY, formatINR } from "@/lib/accounting/money.ts";
import { generateQrMatrix, qrMatrixToSvgPath } from "@/lib/print/upi-qr.ts";
import { getCustomerView } from "@/lib/services/collect.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { sqliteOf } from "@/db/index.ts";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Your account", robots: { index: false, follow: false } };

/** What a customer sees through their view-only link: their own account and nothing else. */
export default async function CustomerViewPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  // The link itself says which company it belongs to; nothing else about the visitor is trusted.
  const db = findCompanyDbByCustomerToken(token);
  if (!db) notFound();
  const today = getTodayIST();
  const view = getCustomerView(db, token, today);
  if (!view) notFound();
  // The page is switched off together with the feature.
  const owner = sqliteOf(db).prepare("SELECT business_id AS b FROM customer_links WHERE token = ?").get(token) as { b: string } | undefined;
  if (!owner || !getFeatureSwitches(db, owner.b).gettingPaid) notFound();

  const qrMatrix = view.upiUri ? generateQrMatrix(view.upiUri) : null;
  const overdue = view.openBills.filter((b) => b.overdueDays > 0).reduce((s, b) => s + b.pendingPaise, 0);

  return (
    <main className="mx-auto max-w-3xl p-4 sm:p-8 space-y-5 text-sm text-[#0f172a]">
      <header className="border-b border-slate-200 pb-3">
        <div className="text-lg font-semibold">{view.businessName}</div>
        <div className="text-slate-600">Account of {view.partyName} · as on {formatDateDDMMYYYY(today)}</div>
      </header>

      <section className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="rounded-lg border border-slate-200 p-4">
          <div className="text-xs text-slate-500">{view.balancePaise >= 0 ? "You have to pay" : "We owe you"}</div>
          <div className="text-2xl font-semibold tabular-nums">{formatINR(Math.abs(view.balancePaise))}</div>
          {overdue > 0 && <div className="text-xs text-red-700 mt-1">{formatINR(overdue)} of this is past its due date.</div>}
        </div>
        {view.upiUri && (
          <div className="rounded-lg border border-slate-200 p-4 flex items-center gap-4">
            {qrMatrix && (
              <svg viewBox={`-2 -2 ${qrMatrix.length + 4} ${qrMatrix.length + 4}`} className="h-24 w-24 shrink-0 bg-white" shapeRendering="crispEdges" role="img" aria-label="UPI payment code">
                <path d={qrMatrixToSvgPath(qrMatrix)} fill="#000" />
              </svg>
            )}
            <div className="space-y-1">
              <div className="font-medium">Pay by UPI</div>
              <div className="text-xs text-slate-600">UPI ID: {view.upiId}</div>
              <a href={view.upiUri} className="inline-block rounded-md bg-[#0f5c6e] px-3 py-1.5 text-xs font-medium text-white">
                Pay {formatINR(view.balancePaise)}
              </a>
              <div className="text-[11px] text-slate-500">The button works on a phone with a UPI app.</div>
            </div>
          </div>
        )}
      </section>

      <section>
        <h2 className="font-semibold mb-2">Bills still open</h2>
        <div className="overflow-x-auto rounded-lg border border-slate-200">
          <table className="w-full border-collapse text-xs">
            <thead className="bg-slate-50 text-left">
              <tr>
                <th className="p-2">Bill</th>
                <th className="p-2">Date</th>
                <th className="p-2">Due</th>
                <th className="p-2 text-right">To pay (₹)</th>
              </tr>
            </thead>
            <tbody>
              {view.openBills.length === 0 ? (
                <tr><td colSpan={4} className="p-4 text-center text-slate-500">No bills are open.</td></tr>
              ) : (
                view.openBills.map((b) => (
                  <tr key={`${b.refNumber}-${b.refDate}`} className="border-t border-slate-100">
                    <td className="p-2 font-mono">{b.refNumber}</td>
                    <td className="p-2">{formatDateDDMMYYYY(b.refDate)}</td>
                    <td className="p-2">
                      {formatDateDDMMYYYY(b.dueDate)}
                      {b.overdueDays > 0 && <span className="ml-2 text-red-700">overdue by {b.overdueDays} days</span>}
                    </td>
                    <td className="p-2 text-right tabular-nums font-medium">{formatINR(b.pendingPaise, { showSymbol: false })}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2 className="font-semibold mb-2">Recent entries</h2>
        <div className="overflow-x-auto rounded-lg border border-slate-200">
          <table className="w-full border-collapse text-xs">
            <thead className="bg-slate-50 text-left">
              <tr>
                <th className="p-2">Date</th>
                <th className="p-2">Number</th>
                <th className="p-2">Details</th>
                <th className="p-2 text-right">Billed (₹)</th>
                <th className="p-2 text-right">Received (₹)</th>
              </tr>
            </thead>
            <tbody>
              {view.entries.length === 0 ? (
                <tr><td colSpan={5} className="p-4 text-center text-slate-500">No entries yet.</td></tr>
              ) : (
                view.entries.map((e, i) => (
                  <tr key={i} className="border-t border-slate-100">
                    <td className="p-2 whitespace-nowrap">{formatDateDDMMYYYY(e.date)}</td>
                    <td className="p-2 font-mono">{e.voucherNumber}</td>
                    <td className="p-2 text-slate-600">{e.narration}</td>
                    <td className="p-2 text-right tabular-nums">{e.debitPaise > 0 ? formatINR(e.debitPaise, { showSymbol: false }) : ""}</td>
                    <td className="p-2 text-right tabular-nums">{e.creditPaise > 0 ? formatINR(e.creditPaise, { showSymbol: false }) : ""}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        <p className="mt-1 text-[11px] text-slate-500">The latest 50 entries are shown.</p>
      </section>

      <footer className="border-t border-slate-200 pt-3 text-xs text-slate-500">
        This page is for viewing only. For any question, contact {view.businessName}
        {view.businessPhone ? ` on ${view.businessPhone}` : ""}.
      </footer>
    </main>
  );
}
