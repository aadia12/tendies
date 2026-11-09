import Link from "next/link";
import type { BusinessMetricsView } from "@/lib/data/get-ticker-overview";
import type { OverviewData } from "@/lib/data/read-overview";
import { AI_DISCLAIMER } from "@/lib/disclaimer";
import { keyMetricPeriods, keyMetricsFor } from "@/lib/financials/periods";
import { formatDate, formatMetric, METRIC_HELP, metricLabel, periodLabel } from "@/lib/ui/format";

export function KeyMetrics({ ticker, financials, isBank, business }: { ticker: string; financials: OverviewData["financials"]; isBank: boolean; business: BusinessMetricsView }) {
  const periods = keyMetricPeriods(financials.quarters, financials.annual);
  const label = (m: string) => (isBank && m === "revenue" ? "Total revenue" : metricLabel(m));
  const rows = keyMetricsFor(isBank).filter((m) => periods.some((p) => p.values[m] != null));

  return (
    <div>
      {periods.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted">No quarterly or annual reports filed yet.</p>
      ) : (
        <div className="-mx-4 overflow-x-auto sm:-mx-5">
          <table className="w-full min-w-[480px] border-collapse text-right text-sm tabular-nums">
            <thead>
              <tr className="border-b border-line">
                <th className="px-4 py-2 sm:px-5" />
                {periods.map((p) => (
                  <th key={`${p.fiscalYear}${p.fiscalPeriod}`} className="whitespace-nowrap px-3 py-2 text-xs font-semibold text-ink">
                    {periodLabel(p.fiscalYear, p.fiscalPeriod)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((m) => (
                <tr key={m} className="border-b border-line">
                  <th scope="row" className="whitespace-nowrap px-4 py-2 text-left font-normal sm:px-5">
                    <Link href={`/stock/${ticker}/financials?metric=${m}`} title={METRIC_HELP[m]} className="text-body hover:text-accent">
                      {label(m)}
                    </Link>
                  </th>
                  {periods.map((p) => {
                    const v = p.values[m] ?? null;
                    return (
                      <td key={`${p.fiscalYear}${p.fiscalPeriod}`} className={`px-3 py-2 ${v == null ? "text-faint" : "text-ink"}`}>
                        {formatMetric(m, v)}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {business.status === "ready" && business.data.metrics.length > 0 && (
        <div className="mt-4">
          <h3 className="text-xs font-semibold text-ink">About the business</h3>
          <dl className="mt-2 divide-y divide-line text-sm">
            {business.data.metrics.map((m) => (
              <div key={m.name} className="flex flex-wrap items-baseline justify-between gap-x-4 py-1.5">
                <dt className="text-body">{m.name}</dt>
                <dd className="tabular-nums text-ink">
                  {m.latest}
                  {m.year_ago && <span className="ml-2 text-xs text-muted">vs. {m.year_ago} a year ago</span>}
                </dd>
              </div>
            ))}
          </dl>
          <p className="mt-2 text-xs text-muted">
            {business.data.metrics[0]!.period}. Pulled by AI from the {business.data.form} filed {formatDate(business.data.filingDate)}. {AI_DISCLAIMER}
          </p>
        </div>
      )}

      <p className="mt-3 text-xs print:hidden">
        <Link href={`/stock/${ticker}/financials`} className="text-accent hover:underline">
          See full financials →
        </Link>
      </p>
    </div>
  );
}
