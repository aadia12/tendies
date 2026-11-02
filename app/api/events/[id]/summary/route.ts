import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { summarizeEvent } from "@/lib/ingest/event-summary";
import { getLlmClient, isLlmLive } from "@/lib/llm/client";
import { getEdgarClient } from "@/lib/providers/edgar/client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** POST /api/events/[id]/summary: the event's AI summary, written on first request and saved. */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ status: "not_found" }, { status: 404 });

  const db = await getDb();
  if (!isLlmLive()) {
    const [row] = await db.query("select 1 from events where id = $1 and summary_id is not null", [id]);
    if (!row) return NextResponse.json({ status: "unavailable", detail: "AI summaries are turned off." });
  }
  const result = await summarizeEvent(id, { db, edgar: getEdgarClient(), llm: getLlmClient(db) });
  return NextResponse.json(result, { status: result.status === "not_found" ? 404 : 200 });
}
