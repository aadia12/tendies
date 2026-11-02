import "server-only";
import {
  columnsFor,
  computeMultiples,
  summarize,
  type CompanyInputs,
  type CompanyMultiples,
  type CompsKind,
  type MultipleKey,
} from "../comps/multiples";
import type { PeerPick, PeerSource } from "../comps/peer-sources";
import type { Queryable } from "../db/client";
import { COMP_SET_MAX_AGE_MS, compsLockKey, peerNeedsPrice } from "../ingest/comps";
import type { CompsAnalysis } from "../ingest/comps-analysis";
import { getRefreshEntry } from "../ingest/refresh-log";

const FLOW_METRICS = [
  "revenue", "eps_diluted", "gross_profit", "cost_of_revenue", "operating_income", "net_income",
  "net_income_to_common", "shares_diluted_weighted",
];
const INSTANT_METRICS = ["shares_outstanding", "long_term_debt", "cash_and_equivalents", "short_term_investments", "stockholders_equity", "preferred_equity"];

export interface CompsData {
  method: string;
  updatedAt: string;
  kind: CompsKind;
  columns: readonly MultipleKey[];
  target: CompanyMultiples;
  peers: (CompanyMultiples & { rationale: string })[];
  medians: Record<MultipleKey, number | null>;
  vsMedian: Partial<Record<MultipleKey, number | null>>;
  /** Oldest price date in the table, so the card never overstates freshness. */
  asOf: string | null;
}

export type CompsAnalysisView =
  | { status: "ready"; analysis: CompsAnalysis }
  | { status: "pending" }
  | { status: "insufficient_data" }
  | { status: "unavailable" };

export type CompsView =
  | { status: "ready"; refreshing: boolean; data: CompsData; analysis: CompsAnalysisView }
  | { status: "building" }
  | { status: "error"; detail: string }
  | { status: "no_peer_set" };

type CompSetRow = { peers: string[]; requested_peers: string[]; method: string; peer_details: PeerPick[]; updated_at: string };

export async function readCompSet(q: Queryable, ticker: string): Promise<CompSetRow | null> {
  const [row] = await q.query<CompSetRow>(
    "select peers, requested_peers, method, peer_details, updated_at from comp_sets where ticker = $1",
    [ticker],
  );
  return row ?? null;
}

async function loadInputs(q: Queryable, tickers: string[], names: Map<string, string>): Promise<Map<string, CompanyInputs>> {
  const [prices, flows, instants] = await Promise.all([
    q.query<{ ticker: string; date: string; close: number }>(
      "select distinct on (ticker) ticker, date, close from price_bars where ticker = any($1::text[]) order by ticker, date desc",
      [tickers],
    ),
    q.query<{ ticker: string; metric: string; period_type: string; fiscal_year: number; fiscal_period: string; period_end: string; value: number }>(
      `select ticker, metric, period_type, fiscal_year, fiscal_period, period_end, value from financial_facts
       where ticker = any($1::text[]) and metric = any($2::text[]) and period_type in ('quarter', 'annual')`,
      [tickers, FLOW_METRICS],
    ),
    q.query<{ ticker: string; metric: string; period_end: string; value: number }>(
      `select ticker, metric, period_end, value from financial_facts
       where ticker = any($1::text[]) and metric = any($2::text[]) and period_type = 'instant'`,
      [tickers, INSTANT_METRICS],
    ),
  ]);
  const out = new Map<string, CompanyInputs>();
  for (const t of tickers) {
    const price = prices.find((p) => p.ticker === t);
    out.set(t, {
      ticker: t,
      name: names.get(t) ?? t,
      price: price?.close ?? null,
      priceDate: price?.date ?? null,
      quarters: flows
        .filter((f) => f.ticker === t && f.period_type === "quarter")
        .map((f) => ({ metric: f.metric, fiscalYear: f.fiscal_year, fiscalPeriod: f.fiscal_period, periodEnd: f.period_end, value: f.value })),
      annual: flows
        .filter((f) => f.ticker === t && f.period_type === "annual")
        .map((f) => ({ metric: f.metric, fiscalYear: f.fiscal_year, periodEnd: f.period_end, value: f.value })),
      instants: instants.filter((f) => f.ticker === t).map((f) => ({ metric: f.metric, periodEnd: f.period_end, value: f.value })),
    });
  }
  return out;
}

/** The comps table for a ticker, computed on read from stored facts and prices. Null if no comp set yet. */
export async function readComps(q: Queryable, ticker: string, targetName: string, isBank: boolean): Promise<CompsData | null> {
  const set = await readCompSet(q, ticker);
  if (!set) return null;
  const kind: CompsKind = isBank ? "bank" : "standard";
  const names = new Map<string, string>([[ticker, targetName], ...set.peer_details.map((p) => [p.ticker, p.name] as [string, string])]);
  const inputs = await loadInputs(q, [ticker, ...set.peers], names);

  const target = computeMultiples(inputs.get(ticker)!, kind);
  const peers = set.peers.map((p) => ({
    ...computeMultiples(inputs.get(p)!, kind),
    rationale: set.peer_details.find((d) => d.ticker === p)?.rationale ?? "",
  }));
  const { medians, vsMedian } = summarize(target, peers, kind);
  const dates = [target, ...peers].map((r) => r.priceDate).filter((d): d is string => !!d).sort();

  return {
    method: set.method,
    updatedAt: set.updated_at,
    kind,
    columns: columnsFor(kind),
    target,
    peers,
    medians,
    vsMedian,
    asOf: dates[0] ?? null,
  };
}

/**
 * Whether the comps job should run: no comp set yet, the source's peer list changed (e.g. the
 * manual table was edited), the set is past 90 days, or a peer's latest close is due.
 */
export async function compsNeedsBuild(
  q: Queryable,
  ticker: string,
  subject: { name: string; sicCode: string | null; isBank: boolean },
  source: PeerSource,
  now: Date,
): Promise<{ needed: boolean; hasPeerSet: boolean }> {
  const picks = await source.pick({ ticker, ...subject });
  if (!picks) return { needed: false, hasPeerSet: false };
  const set = await readCompSet(q, ticker);
  if (!set) return { needed: true, hasPeerSet: true };
  const requested = picks.map((p) => p.ticker.trim().toUpperCase());
  const sourceChanged =
    set.method !== source.method ||
    requested.length !== set.requested_peers.length ||
    requested.some((p, i) => p !== set.requested_peers[i]);
  if (sourceChanged) return { needed: true, hasPeerSet: true };
  if (now.getTime() - Date.parse(set.updated_at) > COMP_SET_MAX_AGE_MS) return { needed: true, hasPeerSet: true };
  for (const p of set.peers) if (await peerNeedsPrice(q, p, now)) return { needed: true, hasPeerSet: true };
  return { needed: false, hasPeerSet: true };
}

export async function compsBuildError(q: Queryable, ticker: string): Promise<string | null> {
  const entry = await getRefreshEntry(q, "ingest", compsLockKey(ticker));
  return entry?.status === "error" ? "Couldn't gather peer data. It will retry on the next visit." : null;
}
