"use client";

import * as React from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";

/** A tracked field of an item, as the screens need it. */
export interface TrackedFieldInfo {
  key: string;
  label: string;
  job: "piece" | "lot" | "kind" | "place" | "measure" | "once" | "issued" | "info" | "qty";
  options: string[];
  hasExpiry: boolean;
  builtin: string | null;
  formula?: string | null;
  whenTyped?: boolean;
}

export const countNumbers = (text: string) => new Set(text.split(/[,;\n\t]+/).map((s) => s.trim()).filter(Boolean)).size;

/** Loads what an item is tracked by. Empty for an item with no tracked fields. */
export function useTrackedFields(itemId: string | null | undefined): { fields: TrackedFieldInfo[]; group: string; lotRule: string; groups: string[]; reload: () => void } {
  const [state, setState] = React.useState<{ fields: TrackedFieldInfo[]; group: string; lotRule: string; groups: string[] }>({ fields: [], group: "", lotRule: "ask", groups: [] });
  const [tick, setTick] = React.useState(0);
  React.useEffect(() => {
    if (!itemId) {
      setState({ fields: [], group: "", lotRule: "ask", groups: [] });
      return;
    }
    let live = true;
    void fetch(`/api/tracked?itemId=${encodeURIComponent(itemId)}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (live && j) setState({ fields: j.fields ?? [], group: j.group ?? "", lotRule: j.lotRule ?? "ask", groups: j.groups ?? [] });
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [itemId, tick]);
  return { ...state, reload: () => setTick((t) => t + 1) };
}

/** What a typed value is right now, in plain words: "In stock", "Sold on INV/0042 to Asha Stores", "Free"... */
export function ValueState({ itemId, fieldKey, value }: { itemId?: string | null; fieldKey: string; value: string }) {
  const [words, setWords] = React.useState<{ text: string; ok: boolean } | null>(null);
  const first = value.split(/[,;\n\t]+/).map((s) => s.trim()).filter(Boolean);
  const last = first[first.length - 1] ?? "";
  React.useEffect(() => {
    if (!last) {
      setWords(null);
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      void fetch(`/api/tracked?view=state&fieldKey=${encodeURIComponent(fieldKey)}&value=${encodeURIComponent(last)}${itemId ? `&itemId=${encodeURIComponent(itemId)}` : ""}`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => {
          if (live && j?.words) setWords({ text: first.length > 1 ? `${last}: ${j.words}` : j.words, ok: j.state === "in" || j.state === "free" || j.state === "lot" });
          else if (live) setWords(null);
        })
        .catch(() => undefined);
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [last, fieldKey, itemId]);
  if (!words) return null;
  return <div className={`text-[11px] leading-tight ${words.ok ? "text-[var(--color-success)]" : "text-[var(--color-warning)]"}`}>{words.text}</div>;
}

/**
 * The boxes for an item's tracked values: a list for a kind or a place, a box for a lot (with its
 * expiry), a larger box for numbers (one on each line, or scanned one after another), a number for
 * a second measure. Used wherever stock is entered outside a bill line.
 */
export function TrackedInputs({
  fields,
  values,
  onChange,
  itemId,
  incoming,
}: {
  fields: TrackedFieldInfo[];
  values: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
  itemId?: string | null;
  /** True when stock is coming in: a lot may be given its expiry date. */
  incoming: boolean;
}) {
  const set = (k: string, v: string) => onChange({ ...values, [k]: v });
  const shown = fields.filter((f) => f.job === "piece" || f.job === "lot" || f.job === "kind" || f.job === "place" || f.job === "measure");
  if (shown.length === 0) return null;
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      {shown.map((f) => {
        const id = `trk-${f.key}`;
        const v = values[f.key] ?? "";
        return (
          <div key={f.key} className={`space-y-1 ${f.job === "piece" ? "sm:col-span-2" : ""}`}>
            <Label htmlFor={id}>
              {f.label}
              {f.job === "piece" && v.trim() ? ` (${countNumbers(v)})` : ""}
            </Label>
            {f.job === "kind" || f.job === "place" ? (
              <Select id={id} value={v} onChange={(e) => set(f.key, e.target.value)}>
                <option value="">{f.job === "place" ? (f.options[0] ?? "Main") : "Choose..."}</option>
                {f.options.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </Select>
            ) : f.job === "piece" ? (
              <textarea
                id={id}
                rows={3}
                className="w-full rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1.5 font-mono text-xs"
                placeholder="One on each line, or scan them one after another"
                value={v}
                onChange={(e) => set(f.key, e.target.value)}
              />
            ) : (
              <Input id={id} inputMode={f.job === "measure" ? "decimal" : undefined} placeholder={f.job === "measure" && f.formula ? "Worked out if left empty" : undefined} value={v} onChange={(e) => set(f.key, e.target.value)} />
            )}
            {(f.job === "piece" || f.job === "lot") && <ValueState itemId={itemId} fieldKey={f.key} value={v} />}
            {f.job === "lot" && f.hasExpiry && incoming && v.trim() && (
              <div className="space-y-1">
                <Label htmlFor={`${id}-exp`}>Expiry date of {v.trim()}</Label>
                <Input id={`${id}-exp`} type="date" value={values[f.builtin === "batchNo" ? "expiryDate" : `${f.key}_expiry`] ?? ""} onChange={(e) => set(f.builtin === "batchNo" ? "expiryDate" : `${f.key}_expiry`, e.target.value)} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/* ------------------------------- on a bill line ------------------------------------------- */

const itemFieldsCache = new Map<string, Promise<TrackedFieldInfo[]>>();
/** The tracked fields of an item, asked for once per item while the screen is open. */
export function loadItemTrackedFields(itemId: string): Promise<TrackedFieldInfo[]> {
  let p = itemFieldsCache.get(itemId);
  if (!p) {
    p = fetch(`/api/tracked?itemId=${encodeURIComponent(itemId)}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { fields: [] }))
      .then((j) => (j.fields ?? []) as TrackedFieldInfo[])
      .catch(() => [] as TrackedFieldInfo[]);
    itemFieldsCache.set(itemId, p);
  }
  return p;
}

interface Pick {
  value: string;
  qtyMilli: number;
  expiryDate: string | null;
  with: string;
}

/**
 * The tracked fields of one bill line, shown under the line only when its item uses them. Each
 * box says what the typed value is right now, and a list offers only what is available.
 * `outward` is true when the bill takes stock out (a sale or a purchase return).
 */
export function TrackedLineInputs({
  itemId,
  outward,
  values,
  onChange,
  onCount,
  skipKeys,
}: {
  itemId: string;
  outward: boolean;
  values: Record<string, string>;
  onChange: (key: string, value: string) => void;
  /** Called with the count of numbers typed into a "one number = one piece" field. */
  onCount: (count: number) => void;
  /** Built-in fields (batch, serial number, godown) keep their own columns. */
  skipKeys?: ReadonlySet<string>;
}) {
  const [fields, setFields] = React.useState<TrackedFieldInfo[]>([]);
  const [picks, setPicks] = React.useState<Record<string, Pick[]>>({});
  React.useEffect(() => {
    let live = true;
    void loadItemTrackedFields(itemId).then((f) => live && setFields(f.filter((x) => !x.builtin && !(skipKeys?.has(x.key)) && x.job !== "info" && x.job !== "qty")));
    return () => {
      live = false;
    };
  }, [itemId, skipKeys]);
  const loadPicks = (f: TrackedFieldInfo) => {
    if (!outward || (f.job !== "lot" && f.job !== "piece") || picks[f.key]) return;
    void fetch(`/api/tracked?view=available&itemId=${encodeURIComponent(itemId)}&fieldKey=${encodeURIComponent(f.key)}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { rows: [] }))
      .then((j) => setPicks((p) => ({ ...p, [f.key]: (j.rows ?? []) as Pick[] })))
      .catch(() => undefined);
  };
  if (fields.length === 0) return null;
  return (
    <div className="flex flex-wrap items-start gap-3">
      {fields.map((f) => {
        const id = `ln-${itemId}-${f.key}`;
        const v = values[f.key] ?? "";
        const list = picks[f.key] ?? [];
        return (
          <div key={f.key} className={`space-y-0.5 ${f.job === "piece" ? "w-64" : "w-36"}`}>
            <label htmlFor={id} className="block text-[11px] text-[var(--color-muted-foreground)]">
              {f.label}
              {f.job === "piece" && v.trim() ? ` (${countNumbers(v)})` : ""}
            </label>
            {f.job === "kind" || f.job === "place" ? (
              <Select id={id} className="h-8 text-xs" value={v} onChange={(e) => onChange(f.key, e.target.value)}>
                <option value="">{f.job === "place" ? (f.options[0] ?? "Main") : "Choose..."}</option>
                {f.options.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </Select>
            ) : f.job === "piece" ? (
              <>
                <textarea
                  id={id}
                  rows={Math.min(4, Math.max(1, countNumbers(v)))}
                  className="w-full rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1 font-mono text-xs"
                  placeholder="Type, scan or paste; one on each line"
                  value={v}
                  onFocus={() => loadPicks(f)}
                  onChange={(e) => {
                    onChange(f.key, e.target.value);
                    onCount(countNumbers(e.target.value));
                  }}
                />
                {outward && list.length > 0 && (
                  <Select
                    aria-label={`Pick a ${f.label} that is in stock`}
                    className="h-7 text-xs"
                    value=""
                    onChange={(e) => {
                      if (!e.target.value) return;
                      const next = v.trim() ? `${v.trim()}\n${e.target.value}` : e.target.value;
                      onChange(f.key, next);
                      onCount(countNumbers(next));
                    }}
                  >
                    <option value="">In stock: pick to add…</option>
                    {list.filter((p) => !v.split(/[,;\n\t]+/).map((s) => s.trim().toUpperCase()).includes(p.value.toUpperCase())).map((p) => (
                      <option key={p.value} value={p.value}>
                        {p.value}{p.with ? ` (${p.with})` : ""}
                      </option>
                    ))}
                  </Select>
                )}
              </>
            ) : (
              <>
                <Input id={id} className="h-8 text-xs" list={f.job === "lot" && outward ? `${id}-list` : undefined} inputMode={f.job === "measure" ? "decimal" : undefined} placeholder={f.job === "measure" && f.formula ? "Worked out" : undefined} value={v} onFocus={() => loadPicks(f)} onChange={(e) => onChange(f.key, e.target.value)} />
                {f.job === "lot" && outward && (
                  <datalist id={`${id}-list`}>
                    {list.map((p) => (
                      <option key={`${p.value}-${p.with}`} value={p.value}>
                        {`${(p.qtyMilli / 1000).toLocaleString("en-IN")} left${p.expiryDate ? `, expires ${p.expiryDate.slice(8, 10)}/${p.expiryDate.slice(5, 7)}/${p.expiryDate.slice(0, 4)}` : ""}${p.with ? `, ${p.with}` : ""}`}
                      </option>
                    ))}
                  </datalist>
                )}
              </>
            )}
            {(f.job === "piece" || f.job === "lot" || f.job === "once" || f.job === "issued") && <ValueState itemId={f.job === "once" || f.job === "issued" ? null : itemId} fieldKey={f.key} value={v} />}
            {f.job === "lot" && f.hasExpiry && !outward && v.trim() && (
              <Input aria-label={`Expiry date of ${f.label} ${v.trim()}`} title="Expiry date" type="date" className="h-8 text-xs" value={values[`${f.key}_expiry`] ?? ""} onChange={(e) => onChange(`${f.key}_expiry`, e.target.value)} />
            )}
          </div>
        );
      })}
    </div>
  );
}
