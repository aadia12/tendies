"use client";

import type { ReactNode } from "react";

export function Badge({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "accent" }) {
  const color = tone === "accent" ? "border-accent text-accent" : "border-line text-muted";
  return (
    <span className={`inline-flex items-center border px-1.5 py-0.5 text-[11px] font-medium uppercase tracking-wide ${color}`}>
      {children}
    </span>
  );
}

/** A row of square toggle buttons; `isOn`/`onToggle` make it single- or multi-select. */
export function ToggleGroup<T extends string>({
  options,
  isOn,
  onToggle,
  label,
}: {
  options: { value: T; label: string }[];
  isOn: (v: T) => boolean;
  onToggle: (v: T) => void;
  label: string;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap">
      {options.map((o, i) => {
        const on = isOn(o.value);
        return (
          <button
            key={o.value}
            type="button"
            aria-pressed={on}
            onClick={() => onToggle(o.value)}
            className={`border px-2.5 py-1 text-xs transition-colors ${i > 0 ? "-ml-px" : ""} ${
              on ? "relative z-10 border-ink bg-ink text-surface" : "border-line bg-surface text-body hover:bg-subtle"
            }`}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
