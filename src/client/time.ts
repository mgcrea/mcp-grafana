// Times and durations, in the forms a model actually writes.
//
// Resolved here rather than passed through as `now-1h`, because the frame
// shaping needs the same instants Grafana used: one `now` per call, so that
// `from` and `to` never straddle a clock tick and the step grid lines up.

const UNITS: Record<string, number> = {
  ms: 0.001,
  s: 1,
  m: 60,
  h: 3600,
  d: 86_400,
  w: 604_800,
  y: 31_536_000,
};

const DURATION_RE = /^(?:\d+(?:ms|[smhdwy]))+$/;

/** `1h30m` → 5400. Undefined when the string is not a Prometheus duration. */
export const parseDuration = (value: string): number | undefined => {
  const t = value.trim();
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t);
  if (!DURATION_RE.test(t)) return undefined;
  let total = 0;
  for (const [, n, unit] of t.matchAll(/(\d+)(ms|[smhdwy])/g)) {
    total += Number(n) * (UNITS[unit as string] as number);
  }
  return total;
};

/** 5400 → `1h30m`; the inverse of parseDuration for whole seconds. */
export const formatDuration = (seconds: number): string => {
  if (seconds <= 0) return "0s";
  if (!Number.isInteger(seconds)) return `${Math.round(seconds * 1000)}ms`;
  let rest = seconds;
  let out = "";
  for (const [unit, size] of [
    ["d", 86_400],
    ["h", 3600],
    ["m", 60],
    ["s", 1],
  ] as const) {
    if (rest >= size) {
      out += `${Math.floor(rest / size)}${unit}`;
      rest %= size;
    }
  }
  return out;
};

export class TimeArgError extends Error {
  override readonly name = "TimeArgError";
}

/** How many leading UTC date parts a rounding unit keeps: y keeps the year, M the month… */
const ROUND_DEPTH: Record<string, number> = { y: 1, M: 2, w: 3, d: 3, h: 4, m: 5, s: 6 };

/**
 * Grafana's `/d`, `/w`, `/M`…: the start of the unit holding `seconds`, or
 * with `up` its last millisecond (what Grafana does for the end of a range).
 * In UTC: a server has no browser timezone, and the answer's ISO times show
 * what was used. Weeks start on Monday, as ISO 8601 has them.
 */
const roundTime = (seconds: number, unit: string, up: boolean): number => {
  const d = new Date(seconds * 1000);
  const depth = ROUND_DEPTH[unit] as number;
  const parts = [
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate(),
    d.getUTCHours(),
    d.getUTCMinutes(),
    d.getUTCSeconds(),
  ];
  // Kept parts as they are, the rest at their first value (month 0, day 1, 0).
  const [y = 1970, mo = 0, day = 1, h = 0, mi = 0, s = 0] = parts.slice(0, depth);
  const weekday = unit === "w" ? (d.getUTCDay() + 6) % 7 : 0;
  const start = Date.UTC(y, mo, day - weekday, h, mi, s);
  if (!up) return start / 1000;
  const step = (u: string, n = 1) => (unit === u ? n : 0);
  const next = Date.UTC(
    y + step("y"),
    mo + step("M"),
    day - weekday + step("d") + step("w", 7),
    h + step("h"),
    mi + step("m"),
    s + step("s"),
  );
  return (next - 1) / 1000;
};

/**
 * Resolve a time argument to unix seconds. Accepts `now`, `now-1h`, `now+5m`,
 * a bare `-1h` (read as now-1h), RFC3339 / ISO 8601, and unix seconds. Any
 * relative time can end in Grafana's rounding (`now/d`, `now-1d/d`): to the
 * unit's start, or with `roundUp` (the end of a range) to its last millisecond.
 */
export const parseTime = (value: string, nowSeconds: number, roundUp = false): number => {
  const t = value.trim();
  const rounded = /^((?:now|[+-]).*)\/([smhdwMy])$/.exec(t);
  if (rounded) {
    return roundTime(parseTime(rounded[1] as string, nowSeconds), rounded[2] as string, roundUp);
  }
  if (t === "now") return nowSeconds;
  const relative = /^(?:now)?\s*([+-])\s*(.+)$/.exec(t);
  if (relative) {
    const seconds = parseDuration(relative[2] as string);
    if (seconds !== undefined)
      return relative[1] === "-" ? nowSeconds - seconds : nowSeconds + seconds;
  }
  if (/^\d+(\.\d+)?$/.test(t)) {
    const n = Number(t);
    // Milliseconds are what Grafana itself uses everywhere, so a model copying a
    // timestamp out of a URL or an annotation passes them often.
    return n > 1e11 ? n / 1000 : n;
  }
  const ms = Date.parse(t);
  if (Number.isFinite(ms)) return ms / 1000;
  throw new TimeArgError(
    `Cannot read "${value}" as a time. Use now, now-1h, now/d, an RFC3339 timestamp ` +
      `(2026-01-31T12:00:00Z) or unix seconds.`,
  );
};

/** Unix seconds → RFC3339 in UTC, without the milliseconds when there are none. */
export const isoTime = (seconds: number): string =>
  new Date(seconds * 1000).toISOString().replace(".000Z", "Z");

const NICE_STEPS = [
  1, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10_800, 21_600, 43_200, 86_400,
  172_800, 604_800,
];

/**
 * The smallest round step that keeps a range at or under `targetPoints`.
 * Round steps matter beyond looks: they line up with how people read time, and
 * with the evaluation grid recording rules already use.
 */
export const autoStep = (rangeSeconds: number, targetPoints: number): number => {
  const raw = rangeSeconds / targetPoints;
  return NICE_STEPS.find((s) => s >= raw) ?? Math.ceil(raw / 86_400) * 86_400;
};
