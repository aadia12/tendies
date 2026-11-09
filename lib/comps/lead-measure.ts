import type { CompsData } from "../data/comps";
import type { CompanyMultiples, MultipleKey } from "./multiples";

/** A price-to-earnings ratio above this usually reflects thin or recovering profits, not value. */
const HIGH_PE = 50;
/** Below this operating margin, small swings in profit move P/E wildly. */
const THIN_OPERATING_MARGIN = 0.1;
/** When this share of peers has a P/E that's not meaningful or very high, the peer median P/E misleads. */
const DISTORTED_PEER_SHARE = 1 / 3;

export type LeadReason = "standard" | "bank" | "own_pe_distorted" | "peer_pe_distorted" | "thin_margins";

const peDistorted = (r: CompanyMultiples) => r.pe == null || r.pe > HIGH_PE;

/**
 * Which valuation measures say the most about this table, most telling first (at most two):
 * - Banks: price-to-book, then P/E.
 * - P/E misleads when the company's own is not meaningful or very high, when a third or more of
 *   peers' are, or when margins are thin: then enterprise value to EBITDA, or to sales when EBITDA
 *   isn't available.
 * - Otherwise P/E, with enterprise value to EBITDA as the cross-check.
 * Only measures with a figure for the company and the peer median count.
 */
export function leadMeasures(data: CompsData): { keys: MultipleKey[]; reason: LeadReason } {
  const usable = (k: MultipleKey) => data.target[k] != null && data.medians[k] != null && data.vsMedian[k] != null;
  const pick = (order: MultipleKey[], reason: LeadReason) => ({ keys: order.filter(usable).slice(0, 2), reason });
  if (data.kind === "bank") return pick(["pb", "pe"], "bank");

  const evFirst: MultipleKey[] = ["evEbitda", "evSales", "pe"];
  if (peDistorted(data.target)) return pick(evFirst, "own_pe_distorted");
  if (data.peers.length > 0 && data.peers.filter(peDistorted).length / data.peers.length >= DISTORTED_PEER_SHARE) return pick(evFirst, "peer_pe_distorted");
  const margin = data.target.operatingMargin ?? data.medians.operatingMargin;
  if (margin != null && margin < THIN_OPERATING_MARGIN) return pick(evFirst, "thin_margins");
  return pick(["pe", "evEbitda", "evSales"], "standard");
}
