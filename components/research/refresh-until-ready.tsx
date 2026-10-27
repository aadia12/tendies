"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

/**
 * Re-renders the page every few seconds while background work (the comps build) is running,
 * then stops: either the server stops rendering this component (work done) or time runs out.
 */
export function RefreshUntilReady({ everyMs = 4000, maxMs = 60_000 }: { everyMs?: number; maxMs?: number }) {
  const router = useRouter();
  const [gaveUp, setGaveUp] = useState(false);

  useEffect(() => {
    const started = Date.now();
    const id = setInterval(() => {
      if (Date.now() - started > maxMs) {
        clearInterval(id);
        setGaveUp(true);
        return;
      }
      router.refresh();
    }, everyMs);
    return () => clearInterval(id);
  }, [router, everyMs, maxMs]);

  return gaveUp ? <span className="text-xs text-muted">Still working. Reload the page in a minute.</span> : null;
}
