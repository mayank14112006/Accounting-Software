"use client";

import * as React from "react";
import { Search, X } from "lucide-react";

export interface ComboboxOption {
  value: string;
  label: string;
  sublabel?: string;
}

interface SearchComboboxProps {
  id?: string;
  value: string;
  selectedLabel?: string;
  placeholder?: string;
  emptyLabel?: string;
  className?: string;
  inputClassName?: string;
  initialOptions?: ComboboxOption[];
  allowClear?: boolean;
  disabled?: boolean;
  /** Async server search returning up to ~20 matching options */
  onSearch: (query: string) => Promise<ComboboxOption[]>;
  onSelect: (value: string, option: ComboboxOption | null) => void;
}

export function SearchCombobox({
  id,
  value,
  selectedLabel,
  placeholder = "Type to search...",
  emptyLabel = "No matches found.",
  className = "",
  inputClassName = "",
  initialOptions = [],
  allowClear = true,
  disabled = false,
  onSearch,
  onSelect,
}: SearchComboboxProps) {
  const containerRef = React.useRef<HTMLDivElement>(null);
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [options, setOptions] = React.useState<ComboboxOption[]>(initialOptions);
  const [loading, setLoading] = React.useState(false);
  const [activeIdx, setActiveIdx] = React.useState(0);
  const reqIdRef = React.useRef(0);

  const displayLabel = React.useMemo(() => {
    if (!value) return "";
    if (selectedLabel) return selectedLabel;
    const found = options.find((o) => o.value === value) ?? initialOptions.find((o) => o.value === value);
    return found?.label ?? "";
  }, [value, selectedLabel, options, initialOptions]);

  // Close when clicking outside
  React.useEffect(() => {
    const onDocDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocDown);
    return () => document.removeEventListener("mousedown", onDocDown);
  }, []);

  // Debounced server search when open
  React.useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    const myId = ++reqIdRef.current;

    const timer = window.setTimeout(async () => {
      setLoading(true);
      try {
        const res = await onSearch(trimmed);
        if (reqIdRef.current === myId) {
          setOptions(res);
          setActiveIdx(0);
        }
      } catch {
        if (reqIdRef.current === myId) {
          setOptions([]);
        }
      } finally {
        if (reqIdRef.current === myId) {
          setLoading(false);
        }
      }
    }, 100);

    return () => window.clearTimeout(timer);
  }, [query, open, onSearch]);

  const choose = (opt: ComboboxOption) => {
    onSelect(opt.value, opt);
    setQuery("");
    setOpen(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!open) {
      if (e.key === "ArrowDown" || e.key === "Enter") {
        setOpen(true);
        e.preventDefault();
      }
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIdx((i) => Math.min(options.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIdx((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const opt = options[activeIdx];
      if (opt) choose(opt);
    } else if (e.key === "Escape") {
      setOpen(false);
      setQuery("");
      e.stopPropagation();
    }
  };

  return (
    <div ref={containerRef} className={`relative ${className}`}>
      <div className="relative flex items-center">
        <Search className="h-3.5 w-3.5 absolute left-2 text-[var(--color-subtle-foreground)] pointer-events-none" />
        <input
          id={id}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-autocomplete="list"
          disabled={disabled}
          autoComplete="off"
          value={open ? query : displayLabel}
          placeholder={placeholder}
          onFocus={() => {
            if (!disabled) {
              setOpen(true);
              setQuery("");
            }
          }}
          onChange={(e) => {
            setOpen(true);
            setQuery(e.target.value);
          }}
          onKeyDown={handleKeyDown}
          className={`flex h-9 w-full rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] pl-7 pr-7 py-1 text-sm text-[var(--color-foreground)] placeholder:text-[var(--color-subtle-foreground)] focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)] disabled:opacity-50 ${inputClassName}`}
        />
        {allowClear && value && !disabled && (
          <button
            type="button"
            tabIndex={-1}
            aria-label="Clear selection"
            onClick={() => {
              onSelect("", null);
              setQuery("");
            }}
            className="absolute right-2 text-[var(--color-subtle-foreground)] hover:text-[var(--color-foreground)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {open && (
        <div className="absolute z-50 mt-1 w-full min-w-[220px] max-h-60 overflow-y-auto rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] shadow-md">
          {loading ? (
            <div className="px-3 py-2 text-xs text-[var(--color-muted-foreground)]">
              Searching…
            </div>
          ) : options.length === 0 ? (
            <div className="px-3 py-2 text-xs text-[var(--color-muted-foreground)]">
              {emptyLabel}
            </div>
          ) : (
            <ul role="listbox" className="py-1">
              {options.map((opt, idx) => (
                <li
                  key={opt.value}
                  role="option"
                  aria-selected={opt.value === value}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    choose(opt);
                  }}
                  onMouseEnter={() => setActiveIdx(idx)}
                  className={`cursor-pointer px-3 py-1.5 text-xs ${
                    idx === activeIdx
                      ? "bg-[var(--color-surface-muted)] text-[var(--color-foreground)]"
                      : "text-[var(--color-foreground)]"
                  } ${opt.value === value ? "font-semibold" : ""}`}
                >
                  <div className="truncate">{opt.label}</div>
                  {opt.sublabel && (
                    <div className="truncate text-[10px] text-[var(--color-subtle-foreground)]">
                      {opt.sublabel}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
