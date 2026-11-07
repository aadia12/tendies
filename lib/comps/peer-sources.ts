import { MANUAL_PEER_SETS, type PeerPick } from "./manual-peers";

export type { PeerPick } from "./manual-peers";

/** comp_sets.method values from the spec. */
export type PeerMethod = "manual" | "llm" | "sic";

export interface PeerSubject {
  ticker: string;
  name: string;
  sicCode: string | null;
  isBank: boolean;
}

/** One part of a company's business, which gets peers in proportion to its share of revenue. */
export interface BusinessLine {
  name: string;
  /** Share of revenue, 0-100. */
  sharePct: number;
  /** "estimated" when the filing doesn't report this split directly, e.g. one segment split in two. */
  basis: "reported" | "estimated";
  description: string;
}

/** A direct competitor that can't be in the table because it doesn't file with the SEC. */
export interface OtherCompetitor {
  name: string;
  /** Country, or "private". */
  home: string;
  reason: "foreign" | "private";
}

/** A business line as stored with a comp set: with the seats it was given, so a line too small for a peer can say so. */
export type StoredBusinessLine = BusinessLine & { seats?: number };

export interface PeerSelection {
  method: PeerMethod;
  /** When these peers were chosen; null means now. */
  chosenAt: string | null;
  /** Most revenue first. A plain list is one group with no line, and as many seats as picks. */
  groups: { line: BusinessLine | null; seats: number; candidates: PeerPick[] }[];
  /** Named under the table. */
  otherCompetitors: OtherCompetitor[];
}

/** The parts of a stored comp set a source needs to judge whether it's out of date. */
export type StoredCompSet = {
  method: string;
  requested_peers: string[];
  /** When the peers were chosen: the AI pick behind an AI set. */
  chosen_at: string | null;
  updated_at: string;
};

/**
 * Where a comp set comes from: the hand-picked table, or the AI picker (lib/ingest/peer-picker.ts).
 * `status` runs on every page view, so it never makes a paid call. `select` may, so it runs only
 * inside the comps build, under its lock.
 */
export interface PeerSource {
  readonly method: PeerMethod;
  /** Whether this source has peers for the company, and whether the stored set should be rebuilt from it. */
  status(subject: PeerSubject, stored: StoredCompSet | null, now: Date): Promise<{ covered: boolean; changed: boolean }>;
  /** The candidates to check, best first. Null when this source has no peers for the company. */
  select(subject: PeerSubject): Promise<PeerSelection | null>;
}

export const normalizeTicker = (t: string) => t.trim().toUpperCase();

/** A source that's a fixed list per company, such as the hand-picked table. */
export function listPeerSource(method: PeerMethod, list: (subject: PeerSubject) => readonly PeerPick[] | null): PeerSource {
  return {
    method,
    async status(subject, stored) {
      const picks = list(subject);
      if (!picks) return { covered: false, changed: false };
      if (!stored) return { covered: true, changed: true };
      const requested = picks.map((p) => normalizeTicker(p.ticker));
      const changed =
        stored.method !== method || requested.length !== stored.requested_peers.length || requested.some((p, i) => p !== stored.requested_peers[i]);
      return { covered: true, changed };
    },
    async select(subject) {
      const picks = list(subject);
      return picks ? { method, chosenAt: null, groups: [{ line: null, seats: picks.length, candidates: picks.map((p) => ({ ...p })) }], otherCompetitors: [] } : null;
    },
  };
}

export const manualPeerSource: PeerSource = listPeerSource("manual", (subject) => MANUAL_PEER_SETS[subject.ticker] ?? null);
