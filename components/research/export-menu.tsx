"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

/** Long enough for the chart to draw before a report opened just to be printed. */
const PRINT_AFTER_LOAD_MS = 1500;

/** Collapsed sections don't print, so they open for the printout and close again afterwards. */
function useOpenDetailsForPrinting() {
  useEffect(() => {
    let opened: HTMLDetailsElement[] = [];
    const before = () => {
      opened = [...document.querySelectorAll("details:not([open])")] as HTMLDetailsElement[];
      opened.forEach((d) => (d.open = true));
    };
    const after = () => {
      opened.forEach((d) => (d.open = false));
      opened = [];
    };
    window.addEventListener("beforeprint", before);
    window.addEventListener("afterprint", after);
    return () => {
      window.removeEventListener("beforeprint", before);
      window.removeEventListener("afterprint", after);
    };
  }, []);
}

export function ExportMenu({ ticker, onOverview, stillLoading }: { ticker: string; onOverview: boolean; stillLoading: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const url = `/api/export/${encodeURIComponent(ticker)}`;

  useOpenDetailsForPrinting();

  // The PDF is always the full Overview, so other tabs come here first to print it.
  useEffect(() => {
    if (!onOverview || !new URLSearchParams(window.location.search).has("print")) return;
    const timer = setTimeout(() => {
      window.history.replaceState(null, "", window.location.pathname);
      window.print();
    }, PRINT_AFTER_LOAD_MS);
    return () => clearTimeout(timer);
  }, [onOverview]);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!menu.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);

  async function copy() {
    setMessage(null);
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(String(res.status));
      await navigator.clipboard.writeText(await res.text());
      setMessage("Copied. Paste it into your AI tool.");
    } catch {
      setMessage("Couldn't copy. Try downloading it instead.");
    }
  }

  function savePdf() {
    setOpen(false);
    if (onOverview) window.print();
    else router.push(`/stock/${encodeURIComponent(ticker)}?print=1`);
  }

  const item = "block w-full px-3 py-2 text-left text-sm text-ink hover:bg-subtle";
  return (
    <div ref={menu} className="relative shrink-0 print:hidden">
      <button type="button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="border border-line px-3 py-1.5 text-sm text-ink hover:border-ink">
        Export
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-full z-30 mt-1 w-64 border border-line bg-surface">
          <button type="button" role="menuitem" onClick={() => void copy()} className={item}>
            Copy as Markdown
            <span className="block text-xs text-muted">To paste into your own AI tools</span>
          </button>
          <a role="menuitem" href={url} download onClick={() => setOpen(false)} className={item}>
            Download Markdown
          </a>
          <button type="button" role="menuitem" onClick={savePdf} className={item}>
            Save as PDF
            <span className="block text-xs text-muted">Choose &ldquo;Save as PDF&rdquo; in the print window</span>
          </button>
          {stillLoading && <p className="border-t border-line px-3 py-2 text-xs text-muted">Some AI sections are still being written and won&apos;t be included yet.</p>}
          {message && <p className="border-t border-line px-3 py-2 text-xs text-body">{message}</p>}
        </div>
      )}
    </div>
  );
}
