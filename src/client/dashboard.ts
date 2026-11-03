// The dashboard JSON model (schema v1, `/api/dashboards/uid/<uid>`).
//
// Panels are not a flat list. A collapsed row holds its panels in its own
// `panels`; an expanded row is a `type: "row"` panel followed by its panels at
// the top level, up to the next row; dashboards from before schema 16 keep
// them in `rows[].panels`. flattenPanels() reads all three into one list that
// remembers each panel's row.
//
// Datasource references come in every historical form: `{uid, type}`, a bare
// name string (`"Loki"`), a variable (`"$datasource"`, `{uid: "${ds}"}`),
// `-- Mixed --` (each target names its own), or null (the default).

import { isRecord } from "#/client/shape";

type Rec = Record<string, unknown>;

export type DsRef = { uid?: string | null; type?: string } | string | null | undefined;

export type Target = Rec & { refId?: string; datasource?: DsRef; hide?: boolean };

export type Panel = {
  id?: number;
  title?: string;
  type?: string;
  description?: string;
  datasource?: DsRef;
  targets?: Target[];
  panels?: Panel[];
  collapsed?: boolean;
  libraryPanel?: { uid: string; name?: string };
  fieldConfig?: { defaults?: { unit?: string } };
  maxDataPoints?: number;
  interval?: string;
};

export type Variable = {
  name: string;
  type: string;
  label?: string;
  query?: unknown;
  datasource?: DsRef;
  current?: { text?: unknown; value?: unknown } | null;
  options?: { text?: string; value?: string; selected?: boolean }[];
  multi?: boolean | null;
  includeAll?: boolean | null;
  allValue?: string | null;
  regex?: string;
  sort?: number;
  hide?: number;
};

export type Dashboard = {
  uid: string;
  title: string;
  description?: string;
  tags?: string[];
  version?: number;
  schemaVersion?: number;
  panels?: Panel[];
  rows?: { title?: string; panels?: Panel[] }[];
  templating?: { list?: Variable[] };
  time?: { from?: string; to?: string };
  refresh?: string | false;
};

export type FlatPanel = Panel & { row?: string };

export const flattenPanels = (d: Dashboard): FlatPanel[] => {
  const out: FlatPanel[] = [];
  let row: string | undefined;
  for (const p of d.panels ?? []) {
    if (p.type === "row") {
      row = p.title || undefined;
      for (const child of p.panels ?? []) out.push({ ...child, ...(row ? { row } : {}) });
      continue;
    }
    out.push({ ...p, ...(row ? { row } : {}) });
  }
  for (const r of d.rows ?? []) {
    for (const p of r.panels ?? []) out.push({ ...p, ...(r.title ? { row: r.title } : {}) });
  }
  return out;
};

export const findPanel = (d: Dashboard, id: number): FlatPanel | undefined =>
  flattenPanels(d).find((p) => p.id === id);

/** The query text of a target, whatever the datasource calls it. */
const QUERY_KEYS = ["expr", "query", "rawSql", "rawQuery", "expression", "target", "queryText"];

export const queryText = (t: Target): string | undefined => {
  for (const key of QUERY_KEYS) {
    const v = t[key];
    if (typeof v === "string" && v.trim()) return v;
  }
  return undefined;
};

/** A datasource reference as one short string: its uid, a variable, or "default". */
export const formatDsRef = (ref: DsRef): string | undefined => {
  if (ref === undefined) return undefined;
  if (ref === null) return "default";
  if (typeof ref === "string") return ref;
  return ref.uid ?? ref.type ?? "default";
};

/** What a target sends besides its query, for the panel summary: legend, instant, format. */
const targetExtras = (t: Target): Rec => ({
  ...(typeof t.legendFormat === "string" && t.legendFormat ? { legend: t.legendFormat } : {}),
  ...(t.instant === true && t.range !== true ? { instant: true } : {}),
  ...(typeof t.format === "string" && t.format !== "time_series" ? { format: t.format } : {}),
  ...(t.hide ? { hidden: true } : {}),
});

export const summarizePanel = (p: FlatPanel, dashboardDs?: string): Rec => {
  const panelDs = formatDsRef(p.datasource);
  return {
    id: p.id,
    title: p.title || "(untitled)",
    type: p.type,
    ...(p.row ? { row: p.row } : {}),
    ...(panelDs && panelDs !== dashboardDs ? { datasource: panelDs } : {}),
    ...(p.fieldConfig?.defaults?.unit ? { unit: p.fieldConfig.defaults.unit } : {}),
    ...(p.description ? { description: p.description } : {}),
    ...(p.libraryPanel ? { libraryPanel: p.libraryPanel.uid } : {}),
    ...(p.targets?.length
      ? {
          queries: p.targets.map((t) => {
            const ds = formatDsRef(t.datasource);
            const text = queryText(t);
            return {
              refId: t.refId,
              ...(ds && ds !== panelDs ? { datasource: ds } : {}),
              ...(text ? { query: text } : {}),
              ...targetExtras(t),
            };
          }),
        }
      : {}),
  };
};

/** A variable's query text: a plain string, or the `query` of an editor object. */
export const variableQuery = (v: Variable): string | undefined => {
  if (typeof v.query === "string") return v.query;
  if (isRecord(v.query) && typeof v.query.query === "string") return v.query.query;
  return undefined;
};

export const summarizeVariable = (v: Variable): Rec => {
  const query = variableQuery(v);
  const current = v.current?.value;
  return {
    name: v.name,
    type: v.type,
    ...(v.label && v.label !== v.name ? { label: v.label } : {}),
    ...(query ? { query } : {}),
    ...(formatDsRef(v.datasource) ? { datasource: formatDsRef(v.datasource) } : {}),
    ...(current !== undefined && current !== null && current !== "" ? { current } : {}),
    ...(v.multi ? { multi: true } : {}),
    ...(v.includeAll ? { includeAll: true } : {}),
    ...(v.allValue ? { allValue: v.allValue } : {}),
    ...(v.hide === 2 ? { hidden: true } : {}),
  };
};

/**
 * The dashboard without the layout: what is on it and what each panel asks.
 * gridPos, fieldConfig overrides, options and links are left out — about 80%
 * of the JSON, and none of it says what the panel measures.
 */
export const summarizeDashboard = (d: Dashboard): Rec => {
  const panels = flattenPanels(d).filter((p) => p.type !== "row");
  const vars = d.templating?.list ?? [];
  return {
    uid: d.uid,
    title: d.title,
    ...(d.description ? { description: d.description } : {}),
    ...(d.tags?.length ? { tags: d.tags } : {}),
    version: d.version,
    ...(d.time ? { time: d.time } : {}),
    ...(d.refresh ? { refresh: d.refresh } : {}),
    ...(vars.length ? { variables: vars.map(summarizeVariable) } : {}),
    panelCount: panels.length,
    panels: panels.map((p) => summarizePanel(p)),
  };
};
