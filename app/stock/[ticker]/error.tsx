"use client";

import Link from "next/link";

export default function ResearchError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main className="mx-auto max-w-3xl px-4 py-20 sm:px-6">
      <h1 className="text-2xl font-semibold tracking-tight text-ink">We couldn&apos;t build this page right now.</h1>
      <p className="mt-3 text-body">
        Our data sources may be temporarily unavailable. Nothing was charged. Try again in a moment.
      </p>
      <div className="mt-6 flex gap-4 text-sm">
        <button type="button" onClick={reset} className="border border-ink bg-ink px-4 py-2 font-medium text-surface hover:bg-body">
          Try again
        </button>
        <Link href="/" className="px-1 py-2 text-accent hover:underline">
          Search another ticker
        </Link>
      </div>
    </main>
  );
}
