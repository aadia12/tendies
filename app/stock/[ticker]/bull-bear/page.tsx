import type { Metadata } from "next";
import { BullBearCard } from "@/components/research/bull-bear-card";
import { parseTicker, ResearchShell } from "@/components/research/research-shell";

export const dynamic = "force-dynamic";
// The background web research runs within this budget, and can take a few minutes.
export const maxDuration = 300;

type Props = { params: Promise<{ ticker: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { ticker } = await params;
  return { title: `${decodeURIComponent(ticker).toUpperCase()} bull and bear case · Tendies` };
}

export default async function BullBearPage({ params }: Props) {
  const ticker = parseTicker((await params).ticker);
  return (
    <ResearchShell ticker={ticker} tab="bull-bear" writeBullBear>
      {(o) => <BullBearCard view={o.bullBear} />}
    </ResearchShell>
  );
}
