import type { Metadata } from "next";
import { AboutCompany } from "@/components/research/cards";
import { CompsCard } from "@/components/research/comps-card";
import { KeyMetrics } from "@/components/research/key-metrics";
import { PriceChart } from "@/components/research/price-chart";
import { parseTicker, ResearchShell } from "@/components/research/research-shell";
import { Card } from "@/components/ui/card";
import { formatDate } from "@/lib/ui/format";

export const dynamic = "force-dynamic";
// A never-seen ticker is ingested synchronously on first view.
export const maxDuration = 60;

type Props = { params: Promise<{ ticker: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { ticker } = await params;
  return { title: `${decodeURIComponent(ticker).toUpperCase()} research · Tendies` };
}

export default async function OverviewPage({ params }: Props) {
  const ticker = parseTicker((await params).ticker);
  return (
    <ResearchShell ticker={ticker} tab="overview">
      {(o) => (
        <>
          <Card title="Price and filings" asOf={o.asOf.prices ? `${formatDate(o.asOf.prices)} close` : null}>
            <PriceChart bars={o.prices.bars} events={o.chartEvents} />
          </Card>

          <div className="grid gap-6 lg:grid-cols-3">
            <Card title="Key metrics" asOf={o.asOf.financials ? `filing of ${formatDate(o.asOf.financials)}` : null} className="lg:col-span-2">
              <KeyMetrics ticker={ticker} financials={o.financials} isBank={o.company.isBank} business={o.businessMetrics} />
            </Card>
            <Card title="About the company" asOf={o.about ? formatDate(o.about.filingDate) : null}>
              <AboutCompany about={o.about} ai={o.aboutAi} />
            </Card>
          </div>

          <CompsCard comps={o.comps} footer={`/stock/${ticker}/comps`} />
        </>
      )}
    </ResearchShell>
  );
}
