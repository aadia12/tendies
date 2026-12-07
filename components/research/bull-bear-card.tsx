import { Card } from "@/components/ui/card";
import type { BullBearView } from "@/lib/data/get-ticker-overview";
import { AI_DISCLAIMER } from "@/lib/disclaimer";
import type { BullBearArgument, BullBearSource } from "@/lib/llm/prompts/bull-bear";
import { formatDate, NOT_COVERED_NOTE, tidyNumbers } from "@/lib/ui/format";

function sourceName(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function Source({ source }: { source: BullBearSource }) {
  return (
    <a href={source.url} target="_blank" rel="noopener noreferrer" title={source.title} className="text-accent hover:underline">
      {sourceName(source.url)}
      {source.publishedOn && <span className="text-muted"> · {formatDate(source.publishedOn)}</span>} ↗
    </a>
  );
}

function ArgumentList({ title, items }: { title: string; items: BullBearArgument[] }) {
  return (
    <div>
      <h3 className="text-sm font-semibold text-ink">{title}</h3>
      <ul className="mt-3 list-disc space-y-3 pl-4 text-sm leading-relaxed text-body">
        {items.map((a) => (
          <li key={a.label}>
            <strong className="font-semibold text-ink">{a.label}:</strong> {tidyNumbers(a.point)}
            <div className="mt-0.5 flex flex-wrap gap-x-3 text-xs">
              {a.sources.length > 0 ? a.sources.map((s) => <Source key={s.url} source={s} />) : <span className="text-muted">From the company&apos;s filings and figures</span>}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function BullBearCard({ view }: { view: BullBearView }) {
  const asOf = view.status === "ready" ? `${formatDate(view.data.generatedAt)}${view.refreshing ? " · refreshing" : ""}` : null;
  return (
    <Card title="Bull and bear case" asOf={asOf}>
      {view.status === "ready" && (
        <div>
          <div className="grid gap-8 md:grid-cols-2">
            <ArgumentList title="Bull (long) arguments" items={view.data.bulls} />
            <ArgumentList title="Bear (short) arguments" items={view.data.bears} />
          </div>
          {view.data.coverage === "thin" && <p className="mt-4 text-xs text-muted">We found little outside coverage of this company, so these lean on its own filings.</p>}
          <p className="mt-4 text-xs text-muted">
            These are arguments made by investors, analysts, and the media, gathered by AI from the web and SEC filings. They&apos;re claims, not facts we&apos;ve checked, and they aren&apos;t our view. Check the
            sources before relying on them. {AI_DISCLAIMER}
          </p>
        </div>
      )}
      {view.status === "pending" && (
        <div className="py-8 text-center">
          <p className="text-sm text-ink">Researching the bull and bear case…</p>
          <p className="mt-1 text-xs text-muted">Reading recent coverage and the company&apos;s filings. This can take a minute or two.</p>
        </div>
      )}
      {view.status === "unavailable" && <p className="py-6 text-center text-sm text-muted">The bull and bear case isn&apos;t available right now. It will try again later.</p>}
      {view.status === "not_covered" && <p className="py-6 text-center text-sm text-muted">{NOT_COVERED_NOTE}</p>}
    </Card>
  );
}
