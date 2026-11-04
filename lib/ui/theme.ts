/**
 * Colors the chart canvas needs as literal values. Keep in sync with the tokens in app/globals.css:
 * a neutral palette plus one accent, with green and red only for big-move arrows and risk sliders.
 */
export const THEME = {
  ink: "#111111",
  text: "#404040",
  muted: "#737373",
  faint: "#a3a3a3",
  line: "#e5e5e5",
  grid: "#f2f2f2",
  surface: "#ffffff",
  accent: "#1f5eff",
  accentFill: "rgba(31, 94, 255, 0.10)",
  accentFillEnd: "rgba(31, 94, 255, 0)",
  /** Big-move arrows, and the ends of the risk sliders. */
  up: "#16a34a",
  down: "#dc2626",
} as const;
