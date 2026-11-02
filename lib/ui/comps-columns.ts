import type { CompanyMultiples, MultipleKey } from "../comps/multiples";
import { formatMoney, formatMultiple, formatPercent } from "./format";

export const COLUMN_LABELS: Record<MultipleKey, { label: string; title: string }> = {
  marketCap: { label: "Market cap", title: "Latest close × shares outstanding" },
  evSales: { label: "EV / Sales", title: "What the whole business is worth (enterprise value) compared with its sales over the last twelve months" },
  evEbitda: { label: "EV / EBITDA", title: "What the whole business is worth (enterprise value) compared with its operating profit before depreciation and amortization, over the last twelve months" },
  pe: { label: "P/E", title: "Share price compared with earnings per share over the last twelve months" },
  grossMargin: { label: "Gross margin", title: "Trailing twelve months" },
  operatingMargin: { label: "Op. margin", title: "Trailing twelve months" },
  revenueGrowth: { label: "Rev. growth", title: "Trailing twelve months vs. the twelve months before" },
  pb: { label: "P/B", title: "Market cap / common equity (equity less preferred)" },
  roe: { label: "ROE", title: "Trailing net income to common / average common equity" },
};

const MULTIPLES = new Set<MultipleKey>(["pe", "evSales", "evEbitda", "pb"]);

export function formatColumn(key: MultipleKey, v: number | null | undefined): string {
  if (key === "marketCap") return formatMoney(v);
  return MULTIPLES.has(key) ? formatMultiple(v) : formatPercent(v);
}

export function compsCell(row: CompanyMultiples, key: MultipleKey): { text: string; title?: string } {
  const v = row[key];
  if (key === "pe" && v == null && row.notes.includes("eps_not_positive")) {
    return { text: "NM", title: "Not meaningful: losses over the last twelve months" };
  }
  if (key === "evEbitda" && v == null && row.notes.includes("ebitda_not_positive")) {
    return { text: "NM", title: "Not meaningful: no operating profit over the last twelve months" };
  }
  if (key === "marketCap") {
    const approx = row.notes.includes("shares_approx");
    return { text: `${formatMoney(v)}${approx && v != null ? "*" : ""}`, title: approx ? "Approximate: uses diluted weighted-average shares" : undefined };
  }
  return { text: formatColumn(key, v) };
}

export type SortDirection = "desc" | "asc";
export interface CompsSort {
  key: MultipleKey;
  direction: SortDirection;
}

/** Orders companies by a column. Companies without a figure always go last, whichever the direction. */
export function sortCompanies<T extends CompanyMultiples>(rows: T[], sort: CompsSort | null): T[] {
  if (!sort) return rows;
  const sign = sort.direction === "desc" ? -1 : 1;
  return [...rows].sort((a, b) => {
    const [x, y] = [a[sort.key], b[sort.key]];
    if (x == null) return y == null ? 0 : 1;
    if (y == null) return -1;
    return sign * (x - y);
  });
}

/** A column's clicks cycle: highest first, lowest first, then back to the original order. */
export function nextSort(current: CompsSort | null, key: MultipleKey): CompsSort | null {
  if (current?.key !== key) return { key, direction: "desc" };
  return current.direction === "desc" ? { key, direction: "asc" } : null;
}
