/** Pure helpers for 'YYYY-MM-DD' calendar dates, computed in UTC so local time zones never shift a day. */

export const toDate = (ymd: string) => new Date(`${ymd}T00:00:00Z`);
export const toYmd = (d: Date) => d.toISOString().slice(0, 10);

export function addDays(ymd: string, days: number): string {
  const d = toDate(ymd);
  d.setUTCDate(d.getUTCDate() + days);
  return toYmd(d);
}

export function daysBetween(fromYmd: string, toYmdStr: string): number {
  return Math.round((toDate(toYmdStr).getTime() - toDate(fromYmd).getTime()) / 86_400_000);
}

/** Date for (year, month 1-12, day), clamping the day to the month's length (e.g. Feb 29 -> 28). */
export function ymdClamped(year: number, month: number, day: number): string {
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return toYmd(new Date(Date.UTC(year, month - 1, Math.min(day, last))));
}
