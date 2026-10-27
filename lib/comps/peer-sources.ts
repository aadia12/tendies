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

/**
 * Where a comp set comes from. Today only the hand-picked table; the AI picker (method 'llm',
 * through lib/llm) implements the same interface later, so nothing downstream changes.
 * Returns null when this source has no peers for the company.
 */
export interface PeerSource {
  readonly method: PeerMethod;
  pick(subject: PeerSubject): Promise<PeerPick[] | null>;
}

export const manualPeerSource: PeerSource = {
  method: "manual",
  async pick(subject) {
    const set = MANUAL_PEER_SETS[subject.ticker];
    return set ? set.map((p) => ({ ...p })) : null;
  },
};
