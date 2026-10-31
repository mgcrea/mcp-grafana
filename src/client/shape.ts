// The context-window layer, for everything that is not a data frame (those
// are in frames.ts). Measured on a Grafana 13 install with 35 dashboards:
//
//   /api/search                      ~300 B per hit, `uri`/`slug`/`sortMeta`/`isDeleted` noise
//   /api/dashboards/uid/<uid>        up to 28 KB: gridPos, fieldConfig, options per panel
//   /api/alertmanager/.../alerts     ~900 B per alert, generatorURL and fingerprint included
//
// So list tools return what identifies a thing and what a reader decides on,
// labels shared by every item are hoisted once, and lists say when they were
// cut (`total`, `truncated`), never silently.

import { isoTime } from "#/client/time";

type Rec = Record<string, unknown>;
export type Labels = Record<string, string>;

export const isRecord = (value: unknown): value is Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A sample value as a JSON number, except the three JSON cannot hold. */
export type Value = number | "NaN" | "+Inf" | "-Inf";

/**
 * Round to `digits` significant digits, but never into the integer part:
 * a byte count of 807227 stays 807227, 0.005732144858 becomes 0.005732.
 * `digits` of 0 means exact.
 */
export const round = (n: number, digits: number): number => {
  if (digits <= 0 || !Number.isFinite(n) || Number.isInteger(n) || n === 0) return n;
  const intDigits = Math.floor(Math.log10(Math.abs(n))) + 1;
  if (intDigits >= digits) return Math.round(n);
  return Number(n.toPrecision(digits));
};

/**
 * Split off the labels every item shares. With one item there is nothing to
 * compare against, so its labels stay where they are.
 */
export const splitCommonLabels = (metrics: Labels[]): { common: Labels; rest: Labels[] } => {
  const [first, ...others] = metrics;
  if (!first || others.length === 0) return { common: {}, rest: metrics };
  const common = Object.fromEntries(
    Object.entries(first).filter(([k, v]) => others.every((m) => m[k] === v)),
  );
  const rest = metrics.map((m) =>
    Object.fromEntries(Object.entries(m).filter(([k]) => !(k in common))),
  );
  return { common, rest };
};

export const withLabels = (labels: Labels | undefined): { labels?: Labels } =>
  labels && Object.keys(labels).length > 0 ? { labels } : {};

export const countBy = <T>(
  items: T[],
  key: (item: T) => string | undefined,
): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const item of items) {
    const k = key(item) ?? "none";
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
};

/** `2026-10-18T10:38:39.356Z` → `2026-10-18T10:38:39Z`: the milliseconds are never the point. */
export const trimTime = (value: string | undefined): string | undefined =>
  value?.replace(/\.\d+(Z|[+-]\d\d:\d\d)$/, "$1");

/** Grafana's zero time, which means "never" or "not set". */
const isZeroTime = (value: string | undefined): boolean => !value || value.startsWith("0001-01-01");

// ── Search ──────────────────────────────────────────────────────────────────

export type SearchHit = {
  uid: string;
  title: string;
  type: string;
  url: string;
  tags?: string[];
  folderUid?: string;
  folderTitle?: string;
  isStarred?: boolean;
};

export const shapeSearchHit = (h: SearchHit, base: string): Rec => ({
  uid: h.uid,
  title: h.title,
  type: h.type === "dash-folder" ? "folder" : h.type === "dash-db" ? "dashboard" : h.type,
  ...(h.folderTitle ? { folder: h.folderTitle } : {}),
  ...(h.folderUid ? { folderUid: h.folderUid } : {}),
  ...(h.tags?.length ? { tags: h.tags } : {}),
  ...(h.isStarred ? { starred: true } : {}),
  url: `${base}${h.url}`,
});

// ── Datasources ─────────────────────────────────────────────────────────────

export type Datasource = {
  uid: string;
  name: string;
  type: string;
  isDefault?: boolean;
  url?: string;
  readOnly?: boolean;
};

/** Credentials (`secureJsonFields`, `basicAuthUser`) and plugin settings are never returned. */
export const shapeDatasource = (d: Datasource): Rec => ({
  uid: d.uid,
  name: d.name,
  type: d.type,
  ...(d.isDefault ? { default: true } : {}),
  ...(d.url ? { url: d.url } : {}),
  ...(d.readOnly ? { provisioned: true } : {}),
});

// ── Alertmanager alerts ─────────────────────────────────────────────────────

export type AmAlert = {
  labels: Labels;
  annotations?: Labels;
  startsAt?: string;
  endsAt?: string;
  fingerprint?: string;
  status?: { state?: string; silencedBy?: string[]; inhibitedBy?: string[] };
};

const SEVERITY_RANK: Record<string, number> = {
  critical: 0,
  error: 1,
  high: 1,
  warning: 2,
  medium: 2,
  info: 3,
  low: 3,
  none: 4,
};

const severityRank = (s: string | undefined): number => SEVERITY_RANK[s ?? ""] ?? 3.5;

export const sortAlerts = <T extends { labels: Labels; startsAt?: string }>(alerts: T[]): T[] =>
  alerts.toSorted(
    (a, b) =>
      severityRank(a.labels.severity) - severityRank(b.labels.severity) ||
      (a.labels.alertname ?? "").localeCompare(b.labels.alertname ?? "") ||
      (b.startsAt ?? "").localeCompare(a.startsAt ?? ""),
  );

/**
 * `generatorURL` (a link into the Prometheus UI) and `receivers` are dropped;
 * `labels` is what is left after `alertname`/`severity` and the caller's
 * common labels are taken out.
 */
export const shapeAmAlert = (a: AmAlert, labels: Labels, source: string): Rec => {
  const { summary, description, ...annotations } = a.annotations ?? {};
  const silenced = a.status?.silencedBy?.length ?? 0;
  const inhibited = a.status?.inhibitedBy?.length ?? 0;
  return {
    alertname: a.labels.alertname,
    ...(a.labels.severity ? { severity: a.labels.severity } : {}),
    state: a.status?.state ?? "active",
    ...(silenced ? { silencedBy: a.status?.silencedBy } : {}),
    ...(inhibited ? { inhibited: true } : {}),
    ...(a.startsAt ? { since: trimTime(a.startsAt) } : {}),
    source,
    ...withLabels(labels),
    ...(summary ? { summary } : {}),
    ...(description ? { description } : {}),
    ...(Object.keys(annotations).length ? { annotations } : {}),
  };
};

// ── Rules (the Prometheus-compatible rules API, for Grafana and datasources) ─

export type RawRule = {
  name: string;
  query: string;
  type: "alerting" | "recording";
  state?: string;
  health: string;
  lastError?: string;
  duration?: number;
  labels?: Labels;
  annotations?: Labels;
  alerts?: unknown[];
  uid?: string;
  isPaused?: boolean;
};

export type RawGroup = { name: string; file: string; folderUid?: string; rules: RawRule[] };

const formatSeconds = (s: number): string =>
  s % 3600 === 0 ? `${s / 3600}h` : s % 60 === 0 ? `${s / 60}m` : `${s}s`;

export const shapeRule = (
  source: string,
  group: RawGroup,
  r: RawRule,
  includeQuery: boolean,
): Rec => ({
  name: r.name,
  ...(r.uid ? { uid: r.uid } : {}),
  source,
  group: group.name,
  // A Grafana-managed rule's `file` is its folder title; a Prometheus rule's is
  // a path on the server, which says nothing a reader needs.
  ...(source === "grafana" ? { folder: group.file } : {}),
  type: r.type === "alerting" ? "alert" : "record",
  ...(r.state ? { state: r.state } : {}),
  ...(r.isPaused ? { paused: true } : {}),
  health: r.health,
  ...(r.lastError ? { lastError: r.lastError } : {}),
  ...(r.alerts?.length ? { activeAlerts: r.alerts.length } : {}),
  ...(r.duration ? { for: formatSeconds(r.duration) } : {}),
  ...(includeQuery ? { query: r.query } : {}),
  ...withLabels(r.labels),
  ...(r.annotations?.summary ? { summary: r.annotations.summary } : {}),
});

// ── Silences ────────────────────────────────────────────────────────────────

export type Matcher = { name: string; value: string; isRegex: boolean; isEqual?: boolean };

export type RawSilence = {
  id: string;
  status: { state: string };
  matchers: Matcher[];
  startsAt: string;
  endsAt: string;
  createdBy: string;
  comment: string;
};

export const formatMatcher = (m: Matcher): string =>
  `${m.name}${m.isEqual === false ? "!" : "="}${m.isRegex ? "~" : ""}"${m.value}"`;

export const shapeSilence = (s: RawSilence, source: string): Rec => ({
  id: s.id,
  state: s.status.state,
  source,
  matchers: s.matchers.map(formatMatcher),
  startsAt: trimTime(s.startsAt),
  endsAt: trimTime(s.endsAt),
  createdBy: s.createdBy,
  ...(s.comment ? { comment: s.comment } : {}),
});

/**
 * `alertname="X"`, `namespace=~"team-.*"`, `severity!="info"` → an Alertmanager
 * matcher. Quotes are optional.
 */
export const parseMatcher = (text: string): Matcher | undefined => {
  const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(=~|!~|!=|=)\s*"?(.*?)"?\s*$/.exec(text);
  if (!m) return undefined;
  const op = m[2] as string;
  return {
    name: m[1] as string,
    value: m[3] as string,
    isRegex: op.endsWith("~"),
    isEqual: !op.startsWith("!"),
  };
};

// ── Annotations ─────────────────────────────────────────────────────────────

export type RawAnnotation = {
  id: number;
  time: number;
  timeEnd?: number;
  text?: string;
  tags?: string[];
  dashboardUID?: string;
  panelId?: number;
  login?: string;
  alertId?: number;
  newState?: string;
};

export const shapeAnnotation = (a: RawAnnotation): Rec => ({
  id: a.id,
  time: isoTime(a.time / 1000),
  ...(a.timeEnd && a.timeEnd !== a.time ? { timeEnd: isoTime(a.timeEnd / 1000) } : {}),
  ...(a.text ? { text: a.text } : {}),
  ...(a.tags?.length ? { tags: a.tags } : {}),
  ...(a.dashboardUID ? { dashboardUid: a.dashboardUID } : {}),
  ...(a.panelId ? { panelId: a.panelId } : {}),
  ...(a.alertId ? { alertId: a.alertId, ...(a.newState ? { state: a.newState } : {}) } : {}),
  ...(a.login ? { by: a.login } : {}),
});

// ── Dashboard meta ──────────────────────────────────────────────────────────

export type DashboardMeta = {
  folderUid?: string;
  folderTitle?: string;
  url?: string;
  provisioned?: boolean;
  provisionedExternalId?: string;
  updated?: string;
  updatedBy?: string;
  version?: number;
  canSave?: boolean;
};

export const shapeMeta = (meta: DashboardMeta, base: string): Rec => ({
  ...(meta.url ? { url: `${base}${meta.url}` } : {}),
  ...(meta.folderTitle && meta.folderUid ? { folder: meta.folderTitle } : {}),
  ...(meta.folderUid ? { folderUid: meta.folderUid } : {}),
  // A provisioned dashboard is overwritten from its file on the next sync,
  // so an edit saved through the API is lost: worth knowing before editing.
  ...(meta.provisioned ? { provisioned: true } : {}),
  ...(meta.provisionedExternalId ? { provisionedFrom: meta.provisionedExternalId } : {}),
  ...(!isZeroTime(meta.updated) ? { updated: trimTime(meta.updated) } : {}),
  ...(meta.updatedBy && meta.updatedBy !== "Anonymous" ? { updatedBy: meta.updatedBy } : {}),
});
