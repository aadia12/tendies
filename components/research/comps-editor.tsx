"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { AddPeerResult } from "@/lib/ingest/comps";

const MAX_PEERS = 10;

export function CompsEditor({ ticker, peers, defaultPeers }: { ticker: string; peers: string[]; defaultPeers: string[] }) {
  const router = useRouter();
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [navigating, startTransition] = useTransition();

  const isDefault = peers.length === defaultPeers.length && peers.every((p, i) => p === defaultPeers[i]);

  function go(next: string[]) {
    const matchesDefault = next.length === defaultPeers.length && next.every((p, i) => p === defaultPeers[i]);
    startTransition(() => router.push(`/stock/${ticker}/comps${matchesDefault ? "" : `?peers=${next.join(",")}`}`, { scroll: false }));
  }

  async function add(e: React.FormEvent) {
    e.preventDefault();
    const wanted = input.trim().toUpperCase();
    if (!wanted) return;
    setError(null);
    if (wanted === ticker) return setError(`${ticker} is the company being compared.`);
    if (peers.includes(wanted)) return setError(`${wanted} is already in the list.`);
    if (peers.length >= MAX_PEERS) return setError(`You can compare up to ${MAX_PEERS} companies at once.`);
    setAdding(true);
    try {
      const res = await fetch("/api/comps/peers", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ticker: wanted }) });
      const result = (await res.json()) as AddPeerResult;
      if (result.status === "ok") {
        setInput("");
        go([...peers, result.ticker]);
      } else {
        setError(`Couldn't add ${wanted}: ${result.reason}.`);
      }
    } catch {
      setError(`Couldn't add ${wanted}. Try again in a moment.`);
    } finally {
      setAdding(false);
    }
  }

  const busy = adding || navigating;
  return (
    <section className="border border-line bg-surface px-4 py-4 sm:px-5" aria-label="Choose peers">
      <h2 className="text-sm font-semibold text-ink">Compare {ticker} with</h2>
      <ul className="mt-3 flex flex-wrap gap-2">
        {peers.map((p) => (
          <li key={p} className="flex items-center gap-2 border border-line px-2 py-1 text-sm text-ink">
            {p}
            <button type="button" aria-label={`Remove ${p}`} disabled={busy} onClick={() => go(peers.filter((x) => x !== p))} className="text-muted hover:text-accent disabled:opacity-50">
              ×
            </button>
          </li>
        ))}
        {peers.length === 0 && <li className="py-1 text-sm text-muted">No peers yet. Add a ticker below.</li>}
      </ul>
      <form onSubmit={add} className="mt-3 flex flex-wrap items-center gap-2">
        <label htmlFor="add-peer" className="sr-only">
          Add a ticker
        </label>
        <input
          id="add-peer"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Add a ticker, e.g. TSLA"
          autoComplete="off"
          maxLength={10}
          className="w-52 border border-line bg-surface px-2 py-1.5 text-sm text-ink placeholder:text-faint focus:border-accent focus:outline-none"
        />
        <button type="submit" disabled={busy || !input.trim()} className="border border-accent px-3 py-1.5 text-sm text-accent hover:bg-subtle disabled:opacity-50">
          {adding ? "Adding…" : "Add"}
        </button>
        {!isDefault && defaultPeers.length > 0 && (
          <button type="button" disabled={busy} onClick={() => go(defaultPeers)} className="text-xs text-muted hover:text-ink disabled:opacity-50">
            Reset to our peers
          </button>
        )}
      </form>
      {error && <p className="mt-2 text-xs text-accent">{error}</p>}
      <p className="mt-2 text-xs text-muted">Your changes stay on this page and in its link. They don&apos;t change the Overview.</p>
    </section>
  );
}
