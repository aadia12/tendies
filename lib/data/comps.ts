import "server-only";
import { loadCompsInputs } from "../comps/inputs";
import { columnsFor, computeMultiples, summarize, type CompanyMultiples, type CompsKind, type MultipleKey } from "../comps/multiples";
import type { OtherCompetitor, PeerPick, PeerSource, StoredBusinessLine, StoredCompSet } from "../comps/peer-sources";
import type { Queryable } from "../db/client";
import { COMP_SET_MAX_AGE_MS, compsLockKey, peerNeedsPrice } from "../ingest/comps";
import type { CompsAnalysis } from "../ingest/comps-analysis";
import { getRefreshEntry } from "../ingest/refresh-log";

export interface CompsData {
  method: string;
  updatedAt: string;
  kind: CompsKind;
  columns: readonly MultipleKey[];
  target: CompanyMultiples;
  peers: (CompanyMultiples & { rationale: string; line: string | null; alsoLines: string[] })[];
  /** The business lines the AI matched peers to, most revenue first. Empty for hand-picked and custom sets. */
  lines: StoredBusinessLine[];
  /** When the stored peers were chosen. */
  chosenAt: string | null;
  /** Direct competitors that don't file with the SEC, named under the table. */
  otherCompetitors: OtherCompetitor[];
  medians: Record<MultipleKey, number | null>;
  vsMedian: Partial<Record<MultipleKey, number | null>>;
  /** Oldest price date in the table, so the card never overstates freshness. */
  asOf: string | null;
}

export type CompsAnalysisView =
  | { status: "ready"; analysis: CompsAnalysis }
  | { status: "pending" }
  | { status: "insufficient_data" }
  /** The reader changed the peers; analyses are written for the stored set only. */
  | { status: "custom" }
  | { status: "unavailable" };

export type CompsView =
  | { status: "ready"; refreshing: boolean; data: CompsData; analysis: CompsAnalysisView }
  | { status: "building" }
  | { status: "error"; detail: string }
  | { status: "no_peer_set" }
  /** Outside AI coverage (lib/coverage), so no peers are picked for it. */
  | { status: "not_covered" };

type CompSetRow = StoredCompSet & { peers: string[]; peer_details: PeerPick[]; business_lines: StoredBusinessLine[]; other_competitors: OtherCompetitor[] };

export async function readCompSet(q: Queryable, ticker: string): Promise<CompSetRow | null> {
  const [row] = await q.query<CompSetRow>(
    "select peers, requested_peers, method, peer_details, business_lines, other_competitors, chosen_at, updated_at from comp_sets where ticker = $1",
    [ticker],
  );
  return row ?? null;
}

/**
 * The comps table for a ticker, computed on read from stored facts and prices. Null if no comp set
 * yet. `customPeers` swaps in a reader's own peers (the Comps tab) without changing the stored set.
 */
export async function readComps(q: Queryable, ticker: string, targetName: string, isBank: boolean, customPeers?: string[]): Promise<CompsData | null> {
  const stored = await readCompSet(q, ticker);
  if (!stored && !customPeers) return null;
  const peers = customPeers ?? stored!.peers;
  const details = stored?.peer_details ?? [];
  const kind: CompsKind = isBank ? "bank" : "standard";
  const tickerNames = await q.query<{ ticker: string; name: string }>("select ticker, name from tickers where ticker = any($1::text[])", [peers]);
  const names = new Map<string, string>([
    ...tickerNames.map((r) => [r.ticker, r.name] as [string, string]),
    ...details.map((p) => [p.ticker, p.name] as [string, string]),
    [ticker, targetName],
  ]);
  const inputs = await loadCompsInputs(q, [ticker, ...peers], names);

  const target = computeMultiples(inputs.get(ticker)!, kind);
  const peerRows = peers.map((p) => ({
    ...computeMultiples(inputs.get(p)!, kind),
    rationale: details.find((d) => d.ticker === p)?.rationale ?? "",
    line: details.find((d) => d.ticker === p)?.line ?? null,
    alsoLines: details.find((d) => d.ticker === p)?.alsoLines ?? [],
  }));
  const { medians, vsMedian } = summarize(target, peerRows, kind);
  const dates = [target, ...peerRows].map((r) => r.priceDate).filter((d): d is string => !!d).sort();

  return {
    method: customPeers ? "custom" : stored!.method,
    updatedAt: stored?.updated_at ?? new Date(0).toISOString(),
    kind,
    columns: columnsFor(kind),
    target,
    peers: peerRows,
    lines: customPeers ? [] : (stored?.business_lines ?? []),
    chosenAt: customPeers ? null : (stored?.chosen_at ?? null),
    otherCompetitors: customPeers ? [] : (stored?.other_competitors ?? []),
    medians,
    vsMedian,
    asOf: dates[0] ?? null,
  };
}

/**
 * Whether the comps job should run: no comp set yet, the source says the stored set is out of date
 * (the manual table was edited, or a new 10-K is due an AI re-pick), the set is past 90 days, or a
 * peer's latest close is due. Never makes a paid call.
 */
export async function compsNeedsBuild(
  q: Queryable,
  ticker: string,
  subject: { name: string; sicCode: string | null; isBank: boolean },
  source: PeerSource,
  now: Date,
): Promise<{ needed: boolean; hasPeerSet: boolean }> {
  const set = await readCompSet(q, ticker);
  const { covered, changed } = await source.status({ ticker, ...subject }, set, now);
  if (!covered) return { needed: false, hasPeerSet: false };
  if (!set || changed) return { needed: true, hasPeerSet: true };
  if (now.getTime() - Date.parse(set.updated_at) > COMP_SET_MAX_AGE_MS) return { needed: true, hasPeerSet: true };
  for (const p of set.peers) if (await peerNeedsPrice(q, p, now)) return { needed: true, hasPeerSet: true };
  return { needed: false, hasPeerSet: true };
}

const MAX_CUSTOM_PEERS = 10;

/** ?peers=MSFT,GOOGL -> ["MSFT", "GOOGL"], without bad symbols, duplicates, or the company itself. Null if absent. */
export function parsePeerParam(param: string | undefined, ticker: string): string[] | null {
  if (param === undefined) return null;
  const tickers = param
    .split(",")
    .map((t) => t.trim().toUpperCase())
    .filter((t) => /^[A-Z.\-]{1,10}$/.test(t) && t !== ticker);
  return [...new Set(tickers)].slice(0, MAX_CUSTOM_PEERS);
}

/**
 * What the Comps tab shows: the regular view with no `wanted` list, otherwise a table of the
 * reader's picks (only tickers already stored; the Add button readies new ones). An AI analysis
 * belongs to the stored peer set, so a custom table shows the plain comparison instead.
 */
export async function readCustomComps(
  q: Queryable,
  ticker: string,
  name: string,
  isBank: boolean,
  wanted: string[] | null,
  regular: CompsView,
): Promise<{ view: CompsView; defaultPeers: string[]; peers: string[] }> {
  const defaultPeers = (await readCompSet(q, ticker))?.peers ?? [];
  if (regular.status === "building" || regular.status === "error") return { view: regular, defaultPeers, peers: defaultPeers };
  const isRegular = wanted === null || (wanted.length === defaultPeers.length && wanted.every((p, i) => p === defaultPeers[i]));
  if (isRegular && regular.status === "ready") return { view: regular, defaultPeers, peers: defaultPeers };

  const known = await q.query<{ ticker: string }>("select ticker from tickers where ticker = any($1::text[])", [wanted ?? []]);
  const peers = (wanted ?? []).filter((p) => known.some((k) => k.ticker === p));
  const data = await readComps(q, ticker, name, isBank, peers);
  return { view: { status: "ready", refreshing: false, data: data!, analysis: { status: "custom" } }, defaultPeers, peers };
}

export async function compsBuildError(q: Queryable, ticker: string): Promise<string | null> {
  const entry = await getRefreshEntry(q, "ingest", compsLockKey(ticker));
  return entry?.status === "error" ? "Couldn't gather peer data. It will retry on the next visit." : null;
}
