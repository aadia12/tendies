import Link from "next/link";
import { CompsTable } from "@/components/research/comps-table";
import { Card } from "@/components/ui/card";
import type { MultipleKey } from "@/lib/comps/multiples";
import type { CompsAnalysisView, CompsData, CompsView } from "@/lib/data/comps";
import { AI_DISCLAIMER } from "@/lib/disclaimer";
import { COLUMN_LABELS } from "@/lib/ui/comps-columns";
import { formatDate, formatMultiple, formatPercent } from "@/lib/ui/format";

const PLAIN_NAMES: Partial<Record<MultipleKey, string>> = { pe: "price-to-earnings", pb: "price-to-book" };

/** Plain (non-AI) comparison to the peer median, e.g. "AAPL trades at a 99% premium to the peer median P/E." */
function comparison(data: CompsData): string | null {
  const key: MultipleKey = data.kind === "bank" ? "pb" : "pe";
  const others: MultipleKey[] = data.kind === "bank" ? ["pe"] : ["evEbitda", "evSales"];
  for (const k of [key, ...others]) {
    const diff = data.vsMedian[k];
    const t = data.target[k];
    const m = data.medians[k];
    if (diff == null || t == null || m == null) continue;
    const word = diff >= 0 ? "premium" : "discount";
    return `${data.target.ticker} trades at a ${formatPercent(Math.abs(diff))} ${word} to these peers on ${PLAIN_NAMES[k] ?? COLUMN_LABELS[k].label} (${formatMultiple(t)} vs. ${formatMultiple(m)}).`;
  }
  return null;
}

function CompsBody({ data, analysis, customizeHref }: { data: CompsData; analysis: CompsAnalysisView; customizeHref?: string }) {
  const anyApprox = [data.target, ...data.peers].some((r) => r.marketCap != null && r.notes.includes("shares_approx"));
  const anyNoPrice = [data.target, ...data.peers].some((r) => r.price == null);
  const anyAnnual = [data.target, ...data.peers].some((r) => r.notes.includes("ttm_annual"));

  return (
    <div>
      <CompsTable data={data} />

      {data.peers.some((p) => p.rationale) && (
        <details className="mt-4 text-sm">
          <summary className="cursor-pointer text-xs font-medium text-body hover:text-ink">Why these peers</summary>
          <ul className="mt-2 space-y-1.5">
            {data.peers
              .filter((p) => p.rationale)
              .map((p) => (
                <li key={p.ticker} className="text-xs text-body">
                  <span className="font-semibold text-ink">{p.ticker}</span> · {p.rationale}
                </li>
              ))}
          </ul>
        </details>
      )}

      <CompsAnalysisBlock view={analysis} fallback={comparison(data)} />

      <div className="mt-4 space-y-1 text-xs text-muted">
        <p>
          {data.method === "custom" ? "Peers you chose." : data.method === "manual" ? "Peers chosen by Tendies." : "Peers chosen by AI."} All are U.S. companies that
          file with the SEC. Figures cover the last twelve months and use end-of-day prices. EV (enterprise value) is the approximate worth of the whole business:
          market cap plus long-term debt, minus cash. EBITDA is operating income plus depreciation and amortization. NM means not meaningful, — means not available.
          {anyApprox && " * Market cap is approximate."}
          {anyNoPrice && " A company with no market cap doesn't have a price on file yet, so its valuation figures are blank."}
          {anyAnnual && " Some figures use the latest full year."}
        </p>
        {customizeHref && (
          <p className="print:hidden">
            <Link href={customizeHref} className="text-accent hover:underline">
              Compare with other companies →
            </Link>
          </p>
        )}
      </div>
    </div>
  );
}

function CompsAnalysisBlock({ view, fallback }: { view: CompsAnalysisView; fallback: string | null }) {
  if (view.status === "ready") {
    return (
      <div className="mt-4 border border-line p-3">
        <p className="text-sm text-ink">{view.analysis.summary}</p>
        <p className="mt-2 text-xs text-muted">
          AI explanation, as of {formatDate(view.analysis.generatedAt)}. {AI_DISCLAIMER}
        </p>
      </div>
    );
  }
  if (view.status === "pending") return <p className="mt-4 text-xs text-muted">Writing a plain-English explanation…</p>;
  if (view.status === "insufficient_data") return <p className="mt-4 text-xs text-muted">Not enough comparable figures yet for an AI explanation.</p>;
  return fallback ? <p className="mt-4 text-sm text-ink">{fallback}</p> : null;
}

export function CompsCard({ comps, footer }: { comps: CompsView; footer?: string }) {
  const asOf =
    comps.status === "ready"
      ? `${comps.data.asOf ? `${formatDate(comps.data.asOf)} close` : "—"}${comps.refreshing ? " · refreshing" : ""}`
      : null;
  return (
    <Card title="Comps" asOf={asOf}>
      {comps.status === "ready" && <CompsBody data={comps.data} analysis={comps.analysis} customizeHref={footer} />}
      {comps.status === "building" && (
        <div className="py-8 text-center">
          <p className="text-sm text-ink">Gathering peer data…</p>
          <p className="mt-1 text-xs text-muted">Pulling competitors&apos; filings from SEC EDGAR and their latest prices.</p>
        </div>
      )}
      {comps.status === "error" && <p className="py-6 text-center text-sm text-muted">{comps.detail}</p>}
      {comps.status === "no_peer_set" && (
        <p className="py-6 text-center text-sm text-muted">
          We haven&apos;t chosen peers for this company yet.{" "}
          {footer && (
            <Link href={footer} className="text-accent hover:underline">
              Choose your own →
            </Link>
          )}
        </p>
      )}
    </Card>
  );
}
