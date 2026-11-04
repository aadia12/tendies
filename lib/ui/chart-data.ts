import type { EventItem } from "../data/read-overview";
import { THEME } from "./theme";

export type ChartRange = "1M" | "3M" | "6M" | "YTD" | "1Y";
export const CHART_RANGES: ChartRange[] = ["1M", "3M", "6M", "YTD", "1Y"];

/** Marker event types, in display priority (a day with several types above or below the line shows the first). */
export const MARKER_TYPES = ["earnings", "8k", "news", "periodic_filing", "insider"] as const;
export type MarkerType = (typeof MARKER_TYPES)[number];

/** 10-Ks and 10-Qs land right after earnings, and Form 4s are numerous, so both start hidden. */
export const DEFAULT_MARKER_TYPES: MarkerType[] = ["earnings", "8k", "news"];

export interface Bar {
  date: string;
  close: number;
  adjClose: number | null;
}

export interface LinePoint {
  time: string;
  value: number;
}

export interface MarkerSpec {
  /** Bar date the marker sits on; also its id, so a click selects that day's events. */
  id: string;
  time: string;
  position: "aboveBar" | "belowBar";
  /** "triangle" isn't a library shape; the chart draws those itself. */
  shape: "circle" | "square" | "triangle" | "arrowUp" | "arrowDown";
  color: string;
  size: number;
  text?: string;
}

export const toLinePoints = (bars: Bar[]): LinePoint[] =>
  bars.map((b) => ({ time: b.date, value: b.adjClose ?? b.close }));

/** First bar on or after `date` (filings can land on non-trading days or vendor gaps); else the last bar. */
export function snapToBar(date: string, barDates: string[]): string | null {
  if (barDates.length === 0) return null;
  let lo = 0;
  let hi = barDates.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (barDates[mid]! < date) lo = mid + 1;
    else hi = mid;
  }
  return barDates[lo] ?? barDates[barDates.length - 1]!;
}

/** Events grouped by the bar date their marker sits on. */
export function groupEventsByBar(events: EventItem[], barDates: string[], types: readonly string[]): Map<string, EventItem[]> {
  const groups = new Map<string, EventItem[]>();
  for (const e of events) {
    if (!types.includes(e.type)) continue;
    const at = snapToBar(e.date, barDates);
    if (!at) continue;
    groups.set(at, [...(groups.get(at) ?? []), e]);
  }
  return groups;
}

const STYLE: Record<MarkerType, Omit<MarkerSpec, "id" | "time">> = {
  earnings: { position: "aboveBar", shape: "circle", color: THEME.accent, size: 1.4, text: "E" },
  "8k": { position: "aboveBar", shape: "square", color: THEME.ink, size: 1 },
  news: { position: "aboveBar", shape: "arrowUp", color: THEME.up, size: 1 },
  periodic_filing: { position: "belowBar", shape: "triangle", color: THEME.muted, size: 1 },
  insider: { position: "belowBar", shape: "circle", color: THEME.faint, size: 0.6 },
};

/**
 * Up to two markers per bar date, one above the line and one below, each styled by the
 * highest-priority event type on that side. Some companies (NVDA) file their 10-Q the same day as
 * their earnings release, so a single marker per day would hide the 10-Q.
 */
export function buildMarkers(groups: Map<string, EventItem[]>): MarkerSpec[] {
  return [...groups.entries()]
    .flatMap(([time, events]) =>
      (["aboveBar", "belowBar"] as const).flatMap((position) => {
        const top = MARKER_TYPES.find((t) => STYLE[t].position === position && events.some((e) => e.type === t));
        if (!top) return [];
        const down = top === "news" && (events.find((e) => e.type === "news")?.move?.pct ?? 0) < 0;
        return [{ id: time, time, ...STYLE[top], ...(down ? { shape: "arrowDown" as const, color: THEME.down } : {}) }];
      }),
    )
    .sort((a, b) => a.time.localeCompare(b.time));
}

/** First date of the visible window for a range button, given the last bar date. */
export function rangeStart(range: ChartRange, lastDate: string, firstDate: string): string {
  const d = new Date(`${lastDate}T00:00:00Z`);
  switch (range) {
    case "1M":
      d.setUTCMonth(d.getUTCMonth() - 1);
      break;
    case "3M":
      d.setUTCMonth(d.getUTCMonth() - 3);
      break;
    case "6M":
      d.setUTCMonth(d.getUTCMonth() - 6);
      break;
    case "YTD":
      d.setUTCMonth(0, 1);
      break;
    case "1Y":
      return firstDate;
  }
  const start = d.toISOString().slice(0, 10);
  return start < firstDate ? firstDate : start;
}
