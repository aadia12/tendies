import { z } from "zod";

/** sec.gov/files/company_tickers.json: { "0": { cik_str, ticker, title }, ... } */
export const CompanyTickersSchema = z.record(
  z.string(),
  z.object({ cik_str: z.number(), ticker: z.string(), title: z.string() }),
);

const RecentFilingsSchema = z.object({
  accessionNumber: z.array(z.string()),
  filingDate: z.array(z.string()),
  reportDate: z.array(z.string()),
  acceptanceDateTime: z.array(z.string()),
  form: z.array(z.string()),
  items: z.array(z.string()),
  primaryDocument: z.array(z.string()),
});

/** data.sec.gov/submissions/CIK##########.json (fields we use). */
export const SubmissionsSchema = z.object({
  cik: z.string(),
  name: z.string(),
  tickers: z.array(z.string()),
  exchanges: z.array(z.string().nullable()),
  sic: z.string(),
  sicDescription: z.string(),
  fiscalYearEnd: z.string().nullable(),
  category: z.string().nullable().optional(),
  filings: z.object({
    recent: RecentFilingsSchema,
    files: z.array(z.object({ name: z.string(), filingCount: z.number(), filingFrom: z.string(), filingTo: z.string() })),
  }),
});
export type Submissions = z.infer<typeof SubmissionsSchema>;

/** One row of `filings.recent`, de-columnized. */
export interface EdgarFiling {
  accessionNo: string;
  filingDate: string;
  reportDate: string | null;
  acceptanceDateTime: string | null;
  form: string;
  items: string[];
  primaryDocument: string;
}

const FactSchema = z.object({
  start: z.string().optional(),
  end: z.string(),
  val: z.number(),
  accn: z.string(),
  fy: z.number().nullable().optional(),
  fp: z.string().nullable().optional(),
  form: z.string(),
  filed: z.string(),
  frame: z.string().optional(),
});
export type XbrlFact = z.infer<typeof FactSchema>;

/** data.sec.gov/api/xbrl/companyfacts/CIK##########.json */
export const CompanyFactsSchema = z.object({
  cik: z.union([z.number(), z.string()]),
  entityName: z.string(),
  facts: z.record(
    z.string(), // taxonomy: us-gaap, dei, ifrs-full, ...
    z.record(
      z.string(), // tag
      z.object({
        label: z.string().nullable().optional(),
        units: z.record(z.string(), z.array(FactSchema)),
      }),
    ),
  ),
});
export type CompanyFacts = z.infer<typeof CompanyFactsSchema>;

export interface FetchedJson<T> {
  data: T;
  etag: string | null;
  url: string;
}
