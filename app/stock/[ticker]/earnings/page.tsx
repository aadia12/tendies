import type { Metadata } from "next";
import { EarningsSummary } from "@/components/research/cards";
import { parseTicker, ResearchShell } from "@/components/research/research-shell";
import { Card } from "@/components/ui/card";
import { formatDate } from "@/lib/ui/format";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Props = { params: Promise<{ ticker: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { ticker } = await params;
  return { title: `${decodeURIComponent(ticker).toUpperCase()} earnings · Tendies` };
}

export default async function EarningsPage({ params }: Props) {
  const ticker = parseTicker((await params).ticker);
  return (
    <ResearchShell ticker={ticker} tab="earnings">
      {(o) => (
        <Card title="Earnings" asOf={o.asOf.earnings ? formatDate(o.asOf.earnings) : null}>
          <EarningsSummary earnings={o.earnings} />
        </Card>
      )}
    </ResearchShell>
  );
}
