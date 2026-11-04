import { describe, expect, it } from "vitest";
import type { EventItem } from "@/lib/data/read-overview";
import { buildMarkers, groupEventsByBar, rangeStart, snapToBar, toLinePoints } from "@/lib/ui/chart-data";
import {
  formatChange,
  formatDate,
  formatMetric,
  formatMoney,
  formatMultiple,
  formatPercent,
  formatPerShare,
  formatPrice,
  formatTimestampEt,
  periodLabel,
} from "@/lib/ui/format";

describe("format", () => {
  it("money in compact units with a real minus sign", () => {
    expect(formatMoney(102_466_000_000)).toBe("$102.5B");
    expect(formatMoney(416_161_000_000)).toBe("$416.2B");
    expect(formatMoney(-1_204_000_000)).toBe("−$1.20B");
    expect(formatMoney(446_224_000)).toBe("$446.2M");
    expect(formatMoney(3_600_000_000_000)).toBe("$3.60T");
    expect(formatMoney(null)).toBe("—");
  });

  it("per-share, prices, shares", () => {
    expect(formatPerShare(1.84)).toBe("$1.84");
    expect(formatPerShare(-0.5)).toBe("−$0.50");
    expect(formatPrice(347.725)).toBe("$347.73");
    expect(formatPrice(1234.5)).toBe("$1,234.50");
    expect(formatMetric("shares_outstanding", 14_840_000_000)).toBe("14.8B");
    expect(formatMetric("eps_diluted", 2.02)).toBe("$2.02");
    expect(formatMetric("revenue", 94_036_000_000)).toBe("$94.0B");
  });

  it("multiples and percents", () => {
    expect(formatMultiple(15.94)).toBe("15.9×");
    expect(formatMultiple(136.6)).toBe("137×");
    expect(formatMultiple(null)).toBe("—");
    expect(formatPercent(0.487)).toBe("48.7%");
    expect(formatPercent(-0.237)).toBe("−23.7%");
    expect(formatPercent(22.656)).toBe("2266%");
  });

  it("price change", () => {
    expect(formatChange(110, 100)).toEqual({ abs: "+10.00", pct: "+10.00%", direction: "up" });
    expect(formatChange(99, 100)).toEqual({ abs: "−1.00", pct: "−1.00%", direction: "down" });
  });

  it("calendar dates never shift a day, timestamps show ET", () => {
    expect(formatDate("2026-10-23")).toBe("Oct 23, 2026");
    expect(formatTimestampEt("2026-10-25T00:18:27.292Z")).toBe("Oct 24, 2026, 8:18 PM ET");
  });

  it("fiscal period labels", () => {
    expect(periodLabel(2025, "Q4")).toBe("Q4 FY25");
    expect(periodLabel(2026, "FY")).toBe("FY2026");
  });
});

const ev = (id: string, date: string, type: string): EventItem => ({
  id, date, type, title: id, sourceUrl: null, accessionNo: null, summary: null, move: null,
});

describe("chart data", () => {
  const bars = ["2026-06-08", "2026-06-11", "2026-06-12", "2026-06-16"];

  it("uses adjusted close when available", () => {
    expect(toLinePoints([{ date: "2026-01-02", close: 10, adjClose: 9.5 }, { date: "2026-01-05", close: 11, adjClose: null }])).toEqual([
      { time: "2026-01-02", value: 9.5 },
      { time: "2026-01-05", value: 11 },
    ]);
  });

  it("snaps events to the next bar (weekends, vendor gaps), or the last bar", () => {
    expect(snapToBar("2026-06-09", bars)).toBe("2026-06-11"); // vendor gap
    expect(snapToBar("2026-06-12", bars)).toBe("2026-06-12");
    expect(snapToBar("2026-06-13", bars)).toBe("2026-06-16"); // Saturday
    expect(snapToBar("2026-07-01", bars)).toBe("2026-06-16"); // after the last bar
    expect(snapToBar("2026-01-01", [])).toBeNull();
  });

  it("groups by bar date, filters types, and styles by the top event type", () => {
    const events = [ev("a", "2026-06-09", "insider"), ev("b", "2026-06-10", "earnings"), ev("c", "2026-06-16", "8k"), ev("d", "2026-06-16", "insider")];
    const groups = groupEventsByBar(events, bars, ["earnings", "8k", "insider"]);
    expect([...groups.keys()]).toEqual(["2026-06-11", "2026-06-16"]);
    expect(groups.get("2026-06-11")!.map((e) => e.id)).toEqual(["a", "b"]);

    const markers = buildMarkers(groups);
    expect(markers.map((m) => [m.id, m.shape, m.position])).toEqual([
      ["2026-06-11", "circle", "aboveBar"], // earnings
      ["2026-06-11", "circle", "belowBar"], // insider, the same day: below the line, so both show
      ["2026-06-16", "square", "aboveBar"],
      ["2026-06-16", "circle", "belowBar"],
    ]);
    expect(groupEventsByBar(events, bars, ["earnings"]).size).toBe(1);
  });

  it("shows a 10-Q filed the same day as earnings (how NVDA files), not just the earnings marker", () => {
    const groups = groupEventsByBar([ev("e", "2026-08-26", "earnings"), ev("q", "2026-08-26", "periodic_filing")], ["2026-08-26"], ["earnings", "periodic_filing"]);
    expect(buildMarkers(groups).map((m) => m.shape)).toEqual(["circle", "triangle"]);
  });

  it("a day with earnings and an 8-K shares one marker above the line", () => {
    const groups = groupEventsByBar([ev("e", "2026-08-26", "earnings"), ev("k", "2026-08-26", "8k")], ["2026-08-26"], ["earnings", "8k"]);
    expect(buildMarkers(groups).map((m) => m.shape)).toEqual(["circle"]);
  });

  it("range starts", () => {
    expect(rangeStart("1M", "2026-10-23", "2025-10-27")).toBe("2026-09-23");
    expect(rangeStart("YTD", "2026-10-23", "2025-10-27")).toBe("2026-01-01");
    expect(rangeStart("1Y", "2026-10-23", "2025-10-27")).toBe("2025-10-27");
    expect(rangeStart("6M", "2026-10-23", "2026-06-12")).toBe("2026-06-12"); // short history
  });
});
