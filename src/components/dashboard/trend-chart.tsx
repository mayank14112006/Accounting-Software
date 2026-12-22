"use client";

import * as React from "react";
import { formatINR } from "@/lib/accounting/money";

export interface TrendPoint {
  month: string;
  label: string;
  salesPaise: number;
  purchasesPaise: number;
}

const W = 720;
const H = 240;
const PAD = { top: 12, right: 16, bottom: 28, left: 56 };

/** A short rupee amount for the axis: 1.2 Cr, 3.5 L, 12 K. */
function shortRupees(paise: number): string {
  const r = paise / 100;
  const a = Math.abs(r);
  // Up to two decimals, without trailing zeros, so 12.5 L is not shown as 13 L.
  const tidy = (n: number) => String(Number(n.toFixed(2)));
  if (a >= 1_00_00_000) return `${tidy(r / 1_00_00_000)} Cr`;
  if (a >= 1_00_000) return `${tidy(r / 1_00_000)} L`;
  if (a >= 1_000) return `${tidy(r / 1_000)} K`;
  return tidy(r);
}

/** A round number at or above `value`, so the axis ends on a tidy figure. */
function niceMax(value: number): number {
  if (value <= 0) return 100;
  const pow = Math.pow(10, Math.floor(Math.log10(value)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * pow >= value) return m * pow;
  return 10 * pow;
}

const SERIES = [
  { key: "salesPaise" as const, name: "Sales", color: "var(--chart-series-1)" },
  { key: "purchasesPaise" as const, name: "Purchases", color: "var(--chart-series-2)" },
];

/**
 * Sales and purchases for the last 12 months as two lines on one rupee axis, with a legend,
 * a hover read-out and the same figures as a table.
 */
export function TrendChart({ data }: { data: TrendPoint[] }) {
  const [hover, setHover] = React.useState<number | null>(null);
  const [showTable, setShowTable] = React.useState(false);
  const lowest = Math.min(0, ...data.flatMap((d) => [d.salesPaise, d.purchasesPaise]));
  const top = niceMax(Math.max(1, ...data.flatMap((d) => [d.salesPaise, d.purchasesPaise])));
  const bottom = lowest < 0 ? -niceMax(-lowest) : 0;
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const x = (i: number) => PAD.left + (data.length > 1 ? (i * innerW) / (data.length - 1) : innerW / 2);
  const y = (v: number) => PAD.top + innerH - ((v - bottom) / (top - bottom)) * innerH;
  const ticks = [0, 1, 2, 3, 4].map((i) => bottom + ((top - bottom) * i) / 4);
  const path = (key: "salesPaise" | "purchasesPaise") => data.map((d, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(d[key]).toFixed(1)}`).join(" ");
  const active = hover !== null ? data[hover] : null;

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * W;
    const i = Math.round(((px - PAD.left) / innerW) * (data.length - 1));
    setHover(Math.max(0, Math.min(data.length - 1, i)));
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <ul className="flex items-center gap-4 text-xs text-[var(--color-muted-foreground)]" aria-label="Legend">
          {SERIES.map((s) => (
            <li key={s.key} className="inline-flex items-center gap-1.5">
              <span aria-hidden className="inline-block h-0.5 w-4 rounded-full" style={{ backgroundColor: s.color }} />
              <span>{s.name}</span>
            </li>
          ))}
        </ul>
        <button
          type="button"
          onClick={() => setShowTable((v) => !v)}
          aria-expanded={showTable}
          className="text-xs text-[var(--color-primary)] hover:underline cursor-pointer"
        >
          {showTable ? "Show chart" : "Show as table"}
        </button>
      </div>

      {showTable ? (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-[var(--color-muted-foreground)] border-b border-[var(--color-border)]">
                <th className="py-1.5 pr-3 font-medium">Month</th>
                <th className="py-1.5 px-3 font-medium text-right">Sales</th>
                <th className="py-1.5 pl-3 font-medium text-right">Purchases</th>
              </tr>
            </thead>
            <tbody>
              {data.map((d) => (
                <tr key={d.month} className="border-b border-[var(--color-border)] last:border-0">
                  <td className="py-1.5 pr-3">{d.label}</td>
                  <td className="py-1.5 px-3 text-right tabular-nums">{formatINR(d.salesPaise)}</td>
                  <td className="py-1.5 pl-3 text-right tabular-nums">{formatINR(d.purchasesPaise)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="relative">
          <svg
            viewBox={`0 0 ${W} ${H}`}
            className="w-full h-auto touch-none"
            role="img"
            aria-label="Sales and purchases for the last 12 months. Use Show as table for the figures."
            onPointerMove={onMove}
            onPointerDown={onMove}
            onPointerLeave={() => setHover(null)}
          >
            {ticks.map((t) => (
              <g key={t}>
                <line x1={PAD.left} x2={W - PAD.right} y1={y(t)} y2={y(t)} stroke="var(--color-border)" strokeWidth={1} />
                <text x={PAD.left - 8} y={y(t)} textAnchor="end" dominantBaseline="middle" fontSize={11} fill="var(--color-subtle-foreground)">
                  {shortRupees(t)}
                </text>
              </g>
            ))}
            {data.map((d, i) => (
              <text key={d.month} x={x(i)} y={H - 8} textAnchor="middle" fontSize={11} fill="var(--color-subtle-foreground)">
                {i % 2 === 0 || data.length <= 6 ? d.label : ""}
              </text>
            ))}
            {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={PAD.top} y2={PAD.top + innerH} stroke="var(--color-border-strong)" strokeWidth={1} />}
            {SERIES.map((s) => (
              <path key={s.key} d={path(s.key)} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            ))}
            {hover !== null &&
              SERIES.map((s) => (
                <circle key={s.key} cx={x(hover)} cy={y(data[hover]![s.key])} r={4.5} fill={s.color} stroke="var(--color-surface)" strokeWidth={2} />
              ))}
          </svg>
          {active && hover !== null && (
            <div
              role="status"
              className="pointer-events-none absolute top-1 z-10 rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 py-1.5 text-xs shadow-md"
              style={hover > data.length / 2 ? { right: `${100 - (x(hover) / W) * 100 + 2}%` } : { left: `${(x(hover) / W) * 100 + 2}%` }}
            >
              <div className="font-medium text-[var(--color-foreground)]">{active.label}</div>
              {SERIES.map((s) => (
                <div key={s.key} className="flex items-center justify-between gap-4 text-[var(--color-muted-foreground)]">
                  <span className="inline-flex items-center gap-1.5">
                    <span aria-hidden className="inline-block h-0.5 w-3 rounded-full" style={{ backgroundColor: s.color }} />
                    {s.name}
                  </span>
                  <span className="tabular-nums text-[var(--color-foreground)]">{formatINR(active[s.key])}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
