import { NextResponse } from "next/server";
import { getTickerOverview } from "@/lib/data/get-ticker-overview";
import { getEnv } from "@/lib/env";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// A cold-start ingest and after() background refreshes both run within this budget.
export const maxDuration = 60;

/**
 * GET /api/debug/[ticker]: getTickerOverview as JSON, for eyeballing the data layer.
 * Disabled in production unless DEBUG_ROUTES=true: it serves licensed price data without a login.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ ticker: string }> }) {
  if (process.env.NODE_ENV === "production" && !getEnv().DEBUG_ROUTES) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const { ticker } = await params;
  if (!/^[A-Za-z.\-]{1,10}$/.test(ticker)) {
    return NextResponse.json({ error: "Invalid ticker" }, { status: 400 });
  }
  const overview = await getTickerOverview(ticker);
  const status = overview.status === "not_found" ? 404 : overview.status === "unsupported" ? 422 : 200;
  return NextResponse.json(overview, { status });
}
