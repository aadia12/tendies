import Link from "next/link";
import { redirect } from "next/navigation";
import { MAX_SEARCH_CHARS, resolveSearch } from "@/lib/data/company-search";
import { getDb } from "@/lib/db";
import { getEdgarClient } from "@/lib/providers/edgar/client";

export const dynamic = "force-dynamic";

/** Target of the search form: /stock?t=nvidia -> /stock/NVDA. Also works without JavaScript. */
export default async function StockSearch({ searchParams }: { searchParams: Promise<{ t?: string | string[] }> }) {
  const { t } = await searchParams;
  const query = (Array.isArray(t) ? t[0] : t)?.trim().slice(0, MAX_SEARCH_CHARS);
  if (!query) redirect("/");

  const ticker = await resolveSearch(query, { db: await getDb(), edgar: getEdgarClient() });
  if (ticker) redirect(`/stock/${encodeURIComponent(ticker)}`);

  return (
    <main className="mx-auto max-w-3xl px-4 py-20 sm:px-6">
      <h1 className="text-2xl font-semibold tracking-tight text-ink">No match for &ldquo;{query}&rdquo;.</h1>
      <p className="mt-3 text-body">Try the company&apos;s name or its ticker. Tendies covers U.S. companies that file with the SEC.</p>
      <Link href="/" className="mt-6 inline-block text-sm text-accent hover:underline">
        ← Back to search
      </Link>
    </main>
  );
}
