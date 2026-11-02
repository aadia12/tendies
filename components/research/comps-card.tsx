import Link from "next/link";
import { RefreshUntilReady } from "@/components/research/refresh-until-ready";
import { Card } from "@/components/ui/card";
import type { CompanyMultiples, MultipleKey } from "@/lib/comps/multiples";
import type { CompsAnalysisView, CompsData, CompsView } from "@/lib/data/comps";
import { AI_DISCLAIMER } from "@/lib/disclaimer";
import { formatDate, formatMoney, formatMultiple, formatPercent } from "@/lib/ui/format";

const LABELS: Record<MultipleKey, { label: string; title: string }> = {
  marketCap: { label: "Market cap", title: "Latest close × shares outstanding" },
  evSales: { label: "EV / Sales", title: "Enterprise value (approx.) / trailing-twelve-month revenue" },
  pe: { label: "P/E", title: "Latest close / trailing-twelve-month diluted EPS" },
  grossMargin: { label: "Gross margin", title: "Trailing twelve months" },
  operatingMargin: { label: "Op. margin", title: "Trailing twelve months" },
  revenueGrowth: { label: "Rev. growth", title: "Trailing twelve months vs. the twelve months before" },
  pb: { label: "P/B", title: "Market cap / common equity (equity less preferred)" },
  roe: { label: "ROE", title: "Trailing net income to common / average common equity" },
};

function cell(row: CompanyMultiples, key: MultipleKey): { text: string; title?: string } {
  const v = row[key];
  if (key === "pe" && v == null && row.notes.includes("eps_not_positive")) {
    return { text: "NM", title: "Not meaningful: losses over the last twelve months" };
  }
  if (key === "marketCap") {
    const approx = row.notes.includes("shares_approx");
    return { text: `${formatMoney(v)}${approx && v != null ? "*" : ""}`, title: approx ? "Approximate: uses diluted weighted-average shares" : undefined };
  }
  if (key === "pe" || key === "evSales" || key === "pb") return { text: formatMultiple(v) };
  return { text: formatPercent(v) };
}

/** Plain (non-AI) comparison to the peer median, e.g. "AAPL trades at a 99% premium to the peer median P/E." */
function comparison(data: CompsData): string | null {
  const key: MultipleKey = data.kind === "bank" ? "pb" : "pe";
  const alt: MultipleKey = data.kind === "bank" ? "pe" : "evSales";
  for (const k of [key, alt]) {
    const diff = data.vsMedian[k];
    const t = data.target[k];
    const m = data.medians[k];
    if (diff == null || t == null || m == null) continue;
    const word = diff >= 0 ? "premium" : "discount";
    return `${data.target.ticker} trades at a ${formatPercent(Math.abs(diff))} ${word} to the peer median ${LABELS[k].label} (${formatMultiple(t)} vs. ${formatMultiple(m)}).`;
  }
  return null;
}

function CompsTable({ data }: { data: CompsData }) {
  const anyApprox = [data.target, ...data.peers].some((r) => r.notes.includes("shares_approx"));
  const anyAnnual = [data.target, ...data.peers].some((r) => r.notes.includes("ttm_annual"));
  const line = comparison(data);

  return (
    <div>
      {line && <p className="mb-3 text-sm text-ink">{line}</p>}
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
                    <span className="ml-2 text-xs text-muted">{isTarget ? "This company" : row.name}</span>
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
                  {k === "marketCap" ? formatMoney(data.medians[k]) : k === "pe" || k === "evSales" || k === "pb" ? formatMultiple(data.medians[k]) : formatPercent(data.medians[k])}
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>

      <details className="mt-4 text-sm">
        <summary className="cursor-pointer text-xs font-medium text-body hover:text-ink">Why these peers</summary>
        <ul className="mt-2 space-y-1.5">
          {data.peers.map((p) => (
            <li key={p.ticker} className="text-xs text-body">
              <span className="font-semibold text-ink">{p.ticker}</span> · {p.rationale}
            </li>
          ))}
        </ul>
      </details>

      <div className="mt-4 space-y-1 text-xs text-muted">
        <p>
          Peers {data.method === "manual" ? "chosen manually" : "chosen by AI"}: U.S.-listed companies that file 10-K reports.
          Multiples are computed from SEC filings and end-of-day closes. TTM = trailing twelve months. EV is approximate
          (market cap + long-term debt − cash and short-term investments). NM = not meaningful.
          {anyApprox && " * Market cap uses diluted weighted-average shares."}
          {anyAnnual && " Some TTM figures use the latest fiscal year."}
        </p>
      </div>
    </div>
  );
}

function CompsAnalysisBlock({ view }: { view: CompsAnalysisView }) {
  if (view.status === "unavailable") return null;
  if (view.status === "insufficient_data") {
    return <p className="mb-4 text-xs text-muted">Not enough comparable figures yet for an AI analysis.</p>;
  }
  if (view.status === "pending") {
    return (
      <div className="mb-4 border border-line p-3">
        <p className="text-xs text-muted">Writing the AI analysis…</p>
        <RefreshUntilReady />
      </div>
    );
  }
  const { summary, bulls, bears, generatedAt } = view.analysis;
  return (
    <div className="mb-4 border border-line p-3">
      <p className="text-sm text-ink">{summary}</p>
      <p className="mt-2 text-sm text-body">{bulls}</p>
      <p className="mt-2 text-sm text-body">{bears}</p>
      <p className="mt-2 text-xs text-muted">
        AI analysis of the table below, as of {formatDate(generatedAt)}. {AI_DISCLAIMER}
      </p>
    </div>
  );
}

export function CompsCard({ comps }: { comps: CompsView }) {
  const asOf =
    comps.status === "ready"
      ? `${comps.data.asOf ? `${formatDate(comps.data.asOf)} close` : "—"}${comps.refreshing ? " · refreshing" : ""}`
      : null;
  return (
    <Card title="Comps" asOf={asOf}>
      {comps.status === "ready" && (
        <>
          <CompsAnalysisBlock view={comps.analysis} />
          <CompsTable data={comps.data} />
        </>
      )}
      {comps.status === "building" && (
        <div className="py-8 text-center">
          <p className="text-sm text-ink">Gathering peer data…</p>
          <p className="mt-1 text-xs text-muted">Pulling competitors&apos; filings from SEC EDGAR and their latest prices.</p>
          <div className="mt-2">
            <RefreshUntilReady />
          </div>
        </div>
      )}
      {comps.status === "error" && <p className="py-6 text-center text-sm text-muted">{comps.detail}</p>}
      {comps.status === "no_peer_set" && (
        <p className="py-6 text-center text-sm text-muted">Peers for this company haven&apos;t been chosen yet.</p>
      )}
    </Card>
  );
}
