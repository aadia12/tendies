/** Words that don't tell two companies apart. */
const FILLER = new Set([
  "the", "inc", "incorporated", "corp", "corporation", "co", "company", "companies", "ltd", "limited", "plc", "llc", "lp",
  "holdings", "holding", "group", "class", "common", "stock", "new", "pbc",
]);

function words(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/\/[a-z]{2,3}\/?$/, "") // EDGAR's state suffix, as in "WELLS FARGO & COMPANY/MN"
    .replace(/[&'’.]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !FILLER.has(w));
}

/**
 * Whether a company name the AI gave and the name EDGAR has for that ticker plausibly mean the same
 * company: same first word ("Meta Platforms" vs "Meta Platforms, Inc."), the same letters run
 * together ("ExxonMobil" vs "EXXON MOBIL CORP"), or initials ("AMD" vs "ADVANCED MICRO DEVICES INC").
 * Catches a made-up or mixed-up ticker before it lands in a comps table.
 */
export function namesMatch(given: string, filed: string): boolean {
  const a = words(given);
  const b = words(filed);
  if (a.length === 0 || b.length === 0) return given.trim().toLowerCase() === filed.trim().toLowerCase();
  if (a[0] === b[0] || a.join("") === b.join("")) return true;
  const initials = (ws: string[]) => ws.map((w) => w[0]).join("");
  return (a.length === 1 && a[0] === initials(b)) || (b.length === 1 && b[0] === initials(a));
}
