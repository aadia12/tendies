"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import type { SearchResult } from "@/lib/data/company-search";
import { companyName } from "@/lib/ui/format";

const DEBOUNCE_MS = 150;

/**
 * Search by company name or ticker, with suggestions as you type. It's still a plain GET form, so
 * pressing Enter (or having no JavaScript) goes to /stock?t=..., which opens the top match.
 */
export function TickerSearch({ autoFocus = false, size = "sm" }: { autoFocus?: boolean; size?: "sm" | "lg" }) {
  const big = size === "lg";
  const router = useRouter();
  const inputId = useId();
  const listId = useId();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResult[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    const q = query.trim();
    if (!q) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`, { signal: controller.signal });
        const body = (await res.json()) as { results: SearchResult[] };
        setResults(body.results);
        setActive(-1);
      } catch {
        // A superseded or failed lookup just leaves the last suggestions; Enter still works.
      }
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  const hasText = query.trim().length > 0;
  const shown = open && hasText ? results : [];

  function go(ticker: string) {
    setOpen(false);
    setQuery("");
    setResults([]);
    router.push(`/stock/${encodeURIComponent(ticker)}`);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape") setOpen(false);
    if (shown.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => (i + 1) % shown.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (i <= 0 ? shown.length - 1 : i - 1));
    }
  }

  function onSubmit(e: React.FormEvent) {
    const picked = shown[active];
    if (picked) {
      e.preventDefault();
      go(picked.ticker);
    }
  }

  return (
    <form action="/stock" method="get" role="search" onSubmit={onSubmit} className="relative flex w-full max-w-md">
      <label htmlFor={inputId} className="sr-only">
        Company name or ticker
      </label>
      <input
        id={inputId}
        name="t"
        required
        maxLength={60}
        autoFocus={autoFocus}
        autoComplete="off"
        spellCheck={false}
        role="combobox"
        aria-expanded={shown.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
        placeholder="Company or ticker, e.g. Apple"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
        }}
        onFocus={() => {
          clearTimeout(closeTimer.current);
          setOpen(true);
        }}
        onBlur={() => {
          closeTimer.current = setTimeout(() => setOpen(false), 120);
        }}
        onKeyDown={onKeyDown}
        className={`min-w-0 flex-1 border border-line bg-surface text-ink placeholder:text-faint focus:border-ink focus:outline-none ${big ? "px-4 py-3 text-base" : "px-3 py-1.5 text-sm"}`}
      />
      <button type="submit" className={`-ml-px border border-ink bg-ink font-medium text-surface hover:bg-body ${big ? "px-5 py-3 text-base" : "px-3 py-1.5 text-sm"}`}>
        Research
      </button>
      {shown.length > 0 && (
        <ul id={listId} role="listbox" aria-label="Matching companies" className="absolute left-0 right-0 top-full z-30 -mt-px border border-line bg-surface">
          {shown.map((r, i) => (
            <li
              key={r.ticker}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => go(r.ticker)}
              onMouseEnter={() => setActive(i)}
              className={`flex cursor-pointer items-baseline gap-3 px-3 py-2 text-sm ${i === active ? "bg-subtle" : ""}`}
            >
              <span className="w-14 shrink-0 font-semibold text-ink">{r.ticker}</span>
              <span className="truncate text-body">{companyName(r.name)}</span>
            </li>
          ))}
        </ul>
      )}
    </form>
  );
}
