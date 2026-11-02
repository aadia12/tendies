import type { ReactNode } from "react";

/** Data card: title, an "as of" date (required on every data card), optional controls, body. */
export function Card({
  title,
  asOf,
  action,
  children,
  className = "",
}: {
  title: string;
  /** Already formatted, e.g. "Oct 23, 2026". */
  asOf: string | null;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`min-w-0 border border-line bg-surface ${className}`}>
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-line px-4 py-3 sm:px-5">
        <h2 className="text-sm font-semibold text-ink">{title}</h2>
        <div className="flex flex-wrap items-center gap-3">
          {action}
          <span className="text-xs text-muted">As of {asOf ?? "—"}</span>
        </div>
      </header>
      <div className="px-4 py-4 sm:px-5">{children}</div>
    </section>
  );
}
