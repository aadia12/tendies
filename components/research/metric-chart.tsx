"use client";

/* Charting by TradingView Lightweight Charts. See price-chart.tsx for the attribution notice; keep `attributionLogo` enabled. */
import { ColorType, createChart, LineSeries, type IChartApi, type ISeriesApi, type Time } from "lightweight-charts";
import { useEffect, useRef } from "react";
import type { PeriodValues } from "@/lib/data/read-overview";
import { formatMetric } from "@/lib/ui/format";
import { THEME } from "@/lib/ui/theme";

/** One metric as a line over the reported periods. Periods without a value are skipped. */
export function MetricChart({ metric, periods }: { metric: string; periods: PeriodValues[] }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Line"> | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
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
      handleScroll: false,
      handleScale: false,
    });
    seriesRef.current = chart.addSeries(LineSeries, { color: THEME.accent, lineWidth: 2, pointMarkersVisible: true, priceLineVisible: false });
    chartRef.current = chart;
    return () => {
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    const series = seriesRef.current;
    if (!chart || !series) return;
    const points = periods.flatMap((p) => {
      const value = p.values[metric];
      return p.periodEnd && value != null ? [{ time: p.periodEnd as Time, value }] : [];
    });
    chart.applyOptions({ localization: { priceFormatter: (v: number) => formatMetric(metric, v) } });
    series.setData(points);
    chart.timeScale().fitContent();
  }, [metric, periods]);

  return <div ref={containerRef} className="h-56 w-full sm:h-64" />;
}
