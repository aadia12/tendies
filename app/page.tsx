import Link from "next/link";
import { TickerSearch } from "@/components/ticker-search";

const EXAMPLES = ["AAPL", "NVDA", "GPRE", "SPCX", "JPM"];

export default function Home() {
  return (
    <main className="mx-auto max-w-3xl px-4 py-20 sm:px-6 sm:py-28">
      <h1 className="text-3xl font-semibold tracking-tight text-ink sm:text-4xl">Research any U.S. stock.</h1>
      <p className="mt-3 max-w-xl text-body">
        Price history with every earnings release and SEC filing pinned to the chart, the financials behind them, and
        the company&apos;s own description of its business.
      </p>
      <div className="mt-8">
        <TickerSearch autoFocus size="lg" />
      </div>
      <div className="mt-6 flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted">Try</span>
        {EXAMPLES.map((t) => (
          <Link key={t} href={`/stock/${t}`} className="border border-line px-2 py-1 text-ink hover:border-ink">
            {t}
          </Link>
        ))}
      </div>
    </main>
  );
}
