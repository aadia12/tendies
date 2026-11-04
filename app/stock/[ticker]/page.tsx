import type { Metadata } from "next";
import { BullBearCard } from "@/components/research/bull-bear-card";
import { AboutCompany } from "@/components/research/cards";
import { CompsCard } from "@/components/research/comps-card";
import { KeyMetrics } from "@/components/research/key-metrics";
import { PriceChart } from "@/components/research/price-chart";
import { parseTicker, ResearchShell } from "@/components/research/research-shell";
import { RiskSliders } from "@/components/research/risk-sliders";
import { Card } from "@/components/ui/card";
import { formatDate } from "@/lib/ui/format";

export const dynamic = "force-dynamic";
// A never-seen ticker is ingested synchronously on first view, and the background web research
// behind the bull and bear section runs within this budget too.
export const maxDuration = 300;

type Props = { params: Promise<{ ticker: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { ticker } = await params;
  return { title: `${decodeURIComponent(ticker).toUpperCase()} research · Tendies` };
}

export default async function OverviewPage({ params }: Props) {
  const ticker = parseTicker((await params).ticker);
  return (
    <ResearchShell ticker={ticker} tab="overview" writeBullBear writePriceMoves>
      {(o) => (
        <>
          <Card title="Price and filings" asOf={o.asOf.prices ? `${formatDate(o.asOf.prices)} close` : null}>
            <PriceChart bars={o.prices.bars} events={o.chartEvents} movesLoading={o.priceMovesPending} />
          </Card>

          <div className="grid gap-6 lg:grid-cols-3">
            <Card title="Key metrics" asOf={o.asOf.financials ? `filing of ${formatDate(o.asOf.financials)}` : null} className="lg:col-span-2">
              <KeyMetrics ticker={ticker} financials={o.financials} isBank={o.company.isBank} business={o.businessMetrics} />
            </Card>
            <Card title="About the company" asOf={o.about ? formatDate(o.about.filingDate) : null}>
              <AboutCompany about={o.about} ai={o.aboutAi} />
            </Card>
          </div>

          <Card title="How much it moves" asOf={o.risk.to ? formatDate(o.risk.to) : null}>
            <RiskSliders risk={o.risk} loadingMarket={o.marketPricesLoading} />
          </Card>

          <CompsCard comps={o.comps} footer={`/stock/${ticker}/comps`} />

          <BullBearCard view={o.bullBear} />
        </>
      )}
    </ResearchShell>
  );
}
