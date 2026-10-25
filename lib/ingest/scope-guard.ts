import type { EdgarFiling } from "../providers/edgar/types";
import { ANNUAL_FORMS, FOREIGN_FORMS, PERIODIC_FORMS, REGISTRATION_FORMS } from "./forms";

export type FilerType = "domestic" | "recent_ipo";

export type ScopeDecision =
  | { supported: true; filerType: FilerType }
  | { supported: false; reason: "foreign_filer" | "no_periodic_filings"; forms: string[]; detail: string };

/**
 * v1 covers U.S. domestic filers (10-K/10-Q), including recent IPOs that so far have only an S-1
 * and a few 10-Qs. Foreign private issuers (20-F/40-F/6-K) are v2, and anything with neither
 * periodic reports nor a registration statement (ETFs, funds, shells) is out of scope.
 */
export function classifyFiler(filings: EdgarFiling[]): ScopeDecision {
  const forms = new Set(filings.map((f) => f.form));
  const has = (set: Set<string>) => [...set].some((f) => forms.has(f));

  if (has(FOREIGN_FORMS) && !has(PERIODIC_FORMS)) {
    return {
      supported: false,
      reason: "foreign_filer",
      forms: [...FOREIGN_FORMS].filter((f) => forms.has(f)),
      detail: "Foreign private issuers (20-F / 6-K filers) aren't supported yet.",
    };
  }
  if (has(ANNUAL_FORMS)) return { supported: true, filerType: "domestic" };
  if (has(PERIODIC_FORMS) || has(REGISTRATION_FORMS)) return { supported: true, filerType: "recent_ipo" };
  return {
    supported: false,
    reason: "no_periodic_filings",
    forms: [],
    detail: "No 10-K, 10-Q, or S-1 filings found; this security isn't supported yet.",
  };
}

/** SEC SIC 6020-6036: commercial banks and savings institutions. */
export function isBankSic(sic: string | null | undefined): boolean {
  const n = Number(sic);
  return Number.isInteger(n) && n >= 6020 && n <= 6036;
}
