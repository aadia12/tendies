import { NextResponse } from "next/server";
import { readReport } from "@/lib/data/report";
import { getDb } from "@/lib/db";
import { reportFileName, reportToMarkdown } from "@/lib/export/markdown";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/export/[ticker]: the research page as Markdown. Reads only from the database. */
export async function GET(_req: Request, { params }: { params: Promise<{ ticker: string }> }) {
  const raw = decodeURIComponent((await params).ticker);
  if (!/^[A-Za-z.\-]{1,10}$/.test(raw)) return NextResponse.json({ error: "Invalid ticker" }, { status: 400 });
  const report = await readReport(await getDb(), raw.toUpperCase(), new Date());
  if (!report) return NextResponse.json({ error: "No research page for this ticker yet" }, { status: 404 });
  return new Response(reportToMarkdown(report), {
    headers: {
      "content-type": "text/markdown; charset=utf-8",
      "content-disposition": `attachment; filename="${reportFileName(report)}"`,
      "cache-control": "no-store",
    },
  });
}
