import { addDays } from "./dates";

/**
 * NYSE trading calendar. Holidays are listed explicitly through 2027; outside that range only
 * weekends are skipped (extend the list yearly).
 */
const NYSE_HOLIDAYS = new Set([
  // 2025
  "2025-01-01", "2025-01-09", "2025-01-20", "2025-02-17", "2025-04-18", "2025-05-26",
  "2025-06-19", "2025-07-04", "2025-09-01", "2025-11-27", "2025-12-25",
  // 2026
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19",
  "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
  // 2027
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18",
  "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
]);

/** End-of-day bars are published after the close; treat a session as complete at 6:30 p.m. ET. */
const EOD_AVAILABLE_ET = { hour: 18, minute: 30 };

export function isTradingDay(ymd: string): boolean {
  const dow = new Date(`${ymd}T12:00:00Z`).getUTCDay();
  return dow !== 0 && dow !== 6 && !NYSE_HOLIDAYS.has(ymd);
}

export function previousTradingDay(ymd: string): string {
  let d = addDays(ymd, -1);
  while (!isTradingDay(d)) d = addDays(d, -1);
  return d;
}

/** Wall-clock date and minutes-past-midnight in New York for an instant. */
export function easternParts(now: Date): { ymd: string; minutes: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return { ymd: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

/** The most recent session whose end-of-day bar should be available at `now`. */
export function lastCompletedSession(now: Date): string {
  const { ymd, minutes } = easternParts(now);
  const ready = minutes >= EOD_AVAILABLE_ET.hour * 60 + EOD_AVAILABLE_ET.minute;
  return isTradingDay(ymd) && ready ? ymd : previousTradingDay(ymd);
}

/** UTC instant at which a session's end-of-day bar becomes available (6:30 p.m. ET that day). */
export function eodAvailableAt(sessionYmd: string): Date {
  // Find the UTC offset for that date in New York (EDT -4 or EST -5).
  const noonUtc = new Date(`${sessionYmd}T12:00:00Z`);
  const { minutes } = easternParts(noonUtc);
  const offsetMinutes = 12 * 60 - minutes; // 240 (EDT) or 300 (EST)
  const t = Date.UTC(
    Number(sessionYmd.slice(0, 4)),
    Number(sessionYmd.slice(5, 7)) - 1,
    Number(sessionYmd.slice(8, 10)),
    EOD_AVAILABLE_ET.hour,
    EOD_AVAILABLE_ET.minute,
  );
  return new Date(t + offsetMinutes * 60_000);
}
