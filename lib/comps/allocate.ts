/** A business line with at least this share of revenue always gets a peer, if there are seats enough. */
export const MIN_SHARE_FOR_SEAT_PCT = 5;

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/**
 * Shares out a comp set's seats by revenue share (largest remainder). Every line with at least 5%
 * of revenue gets a seat; smaller lines only get one if seats are left over.
 * E.g. shares [55, 30, 8, 7] over 7 seats -> [3, 2, 1, 1].
 */
export function allocateSeats(shares: number[], seats: number): number[] {
  if (seats <= 0 || shares.length === 0) return shares.map(() => 0);
  const clean = shares.map((s) => (Number.isFinite(s) && s > 0 ? s : 0));
  const total = sum(clean);
  if (total === 0) return shares.map((_, i) => Math.floor(seats / shares.length) + (i < seats % shares.length ? 1 : 0));

  const quota = clean.map((s) => (s / total) * seats);
  const out = quota.map((q, i) => Math.max(Math.floor(q), (clean[i]! / total) * 100 >= MIN_SHARE_FOR_SEAT_PCT ? 1 : 0));
  // More big lines than seats: take seats back from the lines furthest over their quota, smallest lines first on a tie.
  while (sum(out) > seats) {
    let over = -1;
    for (let i = 0; i < out.length; i++) if (out[i]! > 0 && (over < 0 || out[i]! - quota[i]! >= out[over]! - quota[over]!)) over = i;
    out[over]!--;
  }
  while (sum(out) < seats) {
    let under = 0;
    for (let i = 1; i < out.length; i++) if (quota[i]! - out[i]! > quota[under]! - out[under]!) under = i;
    out[under]!++;
  }
  return out;
}

export interface SeatGroup<T> {
  seats: number;
  /** Revenue share, used to hand out seats another group couldn't fill. */
  share: number;
  /** Best first. */
  candidates: T[];
}

/**
 * Fills each group's seats with its first acceptable candidates, in order. A seat a group can't
 * fill goes to the group whose revenue share is least covered by peers so far. Returns the accepted
 * candidates per group. `accept` is called at most once per candidate.
 */
export async function fillSeats<T>(groups: SeatGroup<T>[], accept: (candidate: T) => Promise<boolean>): Promise<T[][]> {
  const chosen = groups.map((): T[] => []);
  const next = groups.map(() => 0);
  const take = async (g: number): Promise<boolean> => {
    const list = groups[g]!.candidates;
    while (next[g]! < list.length) {
      const candidate = list[next[g]!]!;
      next[g] = next[g]! + 1;
      if (await accept(candidate)) {
        chosen[g]!.push(candidate);
        return true;
      }
    }
    return false;
  };

  for (let g = 0; g < groups.length; g++) while (chosen[g]!.length < groups[g]!.seats && (await take(g)));

  const totalSeats = sum(groups.map((g) => g.seats));
  const totalShare = sum(groups.map((g) => Math.max(g.share, 0))) || 1;
  let open = totalSeats - sum(chosen.map((c) => c.length));
  while (open > 0) {
    let best = -1;
    let bestGap = -Infinity;
    for (let g = 0; g < groups.length; g++) {
      if (next[g]! >= groups[g]!.candidates.length) continue;
      const gap = (Math.max(groups[g]!.share, 0) / totalShare) * totalSeats - chosen[g]!.length;
      if (gap > bestGap) [best, bestGap] = [g, gap];
    }
    if (best < 0) break;
    if (await take(best)) open--;
  }
  return chosen;
}
