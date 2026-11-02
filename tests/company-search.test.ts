import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveSearch, searchCompanies, searchDirectory } from "@/lib/data/company-search";
import type { Db } from "@/lib/db/client";
import { directoryIsStale, normalizeName, refreshTickerDirectory } from "@/lib/ingest/ticker-directory";
import type { EdgarClient, TickerEntry } from "@/lib/providers/edgar/client";
import { FIXED_NOW, fixtureDeps } from "./helpers/deps";
import { countRows, createTestDb } from "./helpers/test-db";

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});

const entry = (ticker: string, name: string): TickerEntry => ({ ticker, cik: ticker, name });
const edgarWith = (entries: TickerEntry[]) => ({ listTickers: async () => entries }) as unknown as EdgarClient;
const tickers = (rows: { ticker: string }[]) => rows.map((r) => r.ticker);

async function seed(entries: TickerEntry[]) {
  await db.query("delete from ticker_directory");
  await db.query("delete from refresh_log where key in ('company_tickers', 'ticker-directory')");
  await refreshTickerDirectory({ db, edgar: edgarWith(entries), now: () => FIXED_NOW });
}

describe("normalizeName", () => {
  it("ignores case and punctuation", () => {
    expect(normalizeName("Macy's, Inc.")).toBe("macys inc");
    expect(normalizeName("AT&T INC")).toBe("at t inc");
    expect(normalizeName("  ...  ")).toBe("");
  });
});

describe("the five test tickers", () => {
  beforeAll(async () => {
    await db.query("delete from ticker_directory");
    await refreshTickerDirectory({ db, edgar: fixtureDeps(db).edgar, now: () => FIXED_NOW });
  });

  it.each([
    ["apple", "AAPL"],
    ["nvidia", "NVDA"],
    ["green plains", "GPRE"],
    ["space exploration", "SPCX"],
    ["jpmorgan", "JPM"],
    ["jp morgan", "JPM"],
    ["JPM", "JPM"],
    ["aapl", "AAPL"],
  ])("%s finds %s first", async (query, ticker) => {
    expect((await searchDirectory(db, query))[0]?.ticker).toBe(ticker);
  });

  it("brand names that aren't the legal name still work", async () => {
    expect((await searchDirectory(db, "google"))[0]?.ticker).toBe("GOOGL");
    expect((await searchDirectory(db, "spacex"))[0]?.ticker).toBe("SPCX");
    expect((await searchDirectory(db, "chase"))[0]?.ticker).toBe("JPM");
  });
});

const RANKING_LIST = [
  ["AAPL", "Apple Inc."],
  ["F", "FORD MOTOR CO"],
  ["T", "AT&T INC"],
  ["TMUS", "T-Mobile US, Inc."],
  ["BRK-B", "BERKSHIRE HATHAWAY INC"],
  ["MACY", "Macy's, Inc."],
  ["KO", "COCA COLA CO"],
  ["APP", "APPLOVIN CORP"],
  ["APLE", "Apple Hospitality REIT, Inc."],
  ["FORD", "FORWARD INDUSTRIES INC"],
].map(([ticker, name], i) => ({ ticker: ticker!, name: name!, cik: String(i) }));

describe("ranking", () => {
  beforeAll(async () => {
    await seed(RANKING_LIST);
  });
  beforeEach(async () => {
    const [row] = await db.query<{ n: number }>("select count(*) as n from ticker_directory");
    if (row?.n !== RANKING_LIST.length) await seed(RANKING_LIST);
  });

  it("the larger company wins between an exact ticker and a whole first word", async () => {
    expect(tickers(await searchDirectory(db, "ford"))).toEqual(["F", "FORD"]);
  });

  it("a one-letter ticker matches exactly, ahead of larger companies that start with it", async () => {
    expect((await searchDirectory(db, "t"))[0]?.ticker).toBe("T");
    expect(tickers(await searchDirectory(db, "t"))).toContain("TMUS");
  });

  it("a prefix finds the big company, not only tickers that start with it", async () => {
    expect(tickers(await searchDirectory(db, "app"))).toEqual(["APP", "AAPL", "APLE"]);
    expect(tickers(await searchDirectory(db, "appl"))).toEqual(["AAPL", "APP", "APLE"]);
  });

  it("matches later words and ignores punctuation and spacing", async () => {
    expect(tickers(await searchDirectory(db, "hathaway"))).toEqual(["BRK-B"]);
    expect(tickers(await searchDirectory(db, "macys"))).toEqual(["MACY"]);
    expect(tickers(await searchDirectory(db, "coca-cola"))).toEqual(["KO"]);
    expect(tickers(await searchDirectory(db, "cocacola"))).toEqual(["KO"]);
  });

  it("accepts a dot in a share class ticker", async () => {
    expect(tickers(await searchDirectory(db, "BRK.B"))).toEqual(["BRK-B"]);
  });

  it("returns nothing for empty, punctuation-only, or unmatched text, and SQL wildcards aren't wildcards", async () => {
    for (const q of ["", "   ", "...", "%", "_", "zzzzqqq"]) expect(await searchDirectory(db, q)).toEqual([]);
  });

  it("shows each company once, under the ticker that best matches", async () => {
    await seed([
      { ticker: "JPM", cik: "1", name: "JPMORGAN CHASE & CO" },
      { ticker: "JPM-PC", cik: "1", name: "JPMORGAN CHASE & CO" },
      { ticker: "GOOGL", cik: "2", name: "Alphabet Inc." },
      { ticker: "GOOG", cik: "2", name: "Alphabet Inc." },
      { ticker: "JPST", cik: "3", name: "JPM Short Fund" },
    ]);
    expect(tickers(await searchDirectory(db, "jpmorgan"))).toEqual(["JPM"]);
    expect(tickers(await searchDirectory(db, "alphabet"))).toEqual(["GOOGL"]);
    expect(tickers(await searchDirectory(db, "goog"))).toEqual(["GOOG"]); // an exact ticker is still honored
    expect(tickers(await searchDirectory(db, "JPM-PC"))).toEqual(["JPM-PC"]);
  });

  it("caps how many it returns", async () => {
    await seed([entry("AAA", "Alpha"), entry("ABB", "Beta"), entry("ACC", "Gamma")].map((e, i) => ({ ...e, cik: String(i) })));
    expect(await searchDirectory(db, "a", 2)).toHaveLength(2);
  });
});

describe("keeping the list current", () => {
  beforeEach(async () => {
    await seed([entry("AAA", "First Co"), entry("BBB", "Second Co")]);
  });

  it("updates names and order, adds new tickers, and removes delisted ones", async () => {
    await refreshTickerDirectory({ db, edgar: edgarWith([entry("CCC", "Third Co"), entry("AAA", "Renamed Co")]), now: () => FIXED_NOW });
    expect(tickers(await db.query<{ ticker: string }>("select ticker from ticker_directory order by position"))).toEqual(["CCC", "AAA"]);
    expect(tickers(await searchDirectory(db, "renamed"))).toEqual(["AAA"]);
    expect(await searchDirectory(db, "second")).toEqual([]);
  });

  it("an empty response from the SEC never wipes the list", async () => {
    expect(await refreshTickerDirectory({ db, edgar: edgarWith([]), now: () => FIXED_NOW })).toBe("empty");
    expect(await countRows(db, "ticker_directory")).toBe(2);
  });

  it("a fresh list costs no SEC calls, and an old one is served now and refreshed in the background", async () => {
    const tasks: (() => Promise<unknown>)[] = [];
    let calls = 0;
    const edgar = { listTickers: async () => (calls++, [entry("AAA", "First Co"), entry("NEW", "Newer Co")]) } as unknown as EdgarClient;
    const schedule = (t: () => Promise<unknown>) => void tasks.push(t);

    await searchCompanies("first", { db, edgar, now: () => FIXED_NOW, schedule });
    expect(tasks).toHaveLength(0);
    expect(calls).toBe(0);

    const later = new Date(FIXED_NOW.getTime() + 25 * 60 * 60 * 1000);
    expect(await directoryIsStale(db, later)).toBe(true);
    const results = await searchCompanies("newer", { db, edgar, now: () => later, schedule });
    expect(results).toEqual([]); // the reader isn't kept waiting on the SEC
    expect(tasks).toHaveLength(1);
    await tasks[0]!();
    expect(tickers(await searchDirectory(db, "newer"))).toEqual(["NEW"]);
  });

  it("a never-filled list is filled before answering", async () => {
    await db.query("delete from ticker_directory");
    await db.query("delete from refresh_log where key = 'company_tickers'");
    const edgar = edgarWith([entry("AAPL", "Apple Inc.")]);
    expect(tickers(await searchCompanies("apple", { db, edgar, now: () => FIXED_NOW, schedule: () => undefined }))).toEqual(["AAPL"]);
  });
});

describe("pressing Enter", () => {
  beforeAll(async () => {
    await seed([entry("AAPL", "Apple Inc."), entry("F", "FORD MOTOR CO")]);
  });
  const deps = () => ({ db, edgar: edgarWith([]), now: () => FIXED_NOW, schedule: () => undefined });

  it("opens the top match for a name or a ticker, and nothing when there's no match", async () => {
    expect(await resolveSearch("apple", deps())).toBe("AAPL");
    expect(await resolveSearch("aapl", deps())).toBe("AAPL");
    expect(await resolveSearch("ford motor", deps())).toBe("F");
    expect(await resolveSearch("zzzzqqq", deps())).toBeNull();
  });
});
