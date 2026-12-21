"use client";

import * as React from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight } from "lucide-react";
import { formatINR } from "@/lib/accounting/money";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

export interface StatementRow {
  accountId: string;
  accountCode: string;
  accountName: string;
  groupCode: string;
  groupName: string;
  nature: string;
  isPartyLedger?: boolean;
  debitPaise: number;
  creditPaise: number;
}

const COLLAPSIBLE_PARTY_GROUPS = new Set([
  "SUNDRY_DEBTORS",
  "SUNDRY_CREDITORS",
  "ADVANCES_TO_SUPPLIERS",
]);

interface GroupedTrialBalanceTableProps {
  rows: StatementRow[];
  totalDebitPaise: number;
  totalCreditPaise: number;
  fromDate: string;
  toDate: string;
}

export function GroupedTrialBalanceTable({
  rows,
  totalDebitPaise,
  totalCreditPaise,
  fromDate,
  toDate,
}: GroupedTrialBalanceTableProps) {
  const [expanded, setExpanded] = React.useState<Set<string>>(new Set());

  const toggle = (key: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  // Group Sundry Debtors & Sundry Creditors into single expandable rows
  const items: Array<
    | { kind: "single"; row: StatementRow }
    | { kind: "group"; groupCode: string; groupName: string; debitPaise: number; creditPaise: number; children: StatementRow[] }
  > = [];
  const groupIdx = new Map<string, number>();

  for (const r of rows) {
    if (COLLAPSIBLE_PARTY_GROUPS.has(r.groupCode)) {
      const existingIdx = groupIdx.get(r.groupCode);
      if (existingIdx !== undefined) {
        const g = items[existingIdx] as {
          kind: "group";
          groupCode: string;
          groupName: string;
          debitPaise: number;
          creditPaise: number;
          children: StatementRow[];
        };
        g.debitPaise += r.debitPaise;
        g.creditPaise += r.creditPaise;
        g.children.push(r);
      } else {
        groupIdx.set(r.groupCode, items.length);
        items.push({
          kind: "group",
          groupCode: r.groupCode,
          groupName: r.groupName,
          debitPaise: r.debitPaise,
          creditPaise: r.creditPaise,
          children: [r],
        });
      }
    } else {
      items.push({ kind: "single", row: r });
    }
  }

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Group</TableHead>
          <TableHead>Ledger (click to drill down)</TableHead>
          <TableHead className="text-right">Debit (₹)</TableHead>
          <TableHead className="text-right">Credit (₹)</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {items.map((item) => {
          if (item.kind === "single") {
            const r = item.row;
            return (
              <TableRow key={r.accountId}>
                <TableCell className="text-xs text-[var(--color-muted-foreground)]">{r.groupName}</TableCell>
                <TableCell>
                  <Link href={`/reports/ledger/${r.accountId}?fromDate=${fromDate}&toDate=${toDate}`} className="font-medium hover:text-[var(--color-primary)]">
                    {r.accountName}
                  </Link>
                </TableCell>
                <TableCell className="tabular-nums-money">{r.debitPaise > 0 ? formatINR(r.debitPaise, { showSymbol: false }) : ""}</TableCell>
                <TableCell className="tabular-nums-money">{r.creditPaise > 0 ? formatINR(r.creditPaise, { showSymbol: false }) : ""}</TableCell>
              </TableRow>
            );
          }
          const isOpen = expanded.has(item.groupCode);
          return (
            <React.Fragment key={item.groupCode}>
              <TableRow
                className="cursor-pointer bg-[var(--color-surface-muted)]/30 hover:bg-[var(--color-surface-muted)]/60"
                onClick={() => toggle(item.groupCode)}
              >
                <TableCell className="text-xs text-[var(--color-muted-foreground)]">
                  <span className="inline-flex items-center gap-1">
                    {isOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                    <span>{item.children.length} ledgers</span>
                  </span>
                </TableCell>
                <TableCell className="font-semibold">{item.groupName}</TableCell>
                <TableCell className="tabular-nums-money font-semibold">{item.debitPaise > 0 ? formatINR(item.debitPaise, { showSymbol: false }) : ""}</TableCell>
                <TableCell className="tabular-nums-money font-semibold">{item.creditPaise > 0 ? formatINR(item.creditPaise, { showSymbol: false }) : ""}</TableCell>
              </TableRow>
              {isOpen &&
                item.children.map((child) => (
                  <TableRow key={child.accountId}>
                    <TableCell className="pl-8 text-xs text-[var(--color-subtle-foreground)]">{child.groupName}</TableCell>
                    <TableCell className="pl-6">
                      <Link href={`/reports/ledger/${child.accountId}?fromDate=${fromDate}&toDate=${toDate}`} className="text-xs hover:text-[var(--color-primary)]">
                        {child.accountName}
                      </Link>
                    </TableCell>
                    <TableCell className="tabular-nums-money text-xs">{child.debitPaise > 0 ? formatINR(child.debitPaise, { showSymbol: false }) : ""}</TableCell>
                    <TableCell className="tabular-nums-money text-xs">{child.creditPaise > 0 ? formatINR(child.creditPaise, { showSymbol: false }) : ""}</TableCell>
                  </TableRow>
                ))}
            </React.Fragment>
          );
        })}
        <TableRow className="font-semibold bg-[var(--color-surface-muted)]/50">
          <TableCell colSpan={2}>Total</TableCell>
          <TableCell className="tabular-nums-money">{formatINR(totalDebitPaise, { showSymbol: false })}</TableCell>
          <TableCell className="tabular-nums-money">{formatINR(totalCreditPaise, { showSymbol: false })}</TableCell>
        </TableRow>
      </TableBody>
    </Table>
  );
}

interface GroupedBalanceSheetSideProps {
  rows: StatementRow[];
  side: "asset" | "liab";
  extraRow?: { label: string; amountPaise: number };
  totalPaise: number;
}

export function GroupedBalanceSheetSide({
  rows,
  side,
  extraRow,
  totalPaise,
}: GroupedBalanceSheetSideProps) {
  const [expanded, setExpanded] = React.useState<Set<string>>(new Set());
  const toggle = (key: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const items: Array<
    | { kind: "single"; row: StatementRow; amount: number }
    | { kind: "group"; groupCode: string; groupName: string; amount: number; children: Array<{ row: StatementRow; amount: number }> }
  > = [];
  const groupIdx = new Map<string, number>();

  for (const r of rows) {
    const amount = side === "asset" ? r.debitPaise - r.creditPaise : r.creditPaise - r.debitPaise;
    if (COLLAPSIBLE_PARTY_GROUPS.has(r.groupCode)) {
      const idx = groupIdx.get(r.groupCode);
      if (idx !== undefined) {
        const g = items[idx] as {
          kind: "group";
          groupCode: string;
          groupName: string;
          amount: number;
          children: Array<{ row: StatementRow; amount: number }>;
        };
        g.amount += amount;
        g.children.push({ row: r, amount });
      } else {
        groupIdx.set(r.groupCode, items.length);
        items.push({
          kind: "group",
          groupCode: r.groupCode,
          groupName: r.groupName,
          amount,
          children: [{ row: r, amount }],
        });
      }
    } else {
      items.push({ kind: "single", row: r, amount });
    }
  }

  return (
    <Table>
      <TableBody>
        {items.map((item) => {
          if (item.kind === "single") {
            return (
              <TableRow key={item.row.accountId}>
                <TableCell>
                  <Link href={`/reports/ledger/${item.row.accountId}`} className="hover:text-[var(--color-primary)]">
                    {item.row.accountName}
                  </Link>
                </TableCell>
                <TableCell className="tabular-nums-money">{formatINR(item.amount)}</TableCell>
              </TableRow>
            );
          }
          const isOpen = expanded.has(item.groupCode);
          return (
            <React.Fragment key={item.groupCode}>
              <TableRow
                className="cursor-pointer bg-[var(--color-surface-muted)]/30 hover:bg-[var(--color-surface-muted)]/60"
                onClick={() => toggle(item.groupCode)}
              >
                <TableCell className="font-semibold">
                  <span className="inline-flex items-center gap-1.5">
                    {isOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                    <span>{item.groupName}</span>
                    <span className="text-[11px] font-normal text-[var(--color-subtle-foreground)]">
                      ({item.children.length})
                    </span>
                  </span>
                </TableCell>
                <TableCell className="tabular-nums-money font-semibold">{formatINR(item.amount)}</TableCell>
              </TableRow>
              {isOpen &&
                item.children.map((ch) => (
                  <TableRow key={ch.row.accountId}>
                    <TableCell className="pl-8 text-xs">
                      <Link href={`/reports/ledger/${ch.row.accountId}`} className="hover:text-[var(--color-primary)]">
                        {ch.row.accountName}
                      </Link>
                    </TableCell>
                    <TableCell className="tabular-nums-money text-xs">{formatINR(ch.amount)}</TableCell>
                  </TableRow>
                ))}
            </React.Fragment>
          );
        })}
        {extraRow && (
          <TableRow>
            <TableCell className="font-medium">{extraRow.label}</TableCell>
            <TableCell className="tabular-nums-money font-medium">{formatINR(extraRow.amountPaise)}</TableCell>
          </TableRow>
        )}
        <TableRow className="bg-[var(--color-surface-muted)]/50 font-semibold">
          <TableCell>Total</TableCell>
          <TableCell className="tabular-nums-money">{formatINR(totalPaise)}</TableCell>
        </TableRow>
      </TableBody>
    </Table>
  );
}
