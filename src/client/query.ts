// Running queries through Grafana: `/api/ds/query` for data, and the
// datasource resource proxy for label discovery.

import { ArgError } from "#/client/errors";
import type { QueryResponse } from "#/client/frames";
import { unwrapProm, type GrafanaClient } from "#/client/grafana";
import type { Datasource } from "#/client/shape";
import { autoStep } from "#/client/time";

type Rec = Record<string, unknown>;

export type DsQuery = Rec & { refId: string; datasource: { uid: string; type?: string } };

/** `from`/`to` in unix seconds; Grafana takes epoch milliseconds as strings. */
export const runQueries = (
  client: GrafanaClient,
  queries: DsQuery[],
  range: { from: number; to: number },
): Promise<QueryResponse> =>
  client.request<QueryResponse>("POST", "/api/ds/query", {
    body: {
      from: String(Math.round(range.from * 1000)),
      to: String(Math.round(range.to * 1000)),
      queries,
    },
    partial: true,
    idempotent: true,
  });

/**
 * The interval Grafana would hand the datasource for `points` points over the
 * range: a round step (it is also what `$__interval` and `$__rate_interval`
 * are computed from), never under the panel's own minimum.
 */
export const intervalFor = (
  range: { from: number; to: number },
  points: number,
  minSeconds?: number,
): { intervalMs: number; maxDataPoints: number } => {
  const step = Math.max(autoStep(range.to - range.from, points), minSeconds ?? 0);
  return { intervalMs: step * 1000, maxDataPoints: points };
};

/** Pick a datasource by uid or name, or the default of a type when none is given. */
export const pickDatasource = (
  list: Datasource[],
  key: string | undefined,
  type?: string,
): Datasource => {
  if (key) {
    const ds = list.find((d) => d.uid === key) ?? list.find((d) => d.name === key);
    if (!ds) {
      throw new ArgError(
        `No datasource "${key}". Known: ${list.map((d) => `${d.name} (${d.uid}, ${d.type})`).join(", ")}.`,
      );
    }
    if (type && ds.type !== type) {
      throw new ArgError(`Datasource "${key}" is ${ds.type}, not ${type}.`);
    }
    return ds;
  }
  const pool = type ? list.filter((d) => d.type === type) : list;
  const ds = pool.find((d) => d.isDefault) ?? (type ? pool[0] : undefined);
  if (!ds) {
    throw new ArgError(
      type
        ? `This Grafana has no ${type} datasource.`
        : "This Grafana has no default datasource; pass one.",
    );
  }
  return ds;
};

/** Loki takes nanoseconds since the epoch. */
const nanoseconds = (s: number): string => `${Math.round(s)}000000000`;

export const LABEL_DATASOURCES = new Set(["prometheus", "loki"]);

/**
 * Label names (no `label`) or one label's values, through the datasource's
 * resource proxy. Prometheus takes seconds and `match[]`; Loki takes
 * nanoseconds and `query`.
 */
export const labelValues = async (
  client: GrafanaClient,
  ds: Datasource,
  opts: { label?: string; selector?: string; from: number; to: number },
): Promise<string[]> => {
  const base = `/api/datasources/uid/${encodeURIComponent(ds.uid)}/resources`;
  const name = opts.label ? encodeURIComponent(opts.label) : undefined;
  if (ds.type === "prometheus") {
    const path = name ? `${base}/api/v1/label/${name}/values` : `${base}/api/v1/labels`;
    return (
      unwrapProm<string[]>(
        await client.get(path, {
          start: Math.floor(opts.from),
          end: Math.ceil(opts.to),
          ...(opts.selector ? { "match[]": opts.selector } : {}),
        }),
      ) ?? []
    );
  }
  if (ds.type === "loki") {
    const path = name ? `${base}/label/${name}/values` : `${base}/labels`;
    return (
      unwrapProm<string[]>(
        await client.get(path, {
          start: nanoseconds(opts.from),
          end: nanoseconds(opts.to),
          ...(opts.selector ? { query: opts.selector } : {}),
        }),
      ) ?? []
    );
  }
  throw new ArgError(
    `Label discovery works for Prometheus and Loki datasources; "${ds.name}" is ${ds.type}.`,
  );
};
