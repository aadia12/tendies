import { NextResponse } from "next/server";
import { z } from "zod";
import { defaultOverviewDeps } from "@/lib/data/get-ticker-overview";
import { addPeer } from "@/lib/ingest/comps";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const Body = z.object({ ticker: z.string().regex(/^[A-Za-z.\-]{1,10}$/) });

/** POST /api/comps/peers: readies a ticker someone typed into the Comps tab, or says why it can't be used. */
export async function POST(req: Request) {
  const body = Body.safeParse(await req.json().catch(() => null));
  if (!body.success) return NextResponse.json({ status: "rejected", ticker: "", reason: "That doesn't look like a ticker." }, { status: 400 });
  return NextResponse.json(await addPeer(body.data.ticker, await defaultOverviewDeps()));
}
