import type { Metadata } from "next";
import { FilingsList } from "@/components/research/filings-list";
import { parseTicker, ResearchShell } from "@/components/research/research-shell";
import { Card } from "@/components/ui/card";
import { formatTimestampEt } from "@/lib/ui/format";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Props = { params: Promise<{ ticker: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { ticker } = await params;
  return { title: `${decodeURIComponent(ticker).toUpperCase()} filings · Tendies` };
}

export default async function FilingsPage({ params }: Props) {
  const ticker = parseTicker((await params).ticker);
  return (
    <ResearchShell ticker={ticker} tab="filings">
      {(o) => (
        <Card title="Latest filings" asOf={o.asOf.events ? `checked ${formatTimestampEt(o.asOf.events)}` : null}>
          <FilingsList events={o.events} />
        </Card>
      )}
    </ResearchShell>
  );
}
