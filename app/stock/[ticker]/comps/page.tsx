import type { Metadata } from "next";
import { CompsCard } from "@/components/research/comps-card";
import { CompsEditor } from "@/components/research/comps-editor";
import { parseTicker, ResearchShell } from "@/components/research/research-shell";
import { readCustomComps, parsePeerParam } from "@/lib/data/comps";
import { getDb } from "@/lib/db";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Props = { params: Promise<{ ticker: string }>; searchParams: Promise<{ peers?: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { ticker } = await params;
  return { title: `${decodeURIComponent(ticker).toUpperCase()} comps · Tendies` };
}

/** The same comps table, with peers the reader can change. Their picks live in the URL, so the stored set never changes. */
export default async function CompsPage({ params, searchParams }: Props) {
  const ticker = parseTicker((await params).ticker);
  const wanted = parsePeerParam((await searchParams).peers, ticker);
  const db = await getDb();
  return (
    <ResearchShell ticker={ticker} tab="comps">
      {async (o) => {
        const { view, defaultPeers, peers } = await readCustomComps(db, ticker, o.company.name, o.company.isBank, wanted, o.comps);
        return (
          <>
            <CompsEditor ticker={ticker} peers={peers} defaultPeers={defaultPeers} />
            <CompsCard comps={view} />
          </>
        );
      }}
    </ResearchShell>
  );
}
