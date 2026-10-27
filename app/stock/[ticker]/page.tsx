import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AboutCompany, CompanyHeader, EarningsSummary } from "@/components/research/cards";
import { CompsCard } from "@/components/research/comps-card";
import { FilingsList } from "@/components/research/filings-list";
import { FinancialsTable } from "@/components/research/financials-table";
import { PriceChart } from "@/components/research/price-chart";
import { Card } from "@/components/ui/card";
import { getTickerOverview } from "@/lib/data/get-ticker-overview";
import { formatDate, formatTimestampEt } from "@/lib/ui/format";

export const dynamic = "force-dynamic";
// A never-seen ticker is ingested synchronously on first view.
export const maxDuration = 60;

const TICKER_RE = /^[A-Za-z.\-]{1,10}$/;

type Props = { params: Promise<{ ticker: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { ticker } = await params;
  return { title: `${decodeURIComponent(ticker).toUpperCase()} research · Tendies` };
}

export default async function ResearchPage({ params }: Props) {
  const raw = decodeURIComponent((await params).ticker);
  if (!TICKER_RE.test(raw)) notFound();
  const ticker = raw.toUpperCase();

  const o = await getTickerOverview(ticker);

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

  return (
    <main className="mx-auto max-w-6xl space-y-6 px-4 py-8 sm:px-6 sm:py-10">
      <CompanyHeader data={o} refreshing={o.status === "stale-refreshing"} />

      <Card title="Price and filings" asOf={o.asOf.prices ? `${formatDate(o.asOf.prices)} close` : null}>
        <PriceChart bars={o.prices.bars} events={o.chartEvents} />
      </Card>

      <div className="grid gap-6 lg:grid-cols-3">
        <Card title="Financials" asOf={o.asOf.financials ? `filing of ${formatDate(o.asOf.financials)}` : null} className="lg:col-span-2">
          <FinancialsTable
            quarters={o.financials.quarters}
            annual={o.financials.annual}
            metrics={o.financials.metrics}
            isBank={o.company.isBank}
          />
        </Card>
        <div className="space-y-6">
          <Card title="Earnings" asOf={o.asOf.earnings ? formatDate(o.asOf.earnings) : null}>
            <EarningsSummary earnings={o.earnings} />
          </Card>
          <Card title="About the company" asOf={o.about ? formatDate(o.about.filingDate) : null}>
            <AboutCompany about={o.about} />
          </Card>
        </div>
      </div>

      <CompsCard comps={o.comps} />

      <Card title="Latest filings" asOf={o.asOf.events ? `checked ${formatTimestampEt(o.asOf.events)}` : null}>
        <FilingsList events={o.events} />
      </Card>

      {o.warnings.length > 0 && (
        <div className="border border-line bg-subtle px-4 py-3 text-xs text-muted">
          {o.warnings.map((w) => (
            <p key={w}>{w}</p>
          ))}
        </div>
      )}
    </main>
  );
}
