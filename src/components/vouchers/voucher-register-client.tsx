"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowUpDown, Eye, Plus, Printer, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { PaginationBar } from "@/components/ui/pagination-bar";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { en } from "@/lib/i18n/en";
import { formatDateDDMMYYYY, formatINR } from "@/lib/accounting/money";
import type { VoucherType } from "@/lib/accounting/engine";

interface RegisterRow {
  id: string;
  voucherType: string;
  voucherNumber: string;
  voucherDate: string;
  partyName: string | null;
  cgstTotalPaise: number;
  sgstTotalPaise: number;
  igstTotalPaise: number;
  cessTotalPaise: number;
  grandTotalPaise: number;
  status: string;
  narration: string | null;
}

interface VoucherRegisterClientProps {
  title: string;
  initialVouchers: RegisterRow[];
  initialTotalCount?: number;
  initialTotalPages?: number;
  defaultNewType?: VoucherType;
  allowedTypes?: VoucherType[];
}

const PRINTABLE_TYPES = new Set(["sales", "bill_of_supply", "purchase", "credit_note", "debit_note"]);
const PAGE_SIZE = 50;

export function VoucherRegisterClient({
  title,
  initialVouchers,
  initialTotalCount,
  initialTotalPages,
  defaultNewType = "sales",
  allowedTypes,
}: VoucherRegisterClientProps) {
  const [rows, setRows] = React.useState<RegisterRow[]>(initialVouchers);
  const [totalCount, setTotalCount] = React.useState(initialTotalCount ?? initialVouchers.length);
  const [totalPages, setTotalPages] = React.useState(
    initialTotalPages ?? Math.max(1, Math.ceil(initialVouchers.length / PAGE_SIZE))
  );
  const [page, setPage] = React.useState(1);
  const [search, setSearch] = React.useState("");
  const [statusFilter, setStatusFilter] = React.useState<"all" | "posted" | "cancelled">("all");
  const [typeFilter, setTypeFilter] = React.useState<string>("all");
  const [sort, setSort] = React.useState<
    "date_desc" | "date_asc" | "amount_desc" | "amount_asc" | "number_asc" | "number_desc"
  >("date_desc");
  const [loading, setLoading] = React.useState(false);
  const didMount = React.useRef(false);
  const reqRef = React.useRef(0);

  const fetchPage = React.useCallback(
    async (nextPage: number, nextSearch: string, nextStatus: string, nextType: string, nextSort: string) => {
      const id = ++reqRef.current;
      setLoading(true);
      try {
        const params = new URLSearchParams();
        params.set("page", String(nextPage));
        params.set("pageSize", String(PAGE_SIZE));
        params.set("sort", nextSort);
        if (nextStatus !== "all") params.set("status", nextStatus);
        if (nextType !== "all") {
          params.set("types", nextType);
        } else if (allowedTypes && allowedTypes.length > 0) {
          params.set("types", allowedTypes.join(","));
        }
        if (nextSearch.trim()) params.set("search", nextSearch.trim());

        const res = await fetch(`/api/vouchers?${params.toString()}`);
        if (!res.ok) return;
        const data = (await res.json()) as {
          vouchers: RegisterRow[];
          totalCount: number;
          totalPages: number;
          page: number;
        };
        if (reqRef.current === id) {
          setRows(data.vouchers);
          setTotalCount(data.totalCount);
          setTotalPages(data.totalPages);
          setPage(data.page);
        }
      } finally {
        if (reqRef.current === id) setLoading(false);
      }
    },
    [allowedTypes]
  );

  React.useEffect(() => {
    if (!didMount.current) {
      didMount.current = true;
      return;
    }
    const timer = window.setTimeout(() => {
      void fetchPage(1, search, statusFilter, typeFilter, sort);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [search, statusFilter, typeFilter, sort, fetchPage]);

  const toggleSort = (field: "date" | "amount" | "number") => {
    setSort((prev) => {
      if (field === "date") return prev === "date_desc" ? "date_asc" : "date_desc";
      if (field === "amount") return prev === "amount_desc" ? "amount_asc" : "amount_desc";
      return prev === "number_asc" ? "number_desc" : "number_asc";
    });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
          <p className="text-sm text-[var(--color-muted-foreground)]">{en.vouchers.subtitle}</p>
        </div>
        <Link href={`/vouchers/new?type=${defaultNewType}`}>
          <Button>
            <Plus className="h-4 w-4" />
            <span>{en.vouchers.newVoucher}</span>
          </Button>
        </Link>
      </div>

      {/* Filters */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-1">
          {(["all", "posted", "cancelled"] as const).map((s) => (
            <Button
              key={s}
              size="sm"
              variant={statusFilter === s ? "default" : "outline"}
              onClick={() => setStatusFilter(s)}
            >
              {s === "all" ? en.common.all : en.vouchers.statuses[s]}
            </Button>
          ))}
          {(!allowedTypes || allowedTypes.length > 1) && (
            <select
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value)}
              className="h-8 rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2 text-xs"
            >
              <option value="all">{en.common.all}</option>
              {(allowedTypes ?? (Object.keys(en.vouchers.types) as VoucherType[])).map((t) => (
                <option key={t} value={t}>
                  {en.vouchers.types[t]}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="relative w-full sm:w-72">
          <Search className="h-3.5 w-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--color-subtle-foreground)]" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={en.vouchers.searchPlaceholder}
            className="pl-8"
          />
        </div>
      </div>

      {rows.length === 0 && !loading ? (
        <Card className="p-10 text-center space-y-3">
          <h2 className="text-sm font-semibold">{en.vouchers.emptyTitle}</h2>
          <p className="text-sm text-[var(--color-muted-foreground)] max-w-md mx-auto">
            {en.vouchers.emptyDescription}
          </p>
          <div>
            <Link href={`/vouchers/new?type=${defaultNewType}`}>
              <Button>
                <Plus className="h-4 w-4" />
                <span>{en.vouchers.newVoucher}</span>
              </Button>
            </Link>
          </div>
        </Card>
      ) : (
        <Card className={`overflow-hidden ${loading ? "opacity-75 transition-opacity" : ""}`}>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>
                  <button
                    type="button"
                    onClick={() => toggleSort("date")}
                    className="inline-flex items-center gap-1 hover:text-[var(--color-foreground)]"
                  >
                    <span>{en.vouchers.columns.date}</span>
                    <ArrowUpDown className="h-3 w-3" />
                  </button>
                </TableHead>
                <TableHead>
                  <button
                    type="button"
                    onClick={() => toggleSort("number")}
                    className="inline-flex items-center gap-1 hover:text-[var(--color-foreground)]"
                  >
                    <span>{en.vouchers.columns.voucherNo}</span>
                    <ArrowUpDown className="h-3 w-3" />
                  </button>
                </TableHead>
                <TableHead>{en.vouchers.columns.type}</TableHead>
                <TableHead>{en.vouchers.columns.party}</TableHead>
                <TableHead className="text-right">{en.vouchers.columns.tax}</TableHead>
                <TableHead className="text-right">
                  <button
                    type="button"
                    onClick={() => toggleSort("amount")}
                    className="inline-flex items-center gap-1 hover:text-[var(--color-foreground)] ml-auto"
                  >
                    <span>{en.vouchers.columns.total}</span>
                    <ArrowUpDown className="h-3 w-3" />
                  </button>
                </TableHead>
                <TableHead>{en.vouchers.columns.status}</TableHead>
                <TableHead className="text-right">{en.common.actions}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((v) => {
                const tax = v.cgstTotalPaise + v.sgstTotalPaise + v.igstTotalPaise + v.cessTotalPaise;
                const typeLabel =
                  en.vouchers.types[v.voucherType as keyof typeof en.vouchers.types] ??
                  v.voucherType;
                return (
                  <TableRow key={v.id} className={v.status === "cancelled" ? "opacity-60" : undefined}>
                    <TableCell>{formatDateDDMMYYYY(v.voucherDate)}</TableCell>
                    <TableCell className="font-mono text-xs font-medium">
                      <Link
                        href={`/vouchers/${v.id}`}
                        className="hover:text-[var(--color-primary)]"
                      >
                        {v.voucherNumber}
                      </Link>
                    </TableCell>
                    <TableCell className="text-xs">{typeLabel}</TableCell>
                    <TableCell className="max-w-[200px] truncate">
                      {v.partyName ?? v.narration ?? "—"}
                    </TableCell>
                    <TableCell className="tabular-nums-money text-xs text-[var(--color-muted-foreground)]">
                      {tax > 0 ? formatINR(tax, { showSymbol: false }) : "—"}
                    </TableCell>
                    <TableCell className="tabular-nums-money font-medium">
                      {formatINR(v.grandTotalPaise, { showSymbol: false })}
                    </TableCell>
                    <TableCell>
                      <Badge
                        variant={
                          v.status === "posted"
                            ? "success"
                            : v.status === "cancelled"
                              ? "danger"
                              : "neutral"
                        }
                      >
                        {en.vouchers.statuses[v.status as keyof typeof en.vouchers.statuses] ?? v.status}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex items-center justify-end gap-1">
                        <Link href={`/vouchers/${v.id}`}>
                          <Button variant="ghost" size="icon" aria-label="View">
                            <Eye className="h-3.5 w-3.5" />
                          </Button>
                        </Link>
                        {PRINTABLE_TYPES.has(v.voucherType) && (
                          <Link href={`/vouchers/${v.id}/print`}>
                            <Button variant="ghost" size="icon" aria-label={en.common.print}>
                              <Printer className="h-3.5 w-3.5" />
                            </Button>
                          </Link>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
          <PaginationBar
            page={page}
            pageSize={PAGE_SIZE}
            totalCount={totalCount}
            totalPages={totalPages}
            onPageChange={(nextPage) => {
              void fetchPage(nextPage, search, statusFilter, typeFilter, sort);
            }}
          />
        </Card>
      )}
    </div>
  );
}
