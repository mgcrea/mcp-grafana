// Grafana data frames → something a model can read.
//
// `/api/ds/query` answers every datasource in one format: per refId, a list of
// columnar frames, each a schema (fields with name, type, labels, config) and
// `data.values`, one array per field. Measured on Grafana 13:
//
// - A Prometheus range query is one frame PER SERIES ("timeseries-multi"),
//   each repeating its time column and a field schema with `typeInfo`,
//   `config.interval` and a `displayNameFromDS` that restates the labels.
// - An instant query is the same with one row ("numeric-multi").
// - A Loki log query is ONE frame ("LabeledTimeValues") whose rows each carry
//   the full label set of their stream as JSON, plus `tsNs`, `labelTypes` and
//   an `id` column that only the UI uses.
// - NaN and ±Inf cannot be JSON, so they arrive as null in `values`, with
//   their positions listed in `data.entities[field].{NaN,Inf,NegInf}`.
//
// So: series are laid on one step grid with stats (as in mcp-prometheus),
// labels every series or line shares are hoisted to `common_labels`, the UI
// columns are dropped, log lines are cut at `max_line_chars`, and anything
// that is neither series nor logs is returned as `columns` + `rows`.

import {
  isRecord,
  round,
  splitCommonLabels,
  withLabels,
  type Labels,
  type Value,
} from "#/client/shape";
import { formatDuration, isoTime } from "#/client/time";

type Rec = Record<string, unknown>;

export type Field = {
  name: string;
  type: string;
  labels?: Labels | null;
  config?: { displayNameFromDS?: string; interval?: number; unit?: string };
};

export type Frame = {
  schema?: {
    name?: string;
    meta?: {
      type?: string;
      custom?: { frameType?: string; resultType?: string };
      notices?: { severity?: string; text: string }[];
      executedQueryString?: string;
    };
    fields: Field[];
  };
  data?: {
    values: unknown[][];
    entities?: ({ NaN?: number[]; Inf?: number[]; NegInf?: number[] } | null)[];
  };
};

export type QueryResult = {
  status?: number;
  error?: string;
  errorSource?: string;
  frames?: Frame[];
};

export type QueryResponse = { results: Record<string, QueryResult> };

export type FrameOptions = {
  /** Max series, log lines or table rows. */
  limit: number;
  precision: number;
  view: "values" | "stats";
  sort: "labels" | "max" | "avg" | "last";
  maxLineChars: number;
};

/** A column's values, with NaN/±Inf put back where the encoding nulled them out. */
const columnValues = (frame: Frame, index: number): unknown[] => {
  const raw = frame.data?.values[index] ?? [];
  const entities = frame.data?.entities?.[index];
  if (!entities) return raw;
  const out = [...raw];
  for (const i of entities.NaN ?? []) out[i] = "NaN";
  for (const i of entities.Inf ?? []) out[i] = "+Inf";
  for (const i of entities.NegInf ?? []) out[i] = "-Inf";
  return out;
};

const toValue = (v: unknown, digits: number): Value | null => {
  if (v === "NaN" || v === "+Inf" || v === "-Inf") return v;
  if (typeof v === "number") return round(v, digits);
  if (typeof v === "string" && v !== "" && Number.isFinite(Number(v))) {
    return round(Number(v), digits);
  }
  return null;
};

const isTimeField = (f: Field): boolean => f.type === "time";
const isNumberField = (f: Field): boolean => f.type === "number";

const isLogFrame = (frame: Frame): boolean => {
  const meta = frame.schema?.meta;
  if (meta?.type === "log-lines" || meta?.custom?.frameType === "LabeledTimeValues") return true;
  const names = new Set(frame.schema?.fields.map((f) => f.name));
  return names.has("Line") || (names.has("body") && names.has("timestamp"));
};

const isSeriesFrame = (frame: Frame): boolean => {
  const fields = frame.schema?.fields ?? [];
  return fields.some(isTimeField) && fields.some(isNumberField) && !isLogFrame(frame);
};

// ── Series ──────────────────────────────────────────────────────────────────

type Series = { name?: string; labels: Labels; times: number[]; values: (Value | null)[] };

export type SeriesStats = { min: number; max: number; avg: number; last: Value | null };

export const stats = (values: (Value | null)[], digits: number): SeriesStats | undefined => {
  const nums = values.filter((v): v is number => typeof v === "number");
  if (nums.length === 0) return undefined;
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (const n of nums) {
    if (n < min) min = n;
    if (n > max) max = n;
    sum += n;
  }
  let last: Value | null = null;
  for (let i = values.length - 1; i >= 0; i--) {
    if (values[i] !== null && values[i] !== undefined) {
      last = values[i] as Value;
      break;
    }
  }
  return {
    min: round(min, digits),
    max: round(max, digits),
    avg: round(sum / nums.length, digits),
    last,
  };
};

/** Every number field of every frame becomes one series against its frame's time column. */
const collectSeries = (frames: Frame[], precision: number): Series[] => {
  const out: Series[] = [];
  for (const frame of frames) {
    const fields = frame.schema?.fields ?? [];
    const timeIndex = fields.findIndex(isTimeField);
    if (timeIndex === -1) continue;
    const times = columnValues(frame, timeIndex) as number[];
    fields.forEach((f, i) => {
      if (!isNumberField(f)) return;
      // Prometheus and Loki name every value field "Value" and identify the
      // series by its labels; a wide SQL frame names it after the column.
      out.push({
        ...(f.name !== "Value" ? { name: f.name } : {}),
        labels: f.labels ?? {},
        times,
        values: columnValues(frame, i).map((v) => toValue(v, precision)),
      });
    });
  }
  return out;
};

const sortKey = (s: SeriesStats | undefined, by: FrameOptions["sort"]): number => {
  if (!s) return -Infinity;
  if (by === "last") return typeof s.last === "number" ? s.last : -Infinity;
  return by === "max" ? s.max : s.avg;
};

/** The step: the smallest gap between consecutive samples of any series. */
const inferStep = (series: Series[]): number | undefined => {
  let step: number | undefined;
  for (const s of series) {
    for (let i = 1; i < s.times.length; i++) {
      const gap = (s.times[i] as number) - (s.times[i - 1] as number);
      if (gap > 0 && (step === undefined || gap < step)) step = gap;
    }
  }
  return step;
};

const MAX_GRID = 2000;

const shapeSeries = (series: Series[], instant: boolean, opts: FrameOptions): Rec => {
  const { limit, precision, view, sort } = opts;
  const total = series.length;

  // One sample per series: an instant query (or a range of one step).
  if (instant || series.every((s) => s.times.length <= 1)) {
    // Ranked like a range, on the one value each series has, so that a cut
    // keeps the biggest here too.
    const ranked =
      sort === "labels"
        ? series
        : series
            .map((s) => ({ s, key: sortKey(stats(s.values.slice(-1), precision), sort) }))
            .toSorted((a, b) => b.key - a.key)
            .map(({ s }) => s);
    const kept = ranked.slice(0, limit);
    const { common, rest } = splitCommonLabels(kept.map((s) => s.labels));
    const time = kept.find((s) => s.times.length)?.times.at(-1);
    return {
      kind: "instant",
      ...(time !== undefined ? { time: isoTime(time / 1000) } : {}),
      total,
      ...(total > kept.length ? { truncated: true } : {}),
      ...(Object.keys(common).length ? { common_labels: common } : {}),
      series: kept.map((s, i) => ({
        ...(s.name ? { name: s.name } : {}),
        ...withLabels(rest[i]),
        value: s.values.at(-1) ?? null,
      })),
    };
  }

  const start = Math.min(...series.map((s) => s.times[0] ?? Infinity));
  const end = Math.max(...series.map((s) => s.times.at(-1) ?? -Infinity));
  const step = inferStep(series) ?? 1000;
  const points = Math.floor((end - start) / step) + 1;
  // A frame not on a regular grid (raw SQL rows): keep each series' own times.
  const gridded = points <= MAX_GRID;

  const all = series.map((s) => {
    let values = s.values;
    if (gridded) {
      values = Array.from({ length: points }, () => null);
      s.times.forEach((t, i) => {
        const at = Math.round((t - start) / step);
        if (at >= 0 && at < points) values[at] = s.values[i] ?? null;
      });
    }
    return { ...s, values, stats: stats(values, precision) };
  });
  if (sort !== "labels") all.sort((a, b) => sortKey(b.stats, sort) - sortKey(a.stats, sort));

  const kept = all.slice(0, limit);
  const { common, rest } = splitCommonLabels(kept.map((s) => s.labels));
  return {
    kind: "timeseries",
    ...(gridded
      ? {
          start: isoTime(start / 1000),
          end: isoTime((start + (points - 1) * step) / 1000),
          step: formatDuration(step / 1000),
          points,
        }
      : {}),
    total,
    ...(total > kept.length ? { truncated: true } : {}),
    ...(Object.keys(common).length ? { common_labels: common } : {}),
    series: kept.map((s, i) => {
      const gaps = s.values.filter((v) => v === null).length;
      return {
        ...(s.name ? { name: s.name } : {}),
        ...withLabels(rest[i]),
        // No number at all (NaN throughout, as scalar() of nothing gives):
        // say what it was, rather than an empty object.
        ...(s.stats ? { stats: s.stats } : { last: s.values.findLast((v) => v !== null) ?? null }),
        ...(gaps > 0 && view === "stats" ? { missing_points: gaps } : {}),
        ...(view === "values" ? { values: s.values } : {}),
        ...(view === "values" && !gridded ? { times: s.times.map((t) => isoTime(t / 1000)) } : {}),
      };
    }),
  };
};

// ── Logs ────────────────────────────────────────────────────────────────────

const parseLabels = (value: unknown): Labels => {
  if (isRecord(value)) return value as Labels;
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (isRecord(parsed)) return parsed as Labels;
    } catch {
      // Not JSON: no labels.
    }
  }
  return {};
};

/** Loki's own level label first, then the one Loki derives when the stream has none. */
const LEVEL_LABELS = ["level", "detected_level"];

const shapeLogs = (frames: Frame[], opts: FrameOptions): Rec => {
  const rows: { time: number; line: string; labels: Labels }[] = [];
  for (const frame of frames) {
    const fields = frame.schema?.fields ?? [];
    const index = (...names: string[]) => fields.findIndex((f) => names.includes(f.name));
    const timeAt = index("Time", "timestamp");
    const lineAt = index("Line", "body");
    const labelsAt = index("labels");
    if (lineAt === -1) continue;
    const times = timeAt === -1 ? [] : columnValues(frame, timeAt);
    const lines = columnValues(frame, lineAt);
    const labels = labelsAt === -1 ? [] : columnValues(frame, labelsAt);
    // A frame per stream (older Loki plugins) carries its labels on the field.
    const fieldLabels = fields[lineAt]?.labels ?? {};
    lines.forEach((line, i) => {
      rows.push({
        time: Number(times[i] ?? 0),
        line: String(line ?? ""),
        labels: { ...fieldLabels, ...parseLabels(labels[i]) },
      });
    });
  }

  const total = rows.length;
  // The level comes off before the shared labels are hoisted: it is what a
  // reader scans each line for, so it stays on the line even when all agree.
  const kept = rows.slice(0, opts.limit).map((r) => {
    const labels = { ...r.labels };
    const levelKey = LEVEL_LABELS.find((k) => k in labels);
    const level = levelKey ? labels[levelKey] : undefined;
    if (levelKey) delete labels[levelKey];
    return { ...r, labels, level };
  });
  const { common, rest } = splitCommonLabels(kept.map((r) => r.labels));
  let cut = 0;
  return {
    kind: "logs",
    total,
    ...(total > kept.length ? { truncated: true } : {}),
    ...(Object.keys(common).length ? { common_labels: common } : {}),
    lines: kept.map((r, i) => {
      const long = r.line.length > opts.maxLineChars;
      if (long) cut += 1;
      return {
        time: isoTime(r.time / 1000),
        // Loki's detected_level is "unknown" when it found none: no level at all.
        ...(r.level && r.level !== "unknown" ? { level: r.level } : {}),
        ...withLabels(rest[i]),
        line: long ? `${r.line.slice(0, opts.maxLineChars)}…` : r.line,
      };
    }),
    ...(cut ? { lines_cut: cut } : {}),
  };
};

// ── Tables ──────────────────────────────────────────────────────────────────

const shapeTable = (frames: Frame[], opts: FrameOptions): Rec => {
  const tables = frames.map((frame) => {
    const fields = frame.schema?.fields ?? [];
    const columns = fields.map((f) => columnValues(frame, fields.indexOf(f)));
    const length = Math.max(0, ...columns.map((c) => c.length));
    const rows = Array.from({ length: Math.min(length, opts.limit) }, (_, r) =>
      fields.map((f, c) => {
        const v = columns[c]?.[r];
        if (isTimeField(f) && typeof v === "number") return isoTime(v / 1000);
        if (isNumberField(f)) return toValue(v, opts.precision);
        return v ?? null;
      }),
    );
    return {
      ...(frame.schema?.name ? { name: frame.schema.name } : {}),
      columns: fields.map((f) => f.name),
      total: length,
      ...(length > rows.length ? { truncated: true } : {}),
      rows,
    };
  });
  return tables.length === 1 ? { kind: "table", ...tables[0] } : { kind: "tables", tables };
};

// ── Entry point ─────────────────────────────────────────────────────────────

/** The notices a datasource attaches to a successful answer: "results truncated", hints. */
const notices = (frames: Frame[]): string[] => {
  const out = new Set<string>();
  for (const f of frames) for (const n of f.schema?.meta?.notices ?? []) out.add(n.text);
  return [...out];
};

/** Shape one refId's result. */
export const shapeResult = (
  refId: string,
  result: QueryResult | undefined,
  opts: FrameOptions & { instant?: boolean },
): Rec => {
  if (!result) return { refId, error: "No result for this query." };
  const frames = (result.frames ?? []).filter((f) => (f.schema?.fields.length ?? 0) > 0);
  const notes = notices(result.frames ?? []);
  const base = {
    refId,
    ...(notes.length ? { notices: notes } : {}),
  };
  if (result.error) {
    return {
      ...base,
      error: result.error,
      ...(result.errorSource ? { errorSource: result.errorSource } : {}),
    };
  }
  if (frames.length === 0) return { ...base, kind: "empty" };
  if (frames.some(isLogFrame)) return { ...base, ...shapeLogs(frames.filter(isLogFrame), opts) };
  if (frames.every(isSeriesFrame)) {
    const instant =
      opts.instant ??
      frames.every(
        (f) =>
          f.schema?.meta?.type === "numeric-multi" ||
          f.schema?.meta?.custom?.resultType === "vector",
      );
    return { ...base, ...shapeSeries(collectSeries(frames, opts.precision), instant, opts) };
  }
  return { ...base, ...shapeTable(frames, opts) };
};
