import type { Metadata } from "next";
import { FinancialsExplorer } from "@/components/research/financials-table";
import { parseTicker, ResearchShell } from "@/components/research/research-shell";
import { Card } from "@/components/ui/card";
import { getDb } from "@/lib/db";
import { readFullFinancials } from "@/lib/data/financials";
import { formatDate } from "@/lib/ui/format";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Props = { params: Promise<{ ticker: string }>; searchParams: Promise<{ metric?: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { ticker } = await params;
  return { title: `${decodeURIComponent(ticker).toUpperCase()} financials · Tendies` };
}

export default async function FinancialsPage({ params, searchParams }: Props) {
  const ticker = parseTicker((await params).ticker);
  const { metric } = await searchParams;
  const db = await getDb();
  return (
    <ResearchShell ticker={ticker} tab="financials">
      {async (o) => {
        const data = await readFullFinancials(db, ticker, o.company.isBank);
        return (
          <Card title="Financials" asOf={o.asOf.financials ? `filing of ${formatDate(o.asOf.financials)}` : null}>
            <FinancialsExplorer data={data} isBank={o.company.isBank} initialMetric={metric ?? null} />
          </Card>
        );
      }}
    </ResearchShell>
  );
}
