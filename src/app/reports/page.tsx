import Link from "next/link";
import {
  BarChart3,
  BookOpen,
  Clock,
  FileCode2,
  FileSpreadsheet,
  Package,
  ReceiptText,
  Scale,
  ShoppingCart,
  TrendingUp,
  Wallet,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { getCurrentFyDatesIST } from "@/lib/accounting/dates.ts";
import { getDb } from "@/db/index.ts";
import { pageActor } from "@/lib/request-context.ts";
import { allows, can, pageRule } from "@/lib/permissions.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";

export const dynamic = "force-dynamic";

const SECTIONS = [
  {
    title: "Books of Accounts",
    items: [
      { key: "day-book", title: "Day Book", desc: "Chronological list of all vouchers", icon: BookOpen },
      { key: "cash-bank", title: "Cash / Bank Book", desc: "Combined inflows, outflows & balances", icon: Wallet },
      { key: "trial-balance", title: "Trial Balance", desc: "Dr/Cr balance check with ledger drill-down", icon: Scale },
    ],
  },
  {
    title: "Financial Statements",
    items: [
      { key: "profit-loss", title: "Profit & Loss", desc: "Direct/indirect income, expenses & net profit", icon: TrendingUp },
      { key: "balance-sheet", title: "Balance Sheet", desc: "Assets vs liabilities, equity & current profit", icon: BarChart3 },
      { key: "cost-centres", title: "Cost Centres", desc: "Income, expense and what is left for each cost centre", icon: TrendingUp },
      { key: "budgets", title: "Budget against Actual", desc: "This year's budgets beside what was actually earned and spent", icon: Scale },
    ],
  },
  {
    title: "Outstanding, Registers & Stock",
    items: [
      { key: "outstanding-receivable", title: "Receivables Aging", desc: "0–30 / 31–60 / 61–90 / 90+ overdue buckets", icon: Clock },
      { key: "outstanding-payable", title: "Payables Aging", desc: "Supplier bills pending & due dates", icon: Clock },
      { key: "builder", title: "Report Builder", desc: "Your own report: choose columns, filters and grouping, compare periods, save it as a view", icon: FileSpreadsheet },
      { key: "sales-register", title: "Sales Register", desc: "Posted sales, BOS & credit notes with GST", icon: ReceiptText },
      { key: "purchase-register", title: "Purchase Register", desc: "Posted purchases & debit notes with ITC", icon: ShoppingCart },
      { key: "stock-summary", title: "Stock Summary", desc: "Weighted-average valuation & low stock", icon: Package },
      { key: "stock-depth", title: "Stock in Detail", desc: "By batch and godown, near expiry, reorder list, slow moving, serial numbers", icon: Package },
      { key: "tracked", title: "Tracked Fields", desc: "Stock by your own fields, numbers in stock with age, lots near expiry, numbers not yet billed", icon: Package },
    ],
  },
  {
    title: "GST & Accountant Exports",
    items: [
      { key: "gst-summary", title: "GST Summary (GSTR-1 / 3B / HSN)", desc: "B2B, B2C, ITC, net payable & HSN table", icon: FileSpreadsheet },
      { key: "gstr2b", title: "GSTR-2B Matching", desc: "Compare purchase bills with what suppliers filed", icon: FileSpreadsheet },
      { key: "gst-returns", title: "GST Return Files", desc: "GSTR-1 and GSTR-3B files for the portal, checked against your books", icon: FileSpreadsheet },
      { key: "tds", title: "TDS and TCS", desc: "Record TDS, and see TDS and TCS by section and party", icon: FileSpreadsheet },
      { key: "edit-log", title: "Edit Log", desc: "Every entry made, changed or cancelled; always on", icon: BookOpen },
    ],
  },
];

export default function ReportsHubPage() {
  const fy = getCurrentFyDatesIST();
  const db = getDb();
  const features = getFeatureSwitches(db, ensureDefaultWorkspace(db).businessId);
  // Stage 8: a person sees only the reports they have access to.
  const actor = pageActor();
  // A switched-off feature takes its reports with it.
  const sections = SECTIONS.map((s) => ({
    ...s,
    items: s.items.filter(
      (i) => allows(pageRule(`/reports/${i.key}`), actor) && (i.key !== "builder" || features.insights) && ((i.key !== "cost-centres" && i.key !== "budgets") || features.costCentres) && ((i.key !== "stock-summary" && i.key !== "stock-depth" && i.key !== "tracked") || features.stock) && ((i.key !== "gst-summary" && i.key !== "gstr2b" && i.key !== "gst-returns") || features.gst) && (i.key !== "tds" || features.tds)
    ),
  })).filter((s) => s.items.length > 0);
  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Reports & Exports</h1>
          <p className="text-sm text-[var(--color-muted-foreground)]">
            Every report supports date filtering, Tally-style drill-down, Excel download, and print-to-PDF.
          </p>
        </div>

        {can(actor, "reportsFinancial") && (
          <a href={`/api/reports/tally-xml/export?format=xml&fromDate=${fy.startDate}&toDate=${fy.endDate}`}>
            <Button variant="outline" size="sm">
              <FileCode2 className="h-3.5 w-3.5" />
              <span>Export Tally XML</span>
            </Button>
          </a>
        )}
      </div>

      {sections.map((section) => (
        <div key={section.title} className="space-y-3">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--color-subtle-foreground)]">
            {section.title}
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {section.items.map((item) => {
              const Icon = item.icon;
              return (
                <Link key={item.key} href={`/reports/${item.key}`} className="block">
                  <Card className="h-full hover:border-[var(--color-primary)] transition-colors">
                    <CardHeader className="pb-1">
                      <div className="flex items-center gap-2">
                        <Icon className="h-4 w-4 text-[var(--color-primary)] shrink-0" />
                        <CardTitle className="text-sm font-semibold text-[var(--color-foreground)]">
                          {item.title}
                        </CardTitle>
                      </div>
                    </CardHeader>
                    <CardContent>
                      <p className="text-xs text-[var(--color-muted-foreground)]">{item.desc}</p>
                    </CardContent>
                  </Card>
                </Link>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}
