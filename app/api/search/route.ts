import { NextResponse } from "next/server";
import { searchCompanies } from "@/lib/data/company-search";
import { getDb } from "@/lib/db";
import { getEdgarClient } from "@/lib/providers/edgar/client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/search?q=nvidia: companies matching a name or ticker, best match first. */
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams.get("q") ?? "";
  const results = await searchCompanies(q, { db: await getDb(), edgar: getEdgarClient() });
  return NextResponse.json({ results });
}
