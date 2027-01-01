export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = {
  reason?: string; attempt?: number; trigger?: string; status?: string;
  stored?: string; derived?: string; peer?: string; members?: string[]; canonical?: boolean;
};
export type LogSink = (level: LogLevel, line: string) => void;

const levels: Record<LogLevel | "silent", number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 50 };
const values = new Set([
  "failed", "unavailable", "not_found", "stale_thread", "not_a_friend", "blocked", "invalid_text", "invalid_reaction",
  "limit_reached", "invalid", "expired", "scheduled", "manual", "opportunistic", "retry", "accepted",
  "cancelled", "fail", "waiting", "delivered", "pending", "closed", "malformed", "unknown",
  "conflict", "claim_conflict", "claim_mismatch", "unsupported_version", "corrupt_record", "zod_error",
]);
let sink: LogSink | undefined;
let filters = readFilters();

function readFilters(): Map<string, number> {
  let value: string | null = null;
  if (typeof window !== "undefined") {
    try {
      value = new URLSearchParams(window.location.search).get("log")
        ?? window.localStorage.getItem("log") ?? window.localStorage.getItem("haruspex.log");
    } catch { /* storage may be unavailable */ }
  }
  const filters = new Map<string, number>();
  for (const entry of (value ?? "").split(",")) {
    const equals = entry.indexOf("=");
    const name = equals < 0 ? "*" : entry.slice(0, equals).trim();
    const level = (equals < 0 ? entry : entry.slice(equals + 1)).trim().toLowerCase();
    if ((name === "*" || /^[a-z][a-z0-9.-]*$/.test(name)) && Object.hasOwn(levels, level)) {
      filters.set(name, levels[level as keyof typeof levels]);
    }
  }
  return filters;
}

export function refreshLogFilters(): void { filters = readFilters(); }
export function setLogSink(next: LogSink | undefined): void { sink = next; }

/** log only the first four bytes of a hexadecimal diagnostic id. */
export function shortId(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  return /^(?:(?:chat-thread|ed25519-v1|p256-v1):)?([a-fA-F0-9]{8})[a-fA-F0-9]*$/.exec(value)?.[1]?.toLowerCase();
}

function levelFor(namespace: string): number {
  let level = filters.get("*") ?? levels.warn;
  let longest = 0;
  const segments = namespace.split(".");
  for (let index = 0; index < segments.length; index++) {
    const suffix = segments.slice(index).join(".");
    for (const [prefix, threshold] of filters) {
      if (prefix !== "*" && prefix.length > longest && (suffix === prefix || suffix.startsWith(`${prefix}.`))) {
        level = threshold;
        longest = prefix.length;
      }
    }
  }
  return level;
}

function safeFields(fields?: LogFields): LogFields {
  const safe: LogFields = {};
  if (!fields || typeof fields !== "object") return safe;
  for (const key of ["reason", "trigger", "status"] as const) {
    const value = fields[key];
    if (typeof value === "string" && values.has(value)) safe[key] = value;
  }
  if (Number.isSafeInteger(fields.attempt) && fields.attempt! >= 0 && fields.attempt! <= 10000) safe.attempt = fields.attempt;
  for (const key of ["stored", "derived", "peer"] as const) {
    const value = fields[key];
    if (typeof value === "string" && /^[a-f0-9]{8}$/.test(value)) safe[key] = value;
  }
  if (Array.isArray(fields.members) && fields.members.length === 2 &&
      fields.members.every(value => typeof value === "string" && /^[a-f0-9]{8}$/.test(value))) safe.members = fields.members;
  if (typeof fields.canonical === "boolean") safe.canonical = fields.canonical;
  return safe;
}

export function logger(namespace: string) {
  const safeNamespace = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/.test(namespace) ? namespace : "unknown";
  const write = (level: LogLevel, event: string, message: string, fields?: LogFields) => {
    if (levels[level] < levelFor(safeNamespace)) return;
    try {
      const safeEvent = /^[a-z][a-z0-9-]*$/.test(event) ? event : "unknown";
      const safeMessage = /^[a-z][a-z0-9 .,':-]{0,99}$/.test(message) ? message : "event";
      const safe = safeFields(fields);
      const line = `[hx ${safeNamespace}.${safeEvent}] ${safeMessage}${Object.keys(safe).length ? ` ${JSON.stringify(safe)}` : ""}`;
      if (sink) { sink(level, line); return; }
      const target = globalThis.console;
      if (!target) return;
      const method = level === "debug" || level === "info" ? "log" : level === "warn" ? "warn" : "error";
      target[method](line);
    } catch { /* logging must not change the operation */ }
  };
  return {
    debug: (event: string, message: string, fields?: LogFields) => write("debug", event, message, fields),
    info: (event: string, message: string, fields?: LogFields) => write("info", event, message, fields),
    warn: (event: string, message: string, fields?: LogFields) => write("warn", event, message, fields),
    error: (event: string, message: string, fields?: LogFields) => write("error", event, message, fields),
  };
}
