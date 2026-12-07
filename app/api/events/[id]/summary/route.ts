import { NextResponse } from "next/server";
import { aiCovered } from "@/lib/coverage";
import { getDb } from "@/lib/db";
import { summarizeEvent } from "@/lib/ingest/event-summary";
import { getLlmClient, isLlmLive } from "@/lib/llm/client";
import { getEdgarClient } from "@/lib/providers/edgar/client";
import { NOT_COVERED_NOTE } from "@/lib/ui/format";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** POST /api/events/[id]/summary: the event's AI summary, written on first request and saved. */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ status: "not_found" }, { status: 404 });

  const db = await getDb();
  const [event] = await db.query<{ ticker: string; summarized: boolean }>("select ticker, summary_id is not null as summarized from events where id = $1", [id]);
  if (!event) return NextResponse.json({ status: "not_found" }, { status: 404 });
  // A saved summary is always served; a new one is written only when AI is on and covers the company.
  if (!event.summarized) {
    if (!isLlmLive()) return NextResponse.json({ status: "unavailable", detail: "AI summaries are turned off." });
    if (!aiCovered(event.ticker)) return NextResponse.json({ status: "unavailable", detail: NOT_COVERED_NOTE });
  }
  const result = await summarizeEvent(id, { db, edgar: getEdgarClient(), llm: getLlmClient(db) });
  return NextResponse.json(result, { status: result.status === "not_found" ? 404 : 200 });
}
