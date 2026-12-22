"use client";

import * as React from "react";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";

export interface CustomFieldDef {
  fieldKey: string;
  label: string;
  fieldType: "text" | "number" | "date" | "boolean" | "select" | "phone" | "url";
  isRequired: boolean;
  defaultValue: string | null;
  options: string[];
}

/** Starting values for a set of fields: saved values first, then each field's default. */
export function initialCustomValues(
  defs: readonly CustomFieldDef[],
  saved?: Record<string, unknown> | null
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(saved ?? {})) {
    if (v !== null && v !== undefined) out[k] = String(v);
  }
  for (const d of defs) {
    if (out[d.fieldKey] === undefined && d.defaultValue) out[d.fieldKey] = d.defaultValue;
  }
  return out;
}

/** Turns typed text into the values that are saved (numbers as numbers, yes/no as true/false). */
export function customValuesForSave(
  defs: readonly CustomFieldDef[],
  values: Record<string, string>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const types = new Map(defs.map((d) => [d.fieldKey, d.fieldType]));
  for (const [k, raw] of Object.entries(values)) {
    const v = (raw ?? "").trim();
    if (!v) continue;
    const t = types.get(k);
    if (t === "number") {
      const n = Number(v);
      out[k] = Number.isFinite(n) ? n : v;
    } else if (t === "boolean") {
      out[k] = v === "true";
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function CustomFieldInput({
  def,
  value,
  onChange,
  id,
  className = "",
  compact = false,
}: {
  def: CustomFieldDef;
  value: string;
  onChange: (value: string) => void;
  id?: string;
  className?: string;
  compact?: boolean;
}) {
  const size = compact ? "h-8 text-xs" : "";
  const label = def.label;
  if (def.fieldType === "select") {
    return (
      <Select
        id={id}
        aria-label={label}
        className={`${size} ${className}`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">{compact ? "" : "Select..."}</option>
        {def.options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
        {value && !def.options.includes(value) && <option value={value}>{value}</option>}
      </Select>
    );
  }
  if (def.fieldType === "boolean") {
    return (
      <Select
        id={id}
        aria-label={label}
        className={`${size} ${className}`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value=""></option>
        <option value="true">Yes</option>
        <option value="false">No</option>
      </Select>
    );
  }
  return (
    <Input
      id={id}
      aria-label={label}
      className={`${size} ${def.fieldType === "number" ? "tabular-nums-money" : ""} ${className}`}
      type={def.fieldType === "date" ? "date" : def.fieldType === "phone" ? "tel" : def.fieldType === "url" ? "url" : "text"}
      inputMode={def.fieldType === "number" ? "decimal" : undefined}
      placeholder={def.fieldType === "url" ? "https://" : undefined}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}
