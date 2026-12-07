import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { CompanyHeader } from "@/components/research/cards";
import { ExportMenu } from "@/components/research/export-menu";
import { RefreshUntilReady } from "@/components/research/refresh-until-ready";
import { getTickerOverview, type TickerOverview } from "@/lib/data/get-ticker-overview";
import { NOT_COVERED_NOTE } from "@/lib/ui/format";

const TICKER_RE = /^[A-Za-z.\-]{1,10}$/;
/** Web research can take a few minutes. */
const RESEARCH_WAIT_MS = 300_000;

export type ResearchOverview = Extract<TickerOverview, { status: "fresh" | "stale-refreshing" | "ingested" }>;
export type ResearchTab = "overview" | "financials" | "comps" | "bull-bear" | "earnings" | "filings";

const TABS: { id: ResearchTab; label: string; path: string }[] = [
  { id: "overview", label: "Overview", path: "" },
  { id: "financials", label: "Financials", path: "/financials" },
  { id: "comps", label: "Comps", path: "/comps" },
  { id: "bull-bear", label: "Bull & Bear", path: "/bull-bear" },
  { id: "earnings", label: "Earnings", path: "/earnings" },
  { id: "filings", label: "Filings", path: "/filings" },
];

export function parseTicker(raw: string): string {
  const decoded = decodeURIComponent(raw);
  if (!TICKER_RE.test(decoded)) notFound();
  return decoded.toUpperCase();
}

/** Background AI or comps work is running, so the page should re-render until it lands. */
function hasPendingWork(o: ResearchOverview): boolean {
  const comps = o.comps.status === "building" || (o.comps.status === "ready" && o.comps.analysis.status === "pending");
  return comps || o.aboutAi.status === "pending" || o.businessMetrics.status === "pending" || o.priceMovesPending || o.marketPricesLoading;
}

/**
 * What every tab shares: the company header and tab bar, or the "not supported" message. This
 * isn't a layout, because a layout would block the loading screen during a first-time ingest.
 */
export async function ResearchShell({ ticker, tab, writeBullBear = false, writePriceMoves = false, children }: { ticker: string; tab: ResearchTab; writeBullBear?: boolean; writePriceMoves?: boolean; children: (o: ResearchOverview) => ReactNode }) {
  const o = await getTickerOverview(ticker, undefined, { writeBullBear, writePriceMoves, refreshMarketPrices: writePriceMoves });

  if (o.status === "not_found" || o.status === "unsupported") {
    return (
      <main className="mx-auto max-w-3xl px-4 py-20 sm:px-6">
        <p className="text-xs font-semibold tracking-wide text-muted">{ticker}</p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight text-ink">
          {o.status === "not_found" ? "We couldn't find that ticker." : "Not supported yet."}
        </h1>
        <p className="mt-3 text-body">
          {o.status === "not_found"
            ? `${ticker} isn't in the SEC's list of company tickers. Check the symbol and try again.`
            : `${o.detail} Tendies covers U.S. companies that file 10-K and 10-Q reports, including recent IPOs. Support for foreign filers is planned.`}
        </p>
        <Link href="/" className="mt-6 inline-block text-sm text-accent hover:underline">
          ← Search another ticker
        </Link>
      </main>
    );
  }

  const stillWriting = hasPendingWork(o) || o.bullBear.status === "pending";

  return (
    <main className="mx-auto max-w-6xl space-y-6 px-4 py-8 sm:px-6 sm:py-10">
      <CompanyHeader data={o} refreshing={o.status === "stale-refreshing"} />

      {!o.aiCovered && (
        <p className="border border-line bg-subtle px-4 py-3 text-sm text-body">
          {NOT_COVERED_NOTE} This page shows {o.company.name}&apos;s filings, financials, and prices.
        </p>
      )}

      <p className="hidden text-xs text-muted print:block">Tendies research report, printed from the Overview page.</p>

      <div className="-mt-2 flex items-center gap-4 border-b border-line print:hidden">
      <nav aria-label="Research sections" className="min-w-0 flex-1 overflow-x-auto">
        <ul className="flex gap-6 text-sm">
          {TABS.map((t) => (
            <li key={t.id}>
              <Link
                href={`/stock/${ticker}${t.path}`}
                aria-current={t.id === tab ? "page" : undefined}
                className={`inline-block whitespace-nowrap border-b-2 py-2.5 ${t.id === tab ? "border-accent font-medium text-ink" : "border-transparent text-muted hover:text-ink"}`}
              >
                {t.label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
        <ExportMenu ticker={ticker} onOverview={tab === "overview"} stillLoading={stillWriting} />
      </div>

      {children(o)}

      {o.warnings.length > 0 && (
        <div className="border border-line bg-subtle px-4 py-3 text-xs text-muted">
          {o.warnings.map((w) => (
            <p key={w}>{w}</p>
          ))}
        </div>
      )}
      {(stillWriting || (o.bullBear.status === "ready" && o.bullBear.refreshing)) && (
        <div className="print:hidden">
          <RefreshUntilReady maxMs={writeBullBear ? RESEARCH_WAIT_MS : undefined} />
        </div>
      )}
    </main>
  );
}
