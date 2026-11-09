"use client";

/*
 * Charting by TradingView Lightweight Charts. Attribution notice (from the library's NOTICE file):
 *
 *   TradingView Lightweight Charts™
 *   Copyright (с) 2025 TradingView, Inc. https://www.tradingview.com/
 *
 * The license also requires a link to https://www.tradingview.com/ on the page; the chart's
 * `attributionLogo` provides it. Keep it enabled.
 */
import {
  AreaSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type MouseEventParams,
  type SeriesMarker,
  type Time,
} from "lightweight-charts";
import { useEffect, useMemo, useRef, useState } from "react";
import { EventSummary } from "@/components/research/event-summary";
import { MoveReason } from "@/components/research/move-reason";
import { TriangleMarkers } from "@/components/research/triangle-markers";
import { ToggleGroup } from "@/components/ui/controls";
import type { EventItem } from "@/lib/data/read-overview";
import {
  CHART_RANGES,
  DEFAULT_MARKER_TYPES,
  MARKER_TYPES,
  buildMarkers,
  groupEventsByBar,
  rangeStart,
  toLinePoints,
  type Bar,
  type ChartRange,
  type MarkerType,
} from "@/lib/ui/chart-data";
import { EVENT_TYPE_LABELS, formatDate, formatPrice } from "@/lib/ui/format";
import { THEME } from "@/lib/ui/theme";

/** Fits inside a card, within the margins of both Letter and A4 paper. */
const PRINT_CHART_WIDTH = 630;

export function PriceChart({ bars, events, movesLoading = false }: { bars: Bar[]; events: EventItem[]; movesLoading?: boolean }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const markersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const trianglesRef = useRef<TriangleMarkers | null>(null);
  const groupsRef = useRef<Map<string, EventItem[]>>(new Map());

  const [range, setRange] = useState<ChartRange>("1Y");
  const [types, setTypes] = useState<MarkerType[]>(DEFAULT_MARKER_TYPES);
  const [selected, setSelected] = useState<string | null>(null);
  const [hover, setHover] = useState<{ date: string; value: number } | null>(null);

  // The page re-renders every few seconds while AI text loads, with a new but identical array each
  // time. Keying on the content keeps the chart from being rebuilt and flickering as people read.
  const lastBar = bars.at(-1);
  const barsKey = `${bars.length}:${bars[0]?.date}:${lastBar?.date}:${lastBar?.close}`;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const points = useMemo(() => toLinePoints(bars), [barsKey]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const barDates = useMemo(() => bars.map((b) => b.date), [barsKey]);
  const groups = useMemo(() => groupEventsByBar(events, barDates, types), [events, barDates, types]);
  const last = points.at(-1);

  // Create the chart once.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || points.length === 0) return;
    const chart = createChart(el, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: THEME.surface },
        textColor: THEME.muted,
        fontSize: 11,
        fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif",
        attributionLogo: true,
      },
      grid: { vertLines: { visible: false }, horzLines: { color: THEME.grid } },
      rightPriceScale: { borderColor: THEME.line },
      timeScale: { borderColor: THEME.line, fixLeftEdge: true, fixRightEdge: true },
      crosshair: {
        vertLine: { color: THEME.faint, labelBackgroundColor: THEME.ink },
        horzLine: { color: THEME.faint, labelBackgroundColor: THEME.ink },
      },
      handleScroll: { vertTouchDrag: false },
    });
    const series: ISeriesApi<"Area"> = chart.addSeries(AreaSeries, {
      lineColor: THEME.accent,
      topColor: THEME.accentFill,
      bottomColor: THEME.accentFillEnd,
      lineWidth: 2,
      priceLineVisible: false,
      priceFormat: { type: "price", precision: 2, minMove: 0.01 },
    });
    series.setData(points);
    markersRef.current = createSeriesMarkers(series, []);
    const triangles = new TriangleMarkers(THEME.muted);
    series.attachPrimitive(triangles);
    trianglesRef.current = triangles;

    chart.subscribeClick((p: MouseEventParams<Time>) => {
      const id = typeof p.hoveredObjectId === "string" ? p.hoveredObjectId : typeof p.time === "string" ? p.time : null;
      if (id && groupsRef.current.has(id)) setSelected(id);
    });
    chart.subscribeCrosshairMove((p: MouseEventParams<Time>) => {
      const d = p.seriesData.get(series);
      if (typeof p.time === "string" && d && "value" in d) setHover({ date: p.time, value: d.value });
      else setHover(null);
    });

    // Paper is narrower than the screen. Resizing the chart loses its view and doesn't always come
    // back, so printing zooms the finished drawing instead, keeping the range the reader chose.
    const beforePrint = () => {
      const [width, height] = [el.clientWidth, el.clientHeight];
      Object.assign(el.style, { width: `${width}px`, height: `${height}px`, zoom: String(Math.min(1, PRINT_CHART_WIDTH / width)) });
    };
    const afterPrint = () => {
      Object.assign(el.style, { width: "", height: "", zoom: "" });
    };
    window.addEventListener("beforeprint", beforePrint);
    window.addEventListener("afterprint", afterPrint);

    chartRef.current = chart;
    return () => {
      window.removeEventListener("beforeprint", beforePrint);
      window.removeEventListener("afterprint", afterPrint);
      chart.remove();
      chartRef.current = null;
      markersRef.current = null;
      trianglesRef.current = null;
    };
  }, [points]);

  // Markers follow the type toggles.
  useEffect(() => {
    groupsRef.current = groups;
    const markers = buildMarkers(groups);
    markersRef.current?.setMarkers(markers.filter((m) => m.shape !== "triangle") as SeriesMarker<Time>[]);
    const valueAt = new Map(points.map((p) => [p.time, p.value]));
    trianglesRef.current?.setPoints(markers.filter((m) => m.shape === "triangle").map((m) => ({ time: m.time, value: valueAt.get(m.time) ?? 0 })));
  }, [groups, points]);

  // Visible window follows the range buttons.
  useEffect(() => {
    const chart = chartRef.current;
    const first = points[0];
    if (!chart || !first || !last) return;
    chart.timeScale().setVisibleRange({ from: rangeStart(range, last.time, first.time), to: last.time });
  }, [range, points, last]);

  if (points.length === 0) {
    return <p className="py-16 text-center text-sm text-muted">No price history yet.</p>;
  }

  const shown = hover ?? (last ? { date: last.time, value: last.value } : null);
  const selectedEvents = selected ? (groups.get(selected) ?? []) : [];

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3 print:hidden">
        <ToggleGroup
          label="Chart range"
          options={CHART_RANGES.map((r) => ({ value: r, label: r }))}
          isOn={(r) => r === range}
          onToggle={setRange}
        />
        <ToggleGroup
          label="Chart markers"
          options={MARKER_TYPES.map((t) => ({ value: t, label: EVENT_TYPE_LABELS[t] ?? t }))}
          isOn={(t) => types.includes(t)}
          onToggle={(t) => setTypes((cur) => (cur.includes(t) ? cur.filter((x) => x !== t) : [...cur, t]))}
        />
      </div>

      <div className="relative">
        {shown && (
          <div className="pointer-events-none absolute left-2 top-2 z-10 bg-surface/90 px-1.5 py-0.5 text-xs text-body">
            {formatDate(shown.date)} · <span className="font-medium text-ink">{formatPrice(shown.value)}</span>
          </div>
        )}
        <div ref={containerRef} className="h-72 w-full sm:h-80" />
      </div>

      <div className="mt-3 border-t border-line pt-3 print:border-t-0 print:pt-0">
        {selected && selectedEvents.length > 0 ? (
          <div>
            <div className="mb-2 flex items-center justify-between">
              <p className="text-xs font-medium uppercase tracking-wide text-muted">{formatDate(selected)}</p>
              <button type="button" onClick={() => setSelected(null)} className="text-xs text-muted hover:text-ink print:hidden">
                Close
              </button>
            </div>
            <ul className="divide-y divide-line">
              {selectedEvents.map((e) => (
                <li key={e.id} className="py-2">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                    <span className="text-sm text-ink">
                      <span className="mr-2 text-xs text-muted">{e.move ? `${e.move.pct > 0 ? "Up" : "Down"} ${Math.abs(e.move.pct)}%` : (EVENT_TYPE_LABELS[e.type] ?? e.type)}</span>
                      {!e.move && e.title}
                      {e.date !== selected && <span className="ml-2 text-xs text-muted">filed {formatDate(e.date)}</span>}
                    </span>
                    {e.sourceUrl && !e.move && (
                      <a href={e.sourceUrl} target="_blank" rel="noopener noreferrer" className="text-xs text-accent hover:underline">
                        View on SEC.gov ↗
                      </a>
                    )}
                  </div>
                  {e.move ? <MoveReason move={e.move} /> : <EventSummary eventId={e.id} initial={e.summary} />}
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="text-xs text-muted print:hidden">
            Click a marker for an AI summary of what happened. <span className="text-accent">E</span> earnings · ■ 8-K · <span style={{ color: THEME.up }}>↑</span>
            <span style={{ color: THEME.down }}>↓</span> big moves · ▲ 10-K / 10-Q · ● insider.
            {movesLoading && " Looking for news behind this stock's biggest moves…"}
          </p>
        )}
      </div>
    </div>
  );
}
