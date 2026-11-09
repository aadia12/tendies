import type { RiskMeasures } from "@/lib/financials/risk";
import { formatPercent, oneDecimal } from "@/lib/ui/format";
import { THEME } from "@/lib/ui/theme";

/** Green at the calm end, red at the jumpy end. These show how much a stock moves, not whether it's good. */
const GRADIENT = `linear-gradient(to right, ${THEME.up}, #eab308, ${THEME.down})`;

interface Scale {
  max: number;
  ticks: number[];
  format: (v: number) => string;
}

const BETA_SCALE: Scale = { max: 2.5, ticks: [0, 1, 2], format: (v) => v.toFixed(1) };
const VOLATILITY_SCALE: Scale = { max: 0.8, ticks: [0, 0.2, 0.4, 0.6, 0.8], format: (v) => `${Math.round(v * 100)}%` };

/** Where a value sits on a scale, as a percentage of its width. Values past either end stay on it. */
export const scalePosition = (value: number, max: number) => Math.min(100, Math.max(0, (value / max) * 100));

function Slider({ label, value, display, scale, explain, market, marketLabel }: { label: string; value: number | null; display: string; scale: Scale; explain: string; market: number | null; marketLabel: string }) {
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-sm font-medium text-ink">{label}</h3>
        <span className="text-lg font-semibold tabular-nums text-ink">{value == null ? "—" : display}</span>
      </div>
      <div
        role="img"
        aria-label={value == null ? `${label}: not enough history yet` : `${label}: ${display}, on a scale from ${scale.format(0)} to ${scale.format(scale.max)}`}
        className="relative mt-5 h-2"
        style={{ background: GRADIENT, opacity: value == null ? 0.25 : 1 }}
      >
        {market != null && value != null && (
          <div className="absolute -top-1 bottom-[-4px] w-px bg-body" style={{ left: `${scalePosition(market, scale.max)}%` }}>
            <span className="absolute -top-4 left-1/2 -translate-x-1/2 whitespace-nowrap text-[10px] text-muted">{marketLabel}</span>
          </div>
        )}
        {value != null && <div className="absolute -top-1.5 bottom-[-6px] w-1 -translate-x-1/2 border border-surface bg-ink" style={{ left: `${scalePosition(value, scale.max)}%` }} />}
      </div>
      <div className="relative mt-2 h-4 text-[10px] tabular-nums text-muted">
        {scale.ticks.map((t) => (
          <span key={t} className="absolute -translate-x-1/2 first:translate-x-0" style={{ left: `${scalePosition(t, scale.max)}%` }}>
            {scale.format(t)}
          </span>
        ))}
      </div>
      <p className="mt-2 text-xs leading-relaxed text-body">{explain}</p>
    </div>
  );
}

export function RiskSliders({ risk, loadingMarket }: { risk: RiskMeasures; loadingMarket: boolean }) {
  const { beta, volatility, marketVolatility } = risk;
  const betaExplain =
    beta != null
      ? `Tends to move about ${Math.abs(beta).toFixed(1)}% ${beta < 0 ? "the opposite way " : ""}when the market moves 1%. Above 1 means it swings more than the market; below 1, less.`
      : loadingMarket
        ? "Loading market prices…"
        : "Not enough trading history yet. This needs about 6 months.";
  const volatilityExplain =
    volatility != null
      ? `In a typical year, the price has swung roughly ${Math.round(volatility * 100)}% up or down from where it started.`
      : "Not enough trading history yet. This needs about 3 months.";
  return (
    <div>
      <div className="grid gap-8 md:grid-cols-2">
        <Slider label="Volatility" value={volatility} display={formatPercent(volatility)} scale={VOLATILITY_SCALE} explain={volatilityExplain} market={marketVolatility} marketLabel="Market" />
        <Slider label="Beta" value={beta} display={beta == null ? "—" : oneDecimal(beta)} scale={BETA_SCALE} explain={betaExplain} market={1} marketLabel="Market" />
      </div>
      <p className="mt-4 text-xs text-muted">
        From daily closing prices over the past year or since listing. &ldquo;Market&rdquo; is SPY, an ETF that tracks the S&amp;P 500. Sites using longer periods will show different numbers. How a stock moved in the past may not match how it moves in the future.
      </p>
    </div>
  );
}
