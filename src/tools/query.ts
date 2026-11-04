import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { ArgError } from "#/client/errors";
import { shapeResult } from "#/client/frames";
import type { GrafanaClient } from "#/client/grafana";
import {
  intervalFor,
  LABEL_DATASOURCES,
  labelValues,
  pickDatasource,
  runQueries,
  type DsQuery,
} from "#/client/query";
import { isRecord } from "#/client/shape";
import { isoTime, parseDuration, parseTime, TimeArgError } from "#/client/time";
import type { ToolContext } from "#/tools/index";
import {
  cut,
  datasourceArg,
  matches,
  maxLineCharsArg,
  pointsArg,
  precisionArg,
  searchArg,
  sortArg,
  timeArg,
  viewArg,
  wrapData,
} from "#/tools/util";

/** Resolve start/end against one `now`, with a default window. */
const resolveRange = (
  ctx: ToolContext,
  start: string | undefined,
  end: string | undefined,
  defaultSeconds: number,
): { from: number; to: number } => {
  const now = ctx.now();
  const to = end !== undefined ? parseTime(end, now, true) : now;
  const from = start !== undefined ? parseTime(start, now) : to - defaultSeconds;
  if (from >= to) throw new TimeArgError("start must be before end.");
  return { from, to };
};

const stepSeconds = (step: string | undefined): number | undefined => {
  if (step === undefined) return undefined;
  const s = parseDuration(step);
  if (s === undefined || s <= 0) {
    throw new TimeArgError(`Cannot read step "${step}"; use a duration like 30s, 5m or 1h.`);
  }
  return s;
};

/** What to ask the datasource for: an explicit step's grid, else a round step for `points`. */
const sampling = (
  range: { from: number; to: number },
  step: number | undefined,
  points: number,
): { intervalMs: number; maxDataPoints: number } =>
  step
    ? { intervalMs: step * 1000, maxDataPoints: Math.ceil((range.to - range.from) / step) + 1 }
    : intervalFor(range, points);

const stepArg = z
  .string()
  .optional()
  .describe(
    "Resolution, as a duration (30s, 5m, 1h). Defaults to a round step giving `points` points. " +
      "Grafana never goes below the datasource's scrape interval.",
  );

const exploreLink = (ctx: ToolContext, dsUid: string, expr: string, from: number, to: number) =>
  `${ctx.baseUrl}/explore?left=${encodeURIComponent(
    JSON.stringify({
      datasource: dsUid,
      queries: [{ refId: "A", expr }],
      range: { from: String(Math.round(from * 1000)), to: String(Math.round(to * 1000)) },
    }),
  )}`;

export const registerQueryTools = (
  server: McpServer,
  client: GrafanaClient,
  ctx: ToolContext,
): void => {
  server.registerTool(
    "grafana_query_prometheus",
    {
      title: "Grafana: Query Prometheus",
      description:
        "Evaluate PromQL through a Prometheus datasource. mode=instant (default) gives the value " +
        "at one time — the right mode for almost every question, with any window written into " +
        "the expression (`increase(x[24h])`). mode=range gives the shape over time on a step " +
        "grid with min/max/avg/last per series; use view=stats with sort=max to find outliers " +
        "among many series. Labels shared by every series come back once as `common_labels`. " +
        "Aggregate in the expression (sum by, topk) rather than fetching raw series.",
      inputSchema: z.object({
        expr: z
          .string()
          .min(1)
          .describe(
            "A PromQL expression, e.g. `sum by (namespace) (rate(container_cpu_usage_seconds_total[5m]))`. " +
              "$__interval, $__rate_interval and $__range are filled in by Grafana.",
          ),
        datasource: datasourceArg("the default Prometheus datasource"),
        mode: z
          .enum(["instant", "range"])
          .default("instant")
          .describe("instant (default) or range."),
        time: timeArg("Evaluation time for mode=instant", "now"),
        start: timeArg("Range start for mode=range", "now-1h"),
        end: timeArg("Range end for mode=range", "now"),
        step: stepArg,
        points: pointsArg,
        view: viewArg,
        sort: sortArg,
        limit: z
          .number()
          .int()
          .min(1)
          .max(2000)
          .default(100)
          .describe(
            "Maximum series (1-2000). Defaults to 100. To see the largest, write topk() into the query.",
          ),
        precision: precisionArg,
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) =>
      wrapData(ctx, async () => {
        const ds = pickDatasource(await ctx.datasources(), args.datasource, "prometheus");
        const instant = args.mode === "instant";
        const range = instant
          ? (() => {
              const at = args.time !== undefined ? parseTime(args.time, ctx.now()) : ctx.now();
              return { from: at - 60, to: at };
            })()
          : resolveRange(ctx, args.start, args.end, 3600);
        const step = stepSeconds(args.step);
        const { intervalMs, maxDataPoints } = sampling(range, step, args.points);
        if (!instant && maxDataPoints > 11_000) {
          throw new TimeArgError(
            `That is ${maxDataPoints} points per series; raise step or shorten the range.`,
          );
        }
        const res = await runQueries(
          client,
          [
            {
              refId: "A",
              datasource: { uid: ds.uid, type: ds.type },
              expr: args.expr,
              instant,
              range: !instant,
              intervalMs,
              maxDataPoints,
            },
          ],
          range,
        );
        return {
          datasource: ds.name,
          ...shapeResult("A", res.results.A, {
            limit: args.limit,
            precision: args.precision,
            view: args.view,
            sort: args.sort,
            maxLineChars: 1000,
            instant,
          }),
          link: exploreLink(ctx, ds.uid, args.expr, range.from, range.to),
        };
      }),
  );

  server.registerTool(
    "grafana_query_loki",
    {
      title: "Grafana: Query Loki",
      description:
        'Run LogQL through a Loki datasource. A log query (`{namespace="api"} |= "error"`) ' +
        "returns lines newest first, each with its time, level and the labels that differ " +
        "between lines (the shared ones once, as `common_labels`), cut at max_line_chars. A " +
        'metric query (`sum by (app) (count_over_time({namespace="api"} |= "error" [5m]))`) ' +
        "returns series on a step grid with stats. Always put a label matcher in the selector " +
        "and keep the range short: Loki scans every line in it. To count, prefer a metric " +
        "query over fetching lines.",
      inputSchema: z.object({
        expr: z
          .string()
          .min(1)
          .describe(
            'A LogQL query, e.g. `{namespace="ingress-nginx"} |= "error" | json | status >= 500`. ' +
              "grafana_list_labels lists the stream labels to select on.",
          ),
        datasource: datasourceArg("the first Loki datasource"),
        start: timeArg("Range start", "now-1h"),
        end: timeArg("Range end", "now"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(5000)
          .default(50)
          .describe("Maximum log lines, or series for a metric query (1-5000). Defaults to 50."),
        direction: z
          .enum(["backward", "forward"])
          .default("backward")
          .describe("backward (default): the newest `limit` lines. forward: the oldest first."),
        instant: z
          .boolean()
          .default(false)
          .describe("For a metric query: evaluate once at `end` instead of over the range."),
        step: stepArg,
        points: pointsArg,
        view: viewArg,
        sort: sortArg,
        precision: precisionArg,
        max_line_chars: maxLineCharsArg,
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) =>
      wrapData(ctx, async () => {
        const ds = pickDatasource(await ctx.datasources(), args.datasource, "loki");
        const range = resolveRange(ctx, args.start, args.end, 3600);
        const step = stepSeconds(args.step);
        const { intervalMs, maxDataPoints } = sampling(range, step, args.points);
        const res = await runQueries(
          client,
          [
            {
              refId: "A",
              datasource: { uid: ds.uid, type: ds.type },
              expr: args.expr,
              queryType: args.instant ? "instant" : "range",
              maxLines: args.limit,
              direction: args.direction,
              intervalMs,
              maxDataPoints,
              ...(step ? { step: `${step}s` } : {}),
            },
          ],
          range,
        );
        return {
          datasource: ds.name,
          from: isoTime(range.from),
          to: isoTime(range.to),
          ...shapeResult("A", res.results.A, {
            limit: args.limit,
            precision: args.precision,
            view: args.view,
            sort: args.sort,
            maxLineChars: args.max_line_chars,
            ...(args.instant ? { instant: true } : {}),
          }),
          link: exploreLink(ctx, ds.uid, args.expr, range.from, range.to),
        };
      }),
  );

  server.registerTool(
    "grafana_query",
    {
      title: "Grafana: Query",
      description:
        "Run raw queries against any datasource through /api/ds/query — for datasources with no " +
        "dedicated tool (SQL, Elasticsearch, Tempo, CloudWatch…), or for server-side " +
        'expressions over other queries (`{"datasource": "__expr__", "type": "math", ' +
        '"expression": "$A / $B"}`). Each query is the target object as it appears in a ' +
        "panel's JSON (grafana_get_dashboard view=panel shows one). Prefer " +
        "grafana_query_prometheus / grafana_query_loki for those two, and " +
        "grafana_run_panel_query to reproduce a panel. Dashboard variables are NOT filled in here.",
      inputSchema: z.object({
        queries: z
          .array(z.record(z.string(), z.unknown()))
          .min(1)
          .max(10)
          .describe(
            'Query objects, e.g. [{"refId": "A", "rawSql": "SELECT 1", "format": "table"}]. A query ' +
              'may carry its own "datasource" (uid string, or {"uid": ...}); refId defaults to A, B, C….',
          ),
        datasource: datasourceArg("the default datasource, for queries that name none"),
        from: timeArg("Range start", "now-1h"),
        to: timeArg("Range end", "now"),
        points: pointsArg,
        view: viewArg,
        sort: sortArg,
        limit: z
          .number()
          .int()
          .min(1)
          .max(5000)
          .default(100)
          .describe("Maximum series, log lines or table rows per query (1-5000). Defaults to 100."),
        precision: precisionArg,
        max_line_chars: maxLineCharsArg,
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) =>
      wrapData(ctx, async () => {
        const list = await ctx.datasources();
        const range = resolveRange(ctx, args.from, args.to, 3600);
        const { intervalMs, maxDataPoints } = intervalFor(range, args.points);
        const fallback = args.datasource ? pickDatasource(list, args.datasource) : undefined;
        // Results come back keyed by refId, so a default must not repeat one
        // another query already has: its position's letter, else the first free one.
        const ownRefId = (q: Record<string, unknown>): string | undefined =>
          typeof q.refId === "string" && q.refId ? q.refId : undefined;
        const taken = new Set(args.queries.map(ownRefId).filter((r) => r !== undefined));
        const nextRefId = (i: number): string => {
          let id = String.fromCharCode(65 + i);
          for (let c = 65; taken.has(id); c++) id = String.fromCharCode(c);
          taken.add(id);
          return id;
        };
        const queries: DsQuery[] = args.queries.map((q, i) => {
          const refId = ownRefId(q) ?? nextRefId(i);
          const ref = q.datasource;
          const key =
            typeof ref === "string"
              ? ref
              : isRecord(ref) && typeof ref.uid === "string"
                ? ref.uid
                : undefined;
          if (key === "__expr__") {
            return {
              intervalMs,
              maxDataPoints,
              ...q,
              refId,
              datasource: { uid: "__expr__", type: "__expr__" },
            };
          }
          const ds = key
            ? pickDatasource(list, key)
            : (fallback ?? pickDatasource(list, undefined));
          return {
            intervalMs,
            maxDataPoints,
            ...q,
            refId,
            datasource: { uid: ds.uid, type: ds.type },
          };
        });
        const res = await runQueries(client, queries, range);
        return {
          from: isoTime(range.from),
          to: isoTime(range.to),
          results: queries.map((q) =>
            shapeResult(q.refId, res.results[q.refId], {
              limit: args.limit,
              precision: args.precision,
              view: args.view,
              sort: args.sort,
              maxLineChars: args.max_line_chars,
            }),
          ),
        };
      }),
  );

  server.registerTool(
    "grafana_list_labels",
    {
      title: "Grafana: List Labels",
      description:
        "Discover what to query, for a Prometheus or Loki datasource: with no `label`, the label " +
        "names in use; with `label`, the values it takes (label=__name__ lists Prometheus " +
        "metric names). Restrict with `selector` to the series or streams that matter, e.g. " +
        "the pods of one namespace. Looks at the last hour unless `start` is given — the " +
        "datasource default is its whole retention, which returns everything that ever existed.",
      inputSchema: z.object({
        datasource: datasourceArg("the default datasource"),
        label: z
          .string()
          .min(1)
          .optional()
          .describe(
            'A label name, e.g. "namespace", or "__name__" for Prometheus metric names. Omit to list label names.',
          ),
        selector: z
          .string()
          .min(1)
          .optional()
          .describe(
            'A series or stream selector to restrict to, e.g. `{namespace="monitoring"}` or, for ' +
              "Prometheus, a metric name like `kube_pod_info`. A selector only, no functions.",
          ),
        start: timeArg("Window start", "now-1h"),
        end: timeArg("Window end", "now"),
        search: searchArg,
        limit: z
          .number()
          .int()
          .min(1)
          .max(10_000)
          .default(500)
          .describe("Maximum values (1-10000). Defaults to 500."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) =>
      wrapData(ctx, async () => {
        const list = await ctx.datasources();
        const ds = pickDatasource(list, args.datasource);
        if (!LABEL_DATASOURCES.has(ds.type)) {
          throw new ArgError(
            `"${ds.name}" is ${ds.type}; label discovery needs a Prometheus or Loki datasource ` +
              `(${
                list
                  .filter((d) => LABEL_DATASOURCES.has(d.type))
                  .map((d) => d.name)
                  .join(", ") || "none here"
              }).`,
          );
        }
        const range = resolveRange(ctx, args.start, args.end, 3600);
        const values = (
          await labelValues(client, ds, { label: args.label, selector: args.selector, ...range })
        ).filter((v) => matches(args.search, v));
        const { items, ...counts } = cut(values, args.limit);
        return {
          datasource: ds.name,
          ...(args.label ? { label: args.label } : {}),
          ...counts,
          [args.label ? "values" : "labels"]: items,
        };
      }),
  );
};
