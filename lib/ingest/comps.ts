import "server-only";
import { eodAvailableAt, lastCompletedSession } from "../calendar/market";
import type { Queryable } from "../db/client";
import { fillSeats } from "../comps/allocate";
import { namesMatch } from "../comps/names";
import { manualPeerSource, normalizeTicker, type PeerPick, type PeerSource } from "../comps/peer-sources";
import { logger } from "../log";
import { MarketstackBudgetError } from "../providers/marketstack/budget";
import { PRICE_LIMIT_NOTE } from "../ui/format";
import { ingestTicker, type IngestDeps } from "./ingest-ticker";
import { claimIngest, releaseIngest } from "./lock";
import { lastBarDate, upsertPriceBars } from "./prices";
import { FetchTracker, getRefreshEntry } from "./refresh-log";
import { upsertRows } from "./upsert";

const log = logger("comps");

/** A peer whose filings were checked this recently isn't re-ingested on a comps rebuild. */
const PEER_FILINGS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Comp sets past this age are rebuilt (spec: comp set lazy refresh 90 days). */
export const COMP_SET_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
/** Comps tables need at least this many priced peers to be useful; fewer still saves, with a warning. */
const MIN_PEERS = 3;

export interface CompsDeps extends IngestDeps {
  peerSource?: PeerSource;
}

export type BuildCompsResult =
  | { status: "ok"; ticker: string; peers: string[]; dropped: { ticker: string; reason: string }[]; priced: number; warnings: string[] }
  | { status: "no_peer_set" | "no_target" | "busy"; ticker: string };

export const compsLockKey = (ticker: string) => `comps:${ticker}`;

/**
 * Builds (or refreshes) a ticker's comp set: peer source -> fill each business line's seats with
 * its first usable candidates (a light ingest validates each: unknown, foreign, or fund tickers come
 * back unsupported and are dropped, and an AI pick must match the name EDGAR has for its ticker) ->
 * one latest-price call for peers that need it, using one metered request per peer -> comp_sets row.
 * Idempotent. The source is asked inside the lock, since an AI source may make a paid call.
 */
export async function buildComps(rawTicker: string, deps: CompsDeps): Promise<BuildCompsResult> {
  const ticker = normalizeTicker(rawTicker);
  const now = deps.now ?? (() => new Date());
  const { db } = deps;
  const source = deps.peerSource ?? manualPeerSource;

  const [target] = await db.query<{ name: string; sic_code: string | null; is_bank: boolean }>(
    "select name, sic_code, is_bank from tickers where ticker = $1",
    [ticker],
  );
  if (!target) return { status: "no_target", ticker };

  if (!(await claimIngest(db, compsLockKey(ticker), now()))) return { status: "busy", ticker };

  const tracker = new FetchTracker(now);
  const warnings: string[] = [];
  const dropped: { ticker: string; reason: string }[] = [];
  try {
    const selection = await source.select({ ticker, name: target.name, sicCode: target.sic_code, isBank: target.is_bank });
    if (!selection) {
      await releaseIngest(db, compsLockKey(ticker), now(), { status: "ok" });
      return { status: "no_peer_set", ticker };
    }

    // Peers the last build (same method, within 90 days) already rejected aren't re-checked:
    // the scope guard stores nothing for them, so re-checking would cost EDGAR calls every rebuild.
    const previous = await previousRejections(db, ticker, selection.method, now());

    // 1. Peers: dedupe, drop self, light-ingest (= validate) each, until every seat is filled.
    const requested: string[] = [];
    const seen = new Set<string>([ticker]);
    const accepted = new Map<string, PeerPick>();
    const accept = async (pick: PeerPick): Promise<boolean> => {
      const peer = normalizeTicker(pick.ticker);
      requested.push(peer);
      if (seen.has(peer)) {
        if (peer === ticker) dropped.push({ ticker: peer, reason: "the company itself" });
        // Named again for another line: listed once, under its first line, and pointed to from this one.
        const first = accepted.get(peer);
        if (first && pick.line && pick.line !== first.line && !first.alsoLines?.includes(pick.line)) first.alsoLines = [...(first.alsoLines ?? []), pick.line];
        return false;
      }
      seen.add(peer);
      let reason = previous.has(peer) ? "rejected on the previous build" : await ensurePeerIngested(db, peer, deps, now());
      if (!reason && selection.method === "llm") reason = await nameMismatch(db, peer, pick.name);
      if (reason) dropped.push({ ticker: peer, reason });
      else accepted.set(peer, pick);
      return !reason;
    };
    const chosen = await fillSeats(
      selection.groups.map((g) => ({ seats: g.seats, share: g.line?.sharePct ?? 1, candidates: g.candidates })),
      accept,
    );
    const kept: PeerPick[] = chosen.flat().map((p) => ({ ...p, ticker: normalizeTicker(p.ticker) }));
    for (const d of dropped) warnings.push(`Dropped peer ${d.ticker}: ${d.reason}.`);
    // A transient failure isn't a rejection: don't remember it, so the next build retries the peer.
    const retryable = new Set(dropped.filter((d) => d.reason.includes("will retry")).map((d) => d.ticker));
    if (kept.length < MIN_PEERS) warnings.push(`Only ${kept.length} usable peers.`);

    // 2. Latest close for every peer that needs one: one HTTP call, one metered request per peer.
    const { priced, needPrice } = await pricePeers(kept.map((p) => p.ticker), deps, tracker, warnings, now());

    // 3. The comp set itself.
    await upsertRows(
      db,
      {
        table: "comp_sets",
        columns: ["ticker", "peers", "requested_peers", "method", "peer_details", "business_lines", "other_competitors", "chosen_at"],
        conflict: ["ticker"],
      },
      [[
        ticker,
        kept.map((p) => p.ticker),
        requested.filter((p) => !retryable.has(p)),
        selection.method,
        JSON.stringify(kept),
        JSON.stringify(selection.groups.flatMap((g) => (g.line ? [{ ...g.line, seats: g.seats }] : []))),
        JSON.stringify(selection.otherCompetitors),
        selection.chosenAt ?? now().toISOString(),
      ]],
    );

    await tracker.flush(db);
    await releaseIngest(db, compsLockKey(ticker), now(), { status: "ok" });
    log.info("built", { ticker, method: selection.method, peers: kept.length, dropped: dropped.length, priced: needPrice.length });
    return { status: "ok", ticker, peers: kept.map((p) => p.ticker), dropped, priced, warnings };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await tracker.flush(db).catch(() => undefined);
    await releaseIngest(db, compsLockKey(ticker), now(), { status: "error", error: message }).catch(() => undefined);
    throw e;
  }
}

/** A drop reason when EDGAR's name for the ticker isn't the company the AI meant, else null. */
async function nameMismatch(db: Queryable, peer: string, given: string): Promise<string | null> {
  const [row] = await db.query<{ name: string }>("select name from tickers where ticker = $1", [peer]);
  return row && !namesMatch(given, row.name) ? `named "${given}", but ${peer} is ${row.name}` : null;
}

/** One latest-price call for whichever of these tickers are due (one metered request each). No call if none are. */
async function pricePeers(tickers: string[], deps: CompsDeps, tracker: FetchTracker, warnings: string[], now: Date): Promise<{ priced: number; needPrice: string[] }> {
  const { db } = deps;
  const needPrice: string[] = [];
  for (const t of tickers) if (await peerNeedsPrice(db, t, now)) needPrice.push(t);
  let priced = 0;
  if (needPrice.length > 0) {
    try {
      const res = await deps.marketstack.getLatestBatch(needPrice);
      for (const t of needPrice) tracker.record("marketstack", `eod-latest:${t}`, "ok", null, null);
      await db.tx(async (q) => {
        for (const t of needPrice) priced += await upsertPriceBars(q, t, res.barsByTicker.get(t) ?? [], res.source);
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      for (const t of needPrice) tracker.record("marketstack", `eod-latest:${t}`, "error", null, msg);
      warnings.push(e instanceof MarketstackBudgetError ? PRICE_LIMIT_NOTE : `Peer prices not refreshed: ${msg}`);
    }
  }
  return { priced, needPrice };
}

export type AddPeerResult =
  | { status: "ok"; ticker: string; name: string; hasPrice: boolean }
  | { status: "rejected"; ticker: string; reason: string };

/**
 * Readies a ticker a reader typed into the Comps tab: same validation and light ingest as a comps
 * peer, plus its latest close if due. Limited by data freshness, so a repeat add costs nothing.
 */
export async function addPeer(rawTicker: string, deps: CompsDeps): Promise<AddPeerResult> {
  const ticker = rawTicker.trim().toUpperCase();
  const now = deps.now ?? (() => new Date());
  const reason = await ensurePeerIngested(deps.db, ticker, deps, now());
  if (reason) return { status: "rejected", ticker, reason };
  const tracker = new FetchTracker(now);
  await pricePeers([ticker], deps, tracker, [], now());
  await tracker.flush(deps.db);
  const [row] = await deps.db.query<{ name: string; has_price: boolean }>(
    "select name, exists (select 1 from price_bars p where p.ticker = t.ticker) as has_price from tickers t where ticker = $1",
    [ticker],
  );
  return { status: "ok", ticker, name: row?.name ?? ticker, hasPrice: row?.has_price ?? false };
}

async function previousRejections(db: Queryable, ticker: string, method: string, now: Date): Promise<Set<string>> {
  const [row] = await db.query<{ peers: string[]; requested_peers: string[]; method: string; updated_at: string }>(
    "select peers, requested_peers, method, updated_at from comp_sets where ticker = $1",
    [ticker],
  );
  if (!row || row.method !== method || now.getTime() - Date.parse(row.updated_at) > COMP_SET_MAX_AGE_MS) return new Set();
  const kept = new Set(row.peers);
  return new Set(row.requested_peers.filter((p) => p !== ticker && !kept.has(p)));
}

/**
 * Light-ingests a peer unless its last ingest finished recently. Returns a drop reason, or null
 * if usable. A peer whose ingest fails is dropped from this build (and retried on the next one)
 * rather than failing the whole comp set.
 */
export async function ensurePeerIngested(db: Queryable, peer: string, deps: CompsDeps, now: Date): Promise<string | null> {
  // The ingest row (not the submissions fetch) marks a complete run: a run that fails partway
  // still logs its successful submissions fetch.
  const lastIngest = await getRefreshEntry(db, "ingest", peer);
  if (lastIngest?.status === "ok" && now.getTime() - Date.parse(lastIngest.last_fetched_at) < PEER_FILINGS_MAX_AGE_MS) {
    return null;
  }
  const known = (await db.query("select 1 from tickers where ticker = $1", [peer])).length > 0;
  let result: Awaited<ReturnType<typeof ingestTicker>>;
  try {
    result = await ingestTicker(peer, deps, { mode: "peer" });
  } catch (e) {
    log.warn("peer ingest failed", { peer, error: e instanceof Error ? e.message : String(e) });
    return "data couldn't be loaded (will retry)";
  }
  switch (result.status) {
    case "ok":
      return null;
    case "busy":
      return known ? null : "still loading";
    case "not_found":
      return "not in EDGAR's ticker list";
    case "unsupported":
      return result.reason === "foreign_filer" ? "foreign filer (not supported yet)" : "no 10-K/10-Q filings";
  }
}

/** True when a newer session's close should exist and nobody has asked for it since it became available. */
export async function peerNeedsPrice(db: Queryable, peer: string, now: Date): Promise<boolean> {
  const session = lastCompletedSession(now);
  const last = await lastBarDate(db, peer);
  if (last && last >= session) return false;
  const availableAt = eodAvailableAt(session).getTime();
  for (const key of [`eod-latest:${peer}`, `eod:${peer}`]) {
    const entry = await getRefreshEntry(db, "marketstack", key);
    if (entry?.status === "ok" && Date.parse(entry.last_fetched_at) >= availableAt) return false;
  }
  return true;
}
