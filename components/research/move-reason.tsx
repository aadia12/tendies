import { AI_DISCLAIMER } from "@/lib/disclaimer";
import type { PriceMove } from "@/lib/llm/prompts/price-moves";
import { formatDate, tidyNumbers } from "@/lib/ui/format";

const host = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

/** A big price move and the reason reported for it. */
export function MoveReason({ move }: { move: PriceMove }) {
  return (
    <div className="mt-2 border-l border-line pl-3">
      <p className="text-sm font-medium text-ink">{tidyNumbers(move.headline)}</p>
      <p className="mt-1 text-sm text-body">{tidyNumbers(move.summary)}</p>
      <div className="mt-1 flex flex-wrap gap-x-3 text-xs">
        {move.sources.map((s) => (
          <a key={s.url} href={s.url} target="_blank" rel="noopener noreferrer" title={s.title} className="text-accent hover:underline">
            {host(s.url)}
            {s.publishedOn && <span className="text-muted"> · {formatDate(s.publishedOn)}</span>} ↗
          </a>
        ))}
      </div>
      <p className="mt-2 text-xs text-muted">The reason reported at the time, gathered by AI from news coverage. We haven&apos;t checked it, and a stock can move for more than one reason. {AI_DISCLAIMER}</p>
    </div>
  );
}
