import { readFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import type { FetchFn } from "./queue";

/**
 * EDGAR fixtures mirror the request URL under fixtures/edgar/<host>/<path>. Filing documents
 * (non-JSON) are stored gzipped with a .gz suffix to keep the repo small. JSON may also be
 * gzipped (<name>.json.gz); comps peers' fixtures are.
 */
export const EDGAR_FIXTURES_DIR = path.join(process.cwd(), "fixtures", "edgar");

export function edgarFixturePath(url: string, root: string = EDGAR_FIXTURES_DIR): string {
  const u = new URL(url);
  const rel = path.join(u.host, ...u.pathname.split("/").filter(Boolean));
  return path.join(root, rel.endsWith(".json") ? rel : `${rel}.gz`);
}

export class FixtureMissError extends Error {
  constructor(readonly url: string) {
    super(`No EDGAR fixture for ${url}`);
    this.name = "FixtureMissError";
  }
}

/** A fetch that serves EDGAR fixtures and throws on anything unrecorded (no silent live calls). */
export function createEdgarFixtureFetch(root: string = EDGAR_FIXTURES_DIR): FetchFn & { requests: string[] } {
  const requests: string[] = [];
  const fn = async (url: string) => {
    requests.push(url);
    const file = edgarFixturePath(url, root);
    const isJson = file.endsWith(".json");
    let body: string;
    try {
      body = isJson ? (await readFile(file)).toString("utf8") : gunzipSync(await readFile(file)).toString("utf8");
    } catch {
      try {
        if (!isJson) throw new Error("no fallback");
        body = gunzipSync(await readFile(`${file}.gz`)).toString("utf8");
      } catch {
        throw new FixtureMissError(url);
      }
    }
    return new Response(body, {
      status: 200,
      headers: { "content-type": isJson ? "application/json" : "text/html" },
    });
  };
  return Object.assign(fn, { requests });
}
