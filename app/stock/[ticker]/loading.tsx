/** Shown while a page loads. A never-seen ticker builds synchronously, so explain the wait. */
export default function Loading() {
  return (
    <main className="mx-auto max-w-6xl space-y-6 px-4 py-8 sm:px-6 sm:py-10" aria-busy="true">
      <div>
        <div className="h-3 w-24 bg-subtle" />
        <div className="mt-3 h-8 w-72 max-w-full bg-subtle" />
      </div>
      <div className="border border-line px-5 py-16 text-center">
        <p className="text-sm font-medium text-ink">Building the research page…</p>
        <p className="mt-1 text-xs text-muted">
          The first view of a ticker pulls its filings and financials from SEC EDGAR. This takes a few seconds.
        </p>
      </div>
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="h-64 border border-line lg:col-span-2" />
        <div className="h-64 border border-line" />
      </div>
    </main>
  );
}
