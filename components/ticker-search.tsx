/** Plain GET form (works without JavaScript): /stock?t=AAPL redirects to /stock/AAPL. */
export function TickerSearch({ autoFocus = false, size = "sm" }: { autoFocus?: boolean; size?: "sm" | "lg" }) {
  const big = size === "lg";
  return (
    <form action="/stock" method="get" role="search" className="flex w-full max-w-md">
      <label htmlFor={`ticker-${size}`} className="sr-only">
        Ticker symbol
      </label>
      <input
        id={`ticker-${size}`}
        name="t"
        required
        maxLength={10}
        autoFocus={autoFocus}
        autoComplete="off"
        spellCheck={false}
        placeholder="Ticker, e.g. AAPL"
        className={`min-w-0 flex-1 border border-line bg-surface uppercase text-ink placeholder:normal-case placeholder:text-faint focus:border-ink focus:outline-none ${
          big ? "px-4 py-3 text-base" : "px-3 py-1.5 text-sm"
        }`}
      />
      <button
        type="submit"
        className={`-ml-px border border-ink bg-ink font-medium text-surface hover:bg-body ${big ? "px-5 py-3 text-base" : "px-3 py-1.5 text-sm"}`}
      >
        Research
      </button>
    </form>
  );
}
