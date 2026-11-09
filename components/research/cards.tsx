import type { AboutAiView } from "@/lib/data/get-ticker-overview";
import type { OverviewData } from "@/lib/data/read-overview";
import { AI_DISCLAIMER } from "@/lib/disclaimer";
import { companyName, formatChange, formatDate, formatMoney, formatPerShare, formatPrice, periodLabel, tidyNumbers } from "@/lib/ui/format";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export function CompanyHeader({ data, refreshing }: { data: OverviewData; refreshing: boolean }) {
  const { company, prices } = data;
  const bars = prices.bars;
  const last = bars.at(-1);
  const prev = bars.at(-2);
  const change = last && prev ? formatChange(last.close, prev.close) : null;
  const fyeMonth = company.fiscalYearEnd ? MONTHS[Number(company.fiscalYearEnd.slice(0, 2)) - 1] : null;

  return (
    <header className="flex flex-wrap items-end justify-between gap-x-8 gap-y-4">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
          <span className="font-semibold tracking-wide text-ink">{company.ticker}</span>
          {company.exchange && <span>· {company.exchange}</span>}
          {company.filerType === "recent_ipo" && (
            <span className="border border-accent px-1.5 py-0.5 text-[11px] font-medium uppercase tracking-wide text-accent">
              Recent IPO{company.ipoDate ? ` · ${formatDate(company.ipoDate)}` : ""}
            </span>
          )}
          {company.isBank && (
            <span className="border border-line px-1.5 py-0.5 text-[11px] font-medium uppercase tracking-wide text-muted">Bank</span>
          )}
        </div>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight text-ink sm:text-3xl">{companyName(company.name)}</h1>
        {fyeMonth && <p className="mt-1 text-xs text-muted">Fiscal year ends in {fyeMonth}</p>}
      </div>
      {last && (
        <div className="text-right">
          <div className="text-2xl font-semibold tabular-nums text-ink sm:text-3xl">{formatPrice(last.close)}</div>
          {change && (
            <div className={`text-sm tabular-nums ${change.direction === "up" ? "text-accent" : "text-body"}`}>
              {change.abs} ({change.pct})
            </div>
          )}
          <div className="text-xs text-muted">
            Close {formatDate(last.date)}
            {refreshing && <span className="print:hidden"> · refreshing in background</span>}
          </div>
        </div>
      )}
    </header>
  );
}

export function EarningsSummary({ earnings }: { earnings: OverviewData["earnings"] }) {
  const past = earnings.past;
  return (
    <div>
      {earnings.next && (
        <div className="mb-4 border border-line bg-subtle px-3 py-2.5">
          <div className="text-xs text-muted">Next report (estimated from past timing)</div>
          <div className="text-sm text-ink">
            <span className="font-semibold">~{formatDate(earnings.next.reportDate)}</span>
            <span className="text-muted"> · {periodLabel(earnings.next.fiscalYear, earnings.next.fiscalPeriod)} · est.</span>
          </div>
        </div>
      )}
      {past.length === 0 ? (
        <p className="py-4 text-center text-sm text-muted">No earnings releases on file yet.</p>
      ) : (
        <table className="w-full text-sm tabular-nums">
          <thead>
            <tr className="border-b border-line text-xs text-muted">
              <th className="py-1.5 text-left font-normal">Quarter</th>
              <th className="py-1.5 text-left font-normal">Reported</th>
              <th className="py-1.5 text-right font-normal">Revenue</th>
              <th className="py-1.5 text-right font-normal">EPS</th>
            </tr>
          </thead>
          <tbody>
            {past.map((e) => {
              const pending = e.revenue == null && e.epsDiluted == null;
              return (
                <tr key={`${e.fiscalYear}${e.fiscalPeriod}`} className="border-b border-line last:border-b-0">
                  <td className="py-2 text-ink">{periodLabel(e.fiscalYear, e.fiscalPeriod)}</td>
                  <td className="py-2 text-body">{formatDate(e.reportDate)}</td>
                  {pending ? (
                    <td colSpan={2} className="py-2 text-right text-xs text-muted">
                      Figures pending 10-Q
                    </td>
                  ) : (
                    <>
                      <td className="py-2 text-right text-ink">{formatMoney(e.revenue)}</td>
                      <td className="py-2 text-right text-ink">{formatPerShare(e.epsDiluted)}</td>
                    </>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <p className="mt-3 text-xs text-muted">Release dates from 8-K Item 2.02 filings; figures from the 10-Q or 10-K.</p>
    </div>
  );
}

const SOURCE_LABEL: Record<string, string> = {
  "10-K": "the latest 10-K (Item 1, Business)",
  "424B4": "the IPO prospectus (424B4, Business)",
  "S-1": "the S-1 registration statement (Business)",
  "S-1/A": "the amended S-1 (Business)",
};

export function AboutCompany({ about, ai }: { about: OverviewData["about"]; ai: AboutAiView }) {
  if (!about) return <p className="text-sm text-muted">No business description on file yet.</p>;
  if (ai.status === "ready") {
    return (
      <div>
        <div className="space-y-3 text-sm leading-relaxed text-ink">
          {tidyNumbers(ai.description).split("\n\n").map((p, i) => (
            <p key={i}>{p}</p>
          ))}
        </div>
        <p className="mt-3 text-xs text-muted">
          AI summary of {SOURCE_LABEL[about.form] ?? about.form}, filed {formatDate(about.filingDate)}.{" "}
          {about.docUrl && (
            <a href={about.docUrl} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">
              Read the filing ↗
            </a>
          )}{" "}
          {AI_DISCLAIMER}
        </p>
      </div>
    );
  }
  if (ai.status === "pending") return <p className="text-sm text-muted">Writing a plain-English description…</p>;
  return (
    <div>
      <blockquote className="space-y-3 border-l-2 border-line pl-3 text-sm leading-relaxed text-body">
        {about.text.split("\n\n").map((p, i) => (
          <p key={i}>{p}</p>
        ))}
      </blockquote>
      <p className="mt-3 text-xs text-muted">
        Quoted from {SOURCE_LABEL[about.form] ?? about.form}, filed {formatDate(about.filingDate)}.{" "}
        {about.docUrl && (
          <a href={about.docUrl} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">
            Read the filing ↗
          </a>
        )}
      </p>
    </div>
  );
}
