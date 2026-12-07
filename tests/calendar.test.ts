import { describe, expect, it } from "vitest";
import {
  classifyDuration,
  fiscalLabel,
  fiscalYearFor,
  nominalQuarterEnds,
  parseFiscalYearEnd,
} from "@/lib/calendar/fiscal";
import { eodAvailableAt, isTradingDay, lastCompletedSession } from "@/lib/calendar/market";

const AAPL = parseFiscalYearEnd("0926");
const NVDA = parseFiscalYearEnd("0131");
const DEC = parseFiscalYearEnd("1231");

describe("fiscal labels", () => {
  it("AAPL: late-September year end", () => {
    expect(fiscalLabel("2025-09-27", AAPL)).toEqual({ fiscalYear: 2025, fiscalPeriod: "Q4" });
    expect(fiscalLabel("2025-12-27", AAPL)).toEqual({ fiscalYear: 2026, fiscalPeriod: "Q1" });
    expect(fiscalLabel("2026-03-28", AAPL)).toEqual({ fiscalYear: 2026, fiscalPeriod: "Q2" });
    expect(fiscalLabel("2026-06-27", AAPL)).toEqual({ fiscalYear: 2026, fiscalPeriod: "Q3" });
    expect(fiscalYearFor("2022-09-24", AAPL)).toBe(2022);
    expect(fiscalYearFor("2023-09-30", AAPL)).toBe(2023); // 53-week year ends after the nominal date
  });

  it("NVDA: late-January year end labels run a year ahead", () => {
    expect(fiscalLabel("2026-01-25", NVDA)).toEqual({ fiscalYear: 2026, fiscalPeriod: "Q4" });
    expect(fiscalLabel("2026-04-26", NVDA)).toEqual({ fiscalYear: 2027, fiscalPeriod: "Q1" });
    expect(fiscalLabel("2026-07-26", NVDA)).toEqual({ fiscalYear: 2027, fiscalPeriod: "Q2" });
    expect(fiscalLabel("2025-10-26", NVDA)).toEqual({ fiscalYear: 2026, fiscalPeriod: "Q3" });
  });

  it("calendar-year filers, including 52/53-week years that end in early January", () => {
    expect(fiscalLabel("2025-12-31", DEC)).toEqual({ fiscalYear: 2025, fiscalPeriod: "Q4" });
    expect(fiscalLabel("2026-03-31", DEC)).toEqual({ fiscalYear: 2026, fiscalPeriod: "Q1" });
    expect(fiscalYearFor("2021-01-02", DEC)).toBe(2020);
  });

  it("an early-January nominal year end (EDGAR '0102', e.g. DAR) labels by the prior December", () => {
    const DAR = parseFiscalYearEnd("0102");
    expect(DAR).toEqual({ month: 12, day: 31 });
    expect(fiscalLabel("2026-01-03", DAR)).toEqual({ fiscalYear: 2025, fiscalPeriod: "Q4" });
    expect(fiscalLabel("2026-04-04", DAR)).toEqual({ fiscalYear: 2026, fiscalPeriod: "Q1" });
    // Late-January year ends (NVDA, DELL, MRVL) are untouched.
    expect(parseFiscalYearEnd("0129")).toEqual({ month: 1, day: 29 });
  });

  it("classifies XBRL durations", () => {
    expect(classifyDuration("2025-06-29", "2025-09-27")).toBe("quarter");
    expect(classifyDuration("2025-09-28", "2026-03-28")).toBe("ytd_h1");
    expect(classifyDuration("2025-09-28", "2026-06-27")).toBe("ytd_9m");
    expect(classifyDuration("2024-09-29", "2025-09-27")).toBe("annual");
    expect(classifyDuration("2025-09-28", "2025-10-31")).toBeNull();
  });

  it("nominal quarter ends", () => {
    expect(nominalQuarterEnds(2026, DEC)).toEqual(["2026-03-31", "2026-06-30", "2026-09-30", "2026-12-31"]);
    expect(nominalQuarterEnds(2027, NVDA)).toEqual(["2026-04-30", "2026-07-31", "2026-10-31", "2027-01-31"]);
  });
});

describe("market calendar", () => {
  it("skips weekends and NYSE holidays", () => {
    expect(isTradingDay("2026-10-23")).toBe(true); // Fri
    expect(isTradingDay("2026-10-24")).toBe(false); // Sat
    expect(isTradingDay("2026-11-26")).toBe(false); // Thanksgiving
    expect(isTradingDay("2026-07-03")).toBe(false); // Independence Day observed
  });

  it("treats a session as complete at 6:30 p.m. ET", () => {
    // Thu 2026-10-22, 6:00 p.m. EDT -> previous session
    expect(lastCompletedSession(new Date("2026-10-22T22:00:00Z"))).toBe("2026-10-21");
    // Thu 2026-10-22, 6:45 p.m. EDT -> that day
    expect(lastCompletedSession(new Date("2026-10-22T22:45:00Z"))).toBe("2026-10-22");
    // Saturday -> Friday
    expect(lastCompletedSession(new Date("2026-10-24T22:00:00Z"))).toBe("2026-10-23");
    // Monday after Thanksgiving week, 9 a.m. EST -> Friday 11/27
    expect(lastCompletedSession(new Date("2026-11-30T14:00:00Z"))).toBe("2026-11-27");
  });

  it("computes the availability instant in both EDT and EST", () => {
    expect(eodAvailableAt("2026-10-23").toISOString()).toBe("2026-10-23T22:30:00.000Z");
    expect(eodAvailableAt("2026-12-04").toISOString()).toBe("2026-12-04T23:30:00.000Z");
  });
});

describe("effectiveFiscalYearEnd", () => {
  it("keeps EDGAR's year end when the latest 10-K agrees, allowing for 52/53-week years", async () => {
    const { effectiveFiscalYearEnd } = await import("@/lib/calendar/fiscal");
    expect(effectiveFiscalYearEnd("0131", "2026-01-25")).toEqual({ month: 1, day: 31 }); // NVDA
    expect(effectiveFiscalYearEnd("0926", "2025-09-27")).toEqual({ month: 9, day: 26 }); // AAPL
    expect(effectiveFiscalYearEnd("1231", "2026-01-02")).toEqual({ month: 12, day: 31 }); // 53-week year
    expect(effectiveFiscalYearEnd("1231", null)).toEqual({ month: 12, day: 31 });
  });

  it("follows the latest 10-K when EDGAR's date is wrong or not in use yet", async () => {
    const { effectiveFiscalYearEnd } = await import("@/lib/calendar/fiscal");
    expect(effectiveFiscalYearEnd("0119", "2025-12-31")).toEqual({ month: 12, day: 31 }); // BRO: EDGAR shows 0119
    expect(effectiveFiscalYearEnd("1231", "2026-06-30")).toEqual({ month: 6, day: 30 }); // AMCR: moving to December
    expect(effectiveFiscalYearEnd("1231", "2025-07-31")).toEqual({ month: 7, day: 31 }); // FERG: same
  });
});
