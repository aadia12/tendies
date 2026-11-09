import type { CompanyMultiples } from "../comps/multiples";
import type { CompsData } from "../data/comps";
import type { ReportData } from "../data/report";
import type { PeriodValues } from "../data/read-overview";
import { AI_DISCLAIMER } from "../disclaimer";
import { keyMetricPeriods, keyMetricsFor, withMargins } from "../financials/periods";
import type { BullBearArgument, BullBearSource } from "../llm/prompts/bull-bear";
import { COLUMN_LABELS, compsCell, formatColumn } from "../ui/comps-columns";
import { alsoListedNote, businessLineLabel, companyName, noPeerForLine, oneDecimal, otherCompetitorsNote, tidyNumbers, EVENT_TYPE_LABELS, formatDate, formatMetric, formatPercent, formatPrice, metricLabel, periodLabel } from "../ui/format";

const FILINGS_SHOWN = 15;
const ANNUAL_YEARS_SHOWN = 4;

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");

function table(header: string[], rows: string[][]): string {
  const line = (cells: string[]) => `| ${cells.map(cell).join(" | ")} |`;
  return [line(header), line(header.map(() => "---")), ...rows.map(line)].join("\n");
}

const host = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

const sourceLink = (s: BullBearSource) => `[${host(s.url)}${s.publishedOn ? `, ${formatDate(s.publishedOn)}` : ""}](${s.url})`;

function aboutSection(r: ReportData): string[] {
  const out = ["## About the company"];
  if (r.aboutAi) {
    out.push(tidyNumbers(r.aboutAi.description), `*AI summary${r.about ? ` of the ${r.about.form} filed ${formatDate(r.about.filingDate)}` : ""}.*`);
  } else if (r.about) {
    out.push(r.about.text, `*Quoted from the ${r.about.form} filed ${formatDate(r.about.filingDate)}.*`);
  } else {
    out.push("No business description on file yet.");
  }
  return out;
}

/** A summary rather than every daily close, which also keeps licensed price data out of the file. */
function priceSection(r: ReportData): string[] {
  const { bars, latest } = r.prices;
  const out = ["## Price"];
  if (!latest || bars.length === 0) return [...out, "No price history on file yet."];
  const closes = bars.map((b) => b.close);
  const first = bars[0]!;
  const change = latest.close / first.close - 1;
  out.push(
    [
      `- Latest close: ${formatPrice(latest.close)} (${formatDate(latest.date)})`,
      `- Range since ${formatDate(first.date)}: ${formatPrice(Math.min(...closes))} to ${formatPrice(Math.max(...closes))}`,
      `- Change since ${formatDate(first.date)}: ${change >= 0 ? "+" : ""}${formatPercent(change)}`,
    ].join("\n"),
  );
  return out;
}

function riskSection(r: ReportData): string[] {
  const { beta, volatility, marketVolatility, to } = r.risk;
  const out = [`## How much it moves${to ? ` (as of ${formatDate(to)})` : ""}`];
  out.push(
    [
      `- Volatility: ${volatility == null ? "not enough trading history yet" : `${formatPercent(volatility)} a year${marketVolatility == null ? "" : ` (market: ${formatPercent(marketVolatility)})`}`}`,
      `- Beta: ${beta == null ? "not enough trading history yet" : `${oneDecimal(beta)} (the market is 1.0)`}`,
    ].join("\n"),
  );
  out.push("*From daily closes over the past year or since listing. The market is SPY, an ETF that tracks the S&P 500.*");
  return out;
}

function metricsTable(periods: PeriodValues[], isBank: boolean): string | null {
  const metrics = keyMetricsFor(isBank).filter((m) => periods.some((p) => p.values[m] != null));
  if (periods.length === 0 || metrics.length === 0) return null;
  const label = (m: string) => (isBank && m === "revenue" ? "Total revenue" : metricLabel(m));
  return table(["", ...periods.map((p) => periodLabel(p.fiscalYear, p.fiscalPeriod))], metrics.map((m) => [label(m), ...periods.map((p) => formatMetric(m, p.values[m] ?? null))]));
}

function keyMetricsSection(r: ReportData): string[] {
  const { financials, company, asOf, businessMetrics } = r;
  const out = [`## Key metrics${asOf.financials ? ` (from the filing of ${formatDate(asOf.financials)})` : ""}`];
  const quarters = metricsTable(keyMetricPeriods(financials.quarters, financials.annual), company.isBank);
  out.push(quarters ?? "No quarterly or annual reports filed yet.");
  const years = financials.annual.filter((p) => p.periodEnd != null).slice(-ANNUAL_YEARS_SHOWN).map(withMargins);
  const annual = metricsTable(years, company.isBank);
  if (financials.quarters.some((p) => p.periodEnd != null) && annual) out.push("### By year", annual);
  if (businessMetrics && businessMetrics.metrics.length > 0) {
    out.push(
      "### About the business",
      businessMetrics.metrics.map((m) => `- ${m.name}: ${m.latest}${m.year_ago ? ` (${m.year_ago} a year ago)` : ""}`).join("\n"),
      `*${businessMetrics.metrics[0]!.period}. Pulled by AI from the ${businessMetrics.form} filed ${formatDate(businessMetrics.filingDate)}.*`,
    );
  }
  return out;
}

/** Grouped by business line for an AI set, as on the page. */
function whyThesePeers(comps: CompsData): string[] {
  const reason = (p: CompsData["peers"][number]) => `- ${p.ticker}: ${p.rationale}`;
  if (!comps.peers.some((p) => p.rationale)) return [];
  if (comps.lines.length === 0) return ["### Why these peers", comps.peers.filter((p) => p.rationale).map(reason).join("\n")];
  const groups = comps.lines.map((line) => {
    const peers = comps.peers.filter((p) => p.line === line.name && p.rationale);
    const also = alsoListedNote(comps.peers.filter((p) => p.alsoLines.includes(line.name)).map((p) => p.ticker));
    return [`**${businessLineLabel(line)}**`, [...peers.map(reason), ...(also ? [`- ${also}`] : [])].join("\n") || `- ${noPeerForLine(line)}`].join("\n");
  });
  const when = comps.chosenAt ? `, as of ${formatDate(comps.chosenAt)}` : "";
  return ["### Why these peers", ...groups, `*Peers chosen by AI from the company's latest annual report, matched to its mix of businesses${when}.*`];
}

function compsSection(r: ReportData): string[] {
  const { comps, compsAnalysis } = r;
  if (!comps) return ["## Comps", "We haven't chosen peers for this company yet."];
  const out = [`## Comps${comps.asOf ? ` (prices as of ${formatDate(comps.asOf)})` : ""}`];
  const header = ["Company", ...comps.columns.map((k) => COLUMN_LABELS[k].label)];
  const row = (c: CompanyMultiples, isTarget: boolean) => [
    `${c.ticker}${isTarget ? " (this company)" : ` (${companyName(c.name)})`}`,
    ...comps.columns.map((k) => compsCell(c, k).text),
  ];
  const rows = [row(comps.target, true), ...comps.peers.map((p) => row(p, false)), ["Peer median", ...comps.columns.map((k) => formatColumn(k, comps.medians[k]))]];
  out.push(table(header, rows));
  const others = otherCompetitorsNote(comps.otherCompetitors);
  if (others) out.push(others);
  out.push(...whyThesePeers(comps));
  if (compsAnalysis) out.push("### Explanation", tidyNumbers(compsAnalysis.summary), `*AI explanation, as of ${formatDate(compsAnalysis.generatedAt)}.*`);
  out.push("*Figures cover the last twelve months. EV (enterprise value) is approximately market cap plus long-term debt, minus cash. EBITDA is operating income plus depreciation and amortization. NM means not meaningful, and — means not available.*");
  return out;
}

function argumentList(items: BullBearArgument[]): string {
  return items
    .map((a) => {
      const from = a.sources.length > 0 ? a.sources.map(sourceLink).join(", ") : "from the company's filings and figures";
      return `- **${a.label}:** ${tidyNumbers(a.point)} (${from})`;
    })
    .join("\n");
}

function bullBearSection(r: ReportData): string[] {
  if (!r.bullBear) return [];
  return [
    `## Bull and bear case (as of ${formatDate(r.bullBear.generatedAt)})`,
    "### Bull (long) arguments",
    argumentList(r.bullBear.bulls),
    "### Bear (short) arguments",
    argumentList(r.bullBear.bears),
    "*Arguments made by investors, analysts, and the media, gathered by AI from the web and SEC filings. They're claims, not facts we've checked, and they aren't our view.*",
  ];
}

function bigMovesSection(r: ReportData): string[] {
  const moves = r.chartEvents.flatMap((e) => (e.move ? [e.move] : []));
  if (moves.length === 0) return [];
  return [
    "## Big price moves",
    moves.map((m) => `- ${formatDate(m.date)}, ${m.pct > 0 ? "up" : "down"} ${Math.abs(m.pct)}%: **${tidyNumbers(m.headline)}.** ${tidyNumbers(m.summary)} (${m.sources.map(sourceLink).join(", ")})`).join("\n"),
    "*Reasons reported at the time, gathered by AI from news coverage. We haven't checked them, and a stock can move for more than one reason.*",
  ];
}

function earningsSection(r: ReportData): string[] {
  const { past, next } = r.earnings;
  const out = ["## Earnings"];
  if (next) out.push(`Next report, estimated from past timing: about ${formatDate(next.reportDate)} (${periodLabel(next.fiscalYear, next.fiscalPeriod)}).`);
  if (past.length === 0) return [...out, "No earnings releases on file yet."];
  out.push(table(["Quarter", "Reported", "Revenue", "Earnings per share"], past.slice(0, 8).map((e) => [periodLabel(e.fiscalYear, e.fiscalPeriod), formatDate(e.reportDate), formatMetric("revenue", e.revenue), formatMetric("eps_diluted", e.epsDiluted)])));
  return out;
}

function filingsSection(r: ReportData): string[] {
  const filings = r.events.slice(0, FILINGS_SHOWN);
  if (filings.length === 0) return [];
  const lines = filings.map((e) => {
    const title = e.sourceUrl ? `[${e.title}](${e.sourceUrl})` : e.title;
    const summary = e.summary ? `\n  AI summary: ${tidyNumbers(e.summary.headline)}. ${tidyNumbers(e.summary.summary)}` : "";
    return `- ${formatDate(e.date)}, ${EVENT_TYPE_LABELS[e.type] ?? e.type}: ${title}${summary}`;
  });
  return [`## Latest filings${r.asOf.events ? ` (checked ${formatDate(r.asOf.events)})` : ""}`, lines.join("\n")];
}

/** A plain-text copy of a research page, meant to be pasted into the reader's own AI tools. */
export function reportToMarkdown(r: ReportData): string {
  const { company } = r;
  const header = [
    `# ${companyName(company.name)} (${company.ticker}): research report`,
    `Generated by Tendies on ${formatDate(r.generatedAt.toISOString())}.${company.exchange ? ` Listed on ${company.exchange}.` : ""}${company.filerType === "recent_ipo" && company.ipoDate ? ` Recent IPO, ${formatDate(company.ipoDate)}.` : ""} Figures come from SEC filings, and prices are end-of-day.`,
  ];
  const sections = [aboutSection(r), priceSection(r), riskSection(r), keyMetricsSection(r), compsSection(r), bullBearSection(r), bigMovesSection(r), earningsSection(r), filingsSection(r)];
  return [...header, ...sections.flat(), AI_DISCLAIMER].join("\n\n") + "\n";
}

export const reportFileName = (r: ReportData) => `${r.company.ticker}-tendies-report-${r.generatedAt.toISOString().slice(0, 10)}.md`;
