/**
 * Minimal structured logger. Every message passes through `redact`, so a URL carrying an API key
 * (Marketstack sends `access_key` as a query param) can never reach a log line.
 */

const SECRET_PARAM = /([?&](?:access_key|api_key|apikey|key|token)=)[^&\s"']+/gi;
const ANTHROPIC_KEY = /sk-ant-[\w-]+/g;
const KEENABLE_KEY = /keen_[\w-]+/g;

export function redact(text: string): string {
  return text.replace(SECRET_PARAM, "$1[redacted]").replace(ANTHROPIC_KEY, "[redacted]").replace(KEENABLE_KEY, "[redacted]");
}

type Level = "debug" | "info" | "warn" | "error";
type Fields = Record<string, string | number | boolean | null | undefined>;

function write(level: Level, scope: string, msg: string, fields?: Fields): void {
  if (level === "debug" && process.env.LOG_LEVEL !== "debug") return;
  const extra = fields
    ? " " +
      Object.entries(fields)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(" ")
    : "";
  const line = redact(`[${scope}] ${msg}${extra}`);
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

export function logger(scope: string) {
  return {
    debug: (msg: string, fields?: Fields) => write("debug", scope, msg, fields),
    info: (msg: string, fields?: Fields) => write("info", scope, msg, fields),
    warn: (msg: string, fields?: Fields) => write("warn", scope, msg, fields),
    error: (msg: string, fields?: Fields) => write("error", scope, msg, fields),
  };
}
