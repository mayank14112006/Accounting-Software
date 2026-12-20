"use client";

import Link from "next/link";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "./button";

interface PaginationBarProps {
  page: number;
  pageSize: number;
  totalCount: number;
  totalPages: number;
  onPageChange?: (nextPage: number) => void;
  /** Serializable URL base path for Server Component link-based paging */
  basePath?: string;
  /** Serializable query parameters preserved alongside `page` */
  query?: Record<string, string>;
}

function makeHref(basePath: string, query: Record<string, string> | undefined, nextPage: number): string {
  const sp = new URLSearchParams();
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== "") sp.set(k, v);
    }
  }
  sp.set("page", String(nextPage));
  return `${basePath}?${sp.toString()}`;
}

export function PaginationBar({
  page,
  pageSize,
  totalCount,
  totalPages,
  onPageChange,
  basePath,
  query,
}: PaginationBarProps) {
  if (totalCount === 0) return null;
  const start = (page - 1) * pageSize + 1;
  const end = Math.min(totalCount, page * pageSize);
  const hasPrev = page > 1;
  const hasNext = page < totalPages;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-t border-[var(--color-border)] bg-[var(--color-surface)] text-xs text-[var(--color-muted-foreground)]">
      <div className="tabular-nums">
        Showing <span className="font-medium text-[var(--color-foreground)]">{start}–{end}</span> of{" "}
        <span className="font-medium text-[var(--color-foreground)]">{totalCount.toLocaleString("en-IN")}</span>
      </div>
      <div className="flex items-center gap-1.5">
        {basePath ? (
          <>
            {hasPrev ? (
              <Link href={makeHref(basePath, query, page - 1)}>
                <Button variant="outline" size="sm" className="h-7 px-2 text-xs">
                  <ChevronLeft className="h-3.5 w-3.5" />
                  <span>Prev</span>
                </Button>
              </Link>
            ) : (
              <Button variant="outline" size="sm" className="h-7 px-2 text-xs" disabled>
                <ChevronLeft className="h-3.5 w-3.5" />
                <span>Prev</span>
              </Button>
            )}
            <span className="px-2 tabular-nums">
              Page {page} of {totalPages}
            </span>
            {hasNext ? (
              <Link href={makeHref(basePath, query, page + 1)}>
                <Button variant="outline" size="sm" className="h-7 px-2 text-xs">
                  <span>Next</span>
                  <ChevronRight className="h-3.5 w-3.5" />
                </Button>
              </Link>
            ) : (
              <Button variant="outline" size="sm" className="h-7 px-2 text-xs" disabled>
                <span>Next</span>
                <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            )}
          </>
        ) : (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={!hasPrev}
              onClick={() => onPageChange?.(page - 1)}
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              <span>Prev</span>
            </Button>
            <span className="px-2 tabular-nums">
              Page {page} of {totalPages}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={!hasNext}
              onClick={() => onPageChange?.(page + 1)}
            >
              <span>Next</span>
              <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
