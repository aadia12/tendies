import Link from "next/link";
import { Card } from "@/components/ui/card";
import type { CompanyMultiples, MultipleKey } from "@/lib/comps/multiples";
import type { CompsAnalysisView, CompsData, CompsView } from "@/lib/data/comps";
import { AI_DISCLAIMER } from "@/lib/disclaimer";
import { companyName, formatDate, formatMoney, formatMultiple, formatPercent } from "@/lib/ui/format";

const LABELS: Record<MultipleKey, { label: string; title: string }> = {
  marketCap: { label: "Market cap", title: "Latest close × shares outstanding" },
  evSales: { label: "EV / Sales", title: "What the whole business is worth (enterprise value) compared with its sales over the last twelve months" },
  evEbitda: { label: "EV / EBITDA", title: "What the whole business is worth (enterprise value) compared with its operating profit before depreciation and amortization, over the last twelve months" },
  pe: { label: "P/E", title: "Share price compared with earnings per share over the last twelve months" },
  grossMargin: { label: "Gross margin", title: "Trailing twelve months" },
  operatingMargin: { label: "Op. margin", title: "Trailing twelve months" },
  revenueGrowth: { label: "Rev. growth", title: "Trailing twelve months vs. the twelve months before" },
  pb: { label: "P/B", title: "Market cap / common equity (equity less preferred)" },
  roe: { label: "ROE", title: "Trailing net income to common / average common equity" },
};

const MULTIPLES = new Set<MultipleKey>(["pe", "evSales", "evEbitda", "pb"]);

function cell(row: CompanyMultiples, key: MultipleKey): { text: string; title?: string } {
  const v = row[key];
  if (key === "pe" && v == null && row.notes.includes("eps_not_positive")) {
    return { text: "NM", title: "Not meaningful: losses over the last twelve months" };
  }
  if (key === "evEbitda" && v == null && row.notes.includes("ebitda_not_positive")) {
    return { text: "NM", title: "Not meaningful: no operating profit over the last twelve months" };
  }
  if (key === "marketCap") {
    const approx = row.notes.includes("shares_approx");
    return { text: `${formatMoney(v)}${approx && v != null ? "*" : ""}`, title: approx ? "Approximate: uses diluted weighted-average shares" : undefined };
  }
  if (MULTIPLES.has(key)) return { text: formatMultiple(v) };
  return { text: formatPercent(v) };
}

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
    return `${data.target.ticker} trades at a ${formatPercent(Math.abs(diff))} ${word} to these peers on ${PLAIN_NAMES[k] ?? LABELS[k].label} (${formatMultiple(t)} vs. ${formatMultiple(m)}).`;
  }
  return null;
}

function CompsTable({ data, analysis, customizeHref }: { data: CompsData; analysis: CompsAnalysisView; customizeHref?: string }) {
  const anyApprox = [data.target, ...data.peers].some((r) => r.marketCap != null && r.notes.includes("shares_approx"));
  const anyNoPrice = [data.target, ...data.peers].some((r) => r.price == null);
  const anyAnnual = [data.target, ...data.peers].some((r) => r.notes.includes("ttm_annual"));

  return (
    <div>
      <div className="-mx-4 overflow-x-auto sm:-mx-5">
        <table className="w-full min-w-[640px] border-collapse text-right text-sm tabular-nums">
          <thead>
            <tr className="border-b border-line text-xs text-muted">
              <th className="sticky left-0 bg-surface px-4 py-2 text-left font-normal sm:px-5">Company</th>
              {data.columns.map((k) => (
                <th key={k} className="px-3 py-2 font-normal" title={LABELS[k].title}>
                  {LABELS[k].label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[data.target, ...data.peers].map((row, i) => {
              const isTarget = i === 0;
              return (
                <tr key={row.ticker} className={`border-b border-line ${isTarget ? "bg-subtle font-medium" : ""}`}>
                  <th scope="row" className={`sticky left-0 px-4 py-2 text-left font-normal sm:px-5 ${isTarget ? "bg-subtle" : "bg-surface"}`}>
                    {isTarget ? (
                      <span className="font-semibold text-ink">{row.ticker}</span>
                    ) : (
                      <Link href={`/stock/${row.ticker}`} className="font-semibold text-ink hover:text-accent">
                        {row.ticker}
                      </Link>
                    )}
                    <span className="ml-2 text-xs text-muted">{isTarget ? "This company" : companyName(row.name)}</span>
                  </th>
                  {data.columns.map((k) => {
                    const c = cell(row, k);
                    return (
                      <td key={k} title={c.title} className={`px-3 py-2 ${c.text === "—" ? "text-faint" : "text-ink"}`}>
                        {c.text}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
            <tr className="text-muted">
              <th scope="row" className="sticky left-0 bg-surface px-4 py-2 text-left text-xs font-normal uppercase tracking-wide sm:px-5">
                Peer median
              </th>
              {data.columns.map((k) => (
                <td key={k} className="px-3 py-2">
                  {k === "marketCap" ? formatMoney(data.medians[k]) : MULTIPLES.has(k) ? formatMultiple(data.medians[k]) : formatPercent(data.medians[k])}
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>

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
          <p>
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
      {comps.status === "ready" && <CompsTable data={comps.data} analysis={comps.analysis} customizeHref={footer} />}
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
