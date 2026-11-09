import "server-only";
import type { Queryable } from "../db/client";
import type { RiskMeasures } from "../financials/risk";
import { readAboutSummary } from "../ingest/about-summary";
import { readBullBear, type BullBear } from "../ingest/bull-bear";
import { readBusinessMetrics, type BusinessMetrics } from "../ingest/business-metrics";
import { readCompsAnalysis, type CompsAnalysis } from "../ingest/comps-analysis";
import { readComps, type CompsData } from "./comps";
import { readOverview, type OverviewData } from "./read-overview";
import { readRisk } from "./risk";

export interface ReportData extends OverviewData {
  generatedAt: Date;
  comps: CompsData | null;
  compsAnalysis: CompsAnalysis | null;
  aboutAi: { description: string; generatedAt: string } | null;
  businessMetrics: BusinessMetrics | null;
  bullBear: BullBear | null;
  risk: RiskMeasures;
}

/**
 * Everything an export contains, read only from the database, so it matches what the reader saw
 * and can never trigger a data fetch or an AI call. Null for a ticker with no stored page.
 */
export async function readReport(q: Queryable, ticker: string, now: Date): Promise<ReportData | null> {
  const overview = await readOverview(q, ticker);
  if (!overview) return null;
  const { name, isBank } = overview.company;
  const [comps, compsAnalysis, aboutAi, businessMetrics, bullBear, risk] = await Promise.all([
    readComps(q, ticker, name, isBank),
    readCompsAnalysis(q, ticker),
    readAboutSummary(q, ticker),
    readBusinessMetrics(q, ticker),
    readBullBear(q, ticker),
    readRisk(q, ticker),
  ]);
  return { ...overview, generatedAt: now, comps, compsAnalysis, aboutAi, businessMetrics, bullBear, risk };
}
