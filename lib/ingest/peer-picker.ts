import "server-only";
import { allocateSeats } from "../comps/allocate";
import { loadCompsInputs } from "../comps/inputs";
import { computeMultiples } from "../comps/multiples";
import { manualPeerSource, type PeerSelection, type PeerSource, type PeerSubject } from "../comps/peer-sources";
import type { Db, Queryable } from "../db/client";
import { hashLlmInput, type LlmClient } from "../llm/client";
import { cleanPeerPick, PEERS_MAX_TOKENS, PEERS_PROMPT_VERSION, PEERS_SYSTEM, peersPrompt, PeerPickSchema, type PeerPickContent } from "../llm/prompts/peers";
import { logger } from "../log";
import { readBusinessSource, type BusinessSource } from "./about-summary";
import { COMP_SET_MAX_AGE_MS } from "./comps";
import { failedRecently, insertSummary } from "./summaries";

const log = logger("peer-picker");

const PURPOSE = "peers";
/** Peers in an AI comp set, shared out across business lines by revenue. */
export const PEER_SEATS = 7;
/** Roughly what a pick costs, reserved against the monthly budget. */
const PICK_RESERVE_USD = 0.06;

const sig = (v: number | null) => (v == null ? null : Number(v.toPrecision(3)));

/** Only the filing text: a new 10-K or S-1 means a new pick, but a price move or a 10-Q doesn't. */
const pickHash = (company: string, s: BusinessSource) => hashLlmInput({ company, form: s.form, business: s.business, mdna: s.mdna });

interface StoredPick {
  content: PeerPickContent;
  input_hash: string;
  prompt_version: string;
  generated_at: string;
}

async function latestPick(q: Queryable, ticker: string): Promise<StoredPick | null> {
  const [row] = await q.query<{ content_json: PeerPickContent; input_hash: string; prompt_version: string; generated_at: string }>(
    "select content_json, input_hash, prompt_version, generated_at from ai_summaries where ticker = $1 and kind = 'peers' order by generated_at desc limit 1",
    [ticker],
  );
  return row ? { content: row.content_json, input_hash: row.input_hash, prompt_version: row.prompt_version, generated_at: row.generated_at } : null;
}

/** Each line gets seats by revenue share, and its candidates in the AI's order. */
export function selectionFromPick(content: PeerPickContent, chosenAt: string): PeerSelection {
  const clean = cleanPeerPick(content);
  const lines = clean.business_lines;
  const seats = allocateSeats(lines.map((l) => l.revenue_share_pct), PEER_SEATS);
  return {
    method: "llm",
    chosenAt,
    groups: lines.map((l, i) => ({
      line: { name: l.name, sharePct: l.revenue_share_pct, basis: l.basis, description: l.description },
      seats: seats[i]!,
      candidates: l.peers.map((p) => ({ ticker: p.ticker, name: p.name, rationale: p.rationale, line: l.name })),
    })),
    otherCompetitors: clean.other_competitors,
  };
}

/**
 * Comp sets picked by AI from the company's latest 10-K (or S-1): its business lines with their
 * revenue shares, then peers for each line ranked by industry, then U.S. listing, then size. One
 * Sonnet call per company per filing, reused for 90 days. Falls back to the hand-picked table when
 * AI can't run (no filing text, over budget, or a recent failure) and nothing was picked before.
 */
export function createLlmPeerSource(deps: { db: Db; llm: LlmClient; now?: () => Date; fallback?: PeerSource }): PeerSource {
  const { db, llm } = deps;
  const now = deps.now ?? (() => new Date());
  const fallback = deps.fallback ?? manualPeerSource;

  /** The stored pick for this filing and prompt, if it's recent enough to reuse. */
  const reusablePick = async (subject: PeerSubject, source: BusinessSource, at: Date) => {
    const pick = await latestPick(db, subject.ticker);
    const fresh =
      pick &&
      pick.input_hash === pickHash(subject.name, source) &&
      pick.prompt_version === PEERS_PROMPT_VERSION &&
      at.getTime() - Date.parse(pick.generated_at) <= COMP_SET_MAX_AGE_MS;
    return fresh ? pick : null;
  };
  const canCall = async (ticker: string, at: Date) => (await llm.hasBudgetFor(PICK_RESERVE_USD)) && !(await failedRecently(db, { purpose: PURPOSE, ticker }, at));

  return {
    method: "llm",

    async status(subject, stored, at) {
      const source = await readBusinessSource(db, subject.ticker);
      if (source) {
        const pick = await reusablePick(subject, source, at);
        // The stored set was built from this very pick.
        if (pick && stored?.method === "llm" && stored.chosen_at && Date.parse(stored.chosen_at) === Date.parse(pick.generated_at)) return { covered: true, changed: false };
        if (pick || (await canCall(subject.ticker, at))) return { covered: true, changed: true };
      }
      // No new AI pick possible right now: keep an AI set already stored, else use the fallback's.
      if (stored?.method === "llm") return { covered: true, changed: false };
      return fallback.status(subject, stored, at);
    },

    async select(subject) {
      const at = now();
      const source = await readBusinessSource(db, subject.ticker);
      if (source) {
        const stored = await reusablePick(subject, source, at);
        if (stored) return selectionFromPick(stored.content, stored.generated_at);
        if (await canCall(subject.ticker, at)) {
          try {
            return await pickWithAi(db, llm, subject, source, at);
          } catch (e) {
            log.warn("AI peer pick failed", { ticker: subject.ticker, error: e instanceof Error ? e.message : String(e) });
          }
        }
      }
      return fallback.select(subject);
    },
  };
}

async function pickWithAi(db: Db, llm: LlmClient, subject: PeerSubject, source: BusinessSource, at: Date): Promise<PeerSelection | null> {
  const inputs = await loadCompsInputs(db, [subject.ticker], new Map([[subject.ticker, subject.name]]));
  const size = computeMultiples(inputs.get(subject.ticker)!, subject.isBank ? "bank" : "standard");
  const result = await llm.generate({
    purpose: PURPOSE,
    ticker: subject.ticker,
    tier: "deep",
    system: PEERS_SYSTEM,
    prompt: peersPrompt({
      company: subject.name,
      ticker: subject.ticker,
      form: source.form,
      sicCode: subject.sicCode,
      isBank: subject.isBank,
      marketCapUsdBillions: sig(size.marketCap == null ? null : size.marketCap / 1e9),
      revenueTtmUsdBillions: sig(size.ttmRevenue == null ? null : size.ttmRevenue / 1e9),
      revenue: source.revenue,
      business: source.business,
      mdna: source.mdna,
    }),
    schema: PeerPickSchema,
    maxTokens: PEERS_MAX_TOKENS,
    promptVersion: PEERS_PROMPT_VERSION,
    inputHash: pickHash(subject.name, source),
  });
  const content = cleanPeerPick(result.data);
  if (content.business_lines.length === 0) throw new Error("AI pick had no usable business lines");
  await insertSummary(db, { ticker: subject.ticker, kind: "peers", result, content, generatedAt: at, expiresAt: null });
  log.info("picked", { ticker: subject.ticker, lines: content.business_lines.map((l) => `${l.name} ${l.revenue_share_pct}%`).join("; ") });
  return selectionFromPick(content, at.toISOString());
}
