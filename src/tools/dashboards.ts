import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import {
  findPanel,
  formatDsRef,
  queryText,
  summarizeDashboard,
  summarizePanel,
  type Dashboard,
  type FlatPanel,
  type Panel,
  type Target,
} from "#/client/dashboard";
import { ArgError } from "#/client/errors";
import { shapeResult } from "#/client/frames";
import type { GrafanaClient } from "#/client/grafana";
import {
  assignRefIds,
  intervalFor,
  labelValues,
  LABEL_DATASOURCES,
  runQueries,
  type DsQuery,
} from "#/client/query";
import {
  isRecord,
  shapeMeta,
  shapeSearchHit,
  type DashboardMeta,
  type SearchHit,
} from "#/client/shape";
import { isoTime, parseDuration, parseTime } from "#/client/time";
import {
  EXPRESSION,
  interpolateTarget,
  neededVariables,
  resolveDatasource,
  resolveVariables,
  type DsResolution,
  type Resolved,
} from "#/client/variables";
import type { ToolContext } from "#/tools/index";
import {
  confirmArg,
  maxLineCharsArg,
  pointsArg,
  precisionArg,
  sortArg,
  timeArg,
  uidArg,
  viewArg,
  wrapData,
} from "#/tools/util";

type DashboardResponse = { dashboard: Dashboard; meta: DashboardMeta };

const getDashboard = (client: GrafanaClient, uid: string) =>
  client.get<DashboardResponse>(`/api/dashboards/uid/${encodeURIComponent(uid)}`);

const panelIdArg = z
  .number()
  .int()
  .describe(
    "The panel id, from grafana_get_dashboard (or `viewPanel=` in a dashboard URL), e.g. 4.",
  );

/** Every string inside the value, for finding the variables a panel uses. */
const strings = (value: unknown): string[] => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (isRecord(value)) return Object.values(value).flatMap(strings);
  return [];
};

/** A library panel keeps its targets in the library element, not in the dashboard. */
const withLibraryModel = async (client: GrafanaClient, panel: FlatPanel): Promise<FlatPanel> => {
  if (!panel.libraryPanel || panel.targets?.length) return panel;
  const res = await client.get<{ result?: { model?: Panel } }>(
    `/api/library-elements/${encodeURIComponent(panel.libraryPanel.uid)}`,
  );
  const model = res.result?.model ?? {};
  return {
    ...model,
    ...panel,
    targets: model.targets ?? [],
    datasource: panel.datasource ?? model.datasource,
  };
};

/** A target run by Grafana's server-side expressions (math, reduce, resample…). */
const isExpressionTarget = (t: Target): boolean =>
  formatDsRef(t.datasource) === EXPRESSION ||
  (isRecord(t.datasource) && t.datasource.type === EXPRESSION);

const describeResolved = (r: Resolved): string | string[] =>
  r.datasource
    ? r.datasource.name
    : r.all
      ? (r.allValue ?? "All")
      : r.values.length === 1
        ? (r.values[0] as string)
        : r.values;

export const registerDashboardTools = (
  server: McpServer,
  client: GrafanaClient,
  ctx: ToolContext,
): void => {
  server.registerTool(
    "grafana_search",
    {
      title: "Grafana: Search",
      description:
        "Find dashboards and folders by title substring, tag, folder or starred state. Returns " +
        "uid, title, folder, tags and the URL of each; feed a uid to grafana_get_dashboard. " +
        "With no arguments, lists every dashboard (up to `limit`).",
      inputSchema: z.object({
        query: z
          .string()
          .optional()
          .describe('Title substring, case-insensitive, e.g. "kubernetes". Omit to list all.'),
        tags: z
          .array(z.string().min(1))
          .optional()
          .describe('Only dashboards with ALL of these tags, e.g. ["kubernetes-mixin"].'),
        type: z
          .enum(["dashboard", "folder", "any"])
          .default("dashboard")
          .describe("dashboard (default), folder, or any."),
        folder_uid: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Only dashboards directly inside this folder, by folder uid, e.g. "cfcg0bg46k5q8d".',
          ),
        starred: z.boolean().optional().describe("Only starred dashboards when true."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(5000)
          .default(100)
          .describe("Maximum hits (1-5000). Defaults to 100."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ query, tags, type, folder_uid, starred, limit }) =>
      wrapData(ctx, async () => {
        const hits = await client.get<SearchHit[]>("/api/search", {
          ...(query ? { query } : {}),
          ...(tags?.length ? { tag: tags } : {}),
          ...(type !== "any" ? { type: type === "folder" ? "dash-folder" : "dash-db" } : {}),
          ...(folder_uid ? { folderUIDs: folder_uid } : {}),
          ...(starred ? { starred: true } : {}),
          // One more than asked, so a cut can be told from an exact fit.
          limit: limit + 1,
        });
        return {
          count: Math.min(hits.length, limit),
          ...(hits.length > limit ? { truncated: true } : {}),
          results: hits.slice(0, limit).map((h) => shapeSearchHit(h, ctx.baseUrl)),
        };
      }),
  );

  server.registerTool(
    "grafana_get_dashboard",
    {
      title: "Grafana: Get Dashboard",
      description:
        "Read a dashboard. view=summary (default) returns what is on it without the layout: " +
        "variables, and every panel (rows flattened) with its id, type, unit and queries — the " +
        "layout, styling and overrides left out, typically half the JSON. view=panel returns one panel's full JSON (needs panel_id). " +
        "view=full returns the whole dashboard JSON with its `version`, which is what " +
        "grafana_save_dashboard needs back; it can be tens of KB. To see the DATA a panel " +
        "shows, use grafana_run_panel_query instead of reading its query and re-typing it.",
      inputSchema: z.object({
        uid: uidArg("dashboard"),
        view: z
          .enum(["summary", "panel", "full"])
          .default("summary")
          .describe("summary (default), panel (one panel's JSON, needs panel_id), or full."),
        panel_id: panelIdArg.optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ uid, view, panel_id }) =>
      wrapData(ctx, async () => {
        const { dashboard, meta } = await getDashboard(client, uid);
        const shapedMeta = shapeMeta(meta, ctx.baseUrl);
        if (view === "full") return { ...shapedMeta, version: dashboard.version, dashboard };
        if (view === "panel" || panel_id !== undefined) {
          if (panel_id === undefined) throw new ArgError("view=panel needs panel_id.");
          const panel = findPanel(dashboard, panel_id);
          if (!panel) {
            throw new ArgError(
              `Dashboard "${dashboard.title}" has no panel ${panel_id}; view=summary lists the panel ids.`,
            );
          }
          return {
            dashboard: dashboard.title,
            url: `${ctx.baseUrl}/d/${uid}?viewPanel=${panel_id}`,
            ...(view === "panel" ? { panel } : { panel: summarizePanel(panel) }),
          };
        }
        return { ...shapedMeta, ...summarizeDashboard(dashboard) };
      }),
  );

  server.registerTool(
    "grafana_run_panel_query",
    {
      title: "Grafana: Run Panel Query",
      description:
        "Run a dashboard panel's queries the way the dashboard would, and return the data: " +
        "template variables ($namespace, ${datasource}) are filled in — from `vars`, else the " +
        "value saved with the dashboard, else the variable's first value (or All) as the " +
        "browser would pick — and the panel's datasource, hidden queries and expressions are " +
        "respected. Returns the variable values used and each query as sent, so the result " +
        "can be checked and re-run with other values. Time series come back on a step grid " +
        "with stats, logs as lines, anything else as a table. The time range defaults to the " +
        "dashboard's own (often now-1h).",
      inputSchema: z.object({
        uid: uidArg("dashboard"),
        panel_id: panelIdArg,
        vars: z
          .record(z.string(), z.union([z.string(), z.array(z.string())]))
          .default({})
          .describe(
            'Variable values by name, without the $, e.g. {"namespace": "monitoring", "pod": ' +
              '["a", "b"]}. "All" or "$__all" selects All. A datasource variable takes a uid or name.',
          ),
        from: timeArg("Range start", "the dashboard's time.from"),
        to: timeArg("Range end", "the dashboard's time.to"),
        points: pointsArg,
        view: viewArg,
        sort: sortArg,
        limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .default(30)
          .describe("Maximum series, log lines or table rows per query (1-1000). Defaults to 30."),
        precision: precisionArg,
        max_line_chars: maxLineCharsArg,
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) =>
      wrapData(ctx, async () => {
        const { dashboard } = await getDashboard(client, args.uid);
        const found = findPanel(dashboard, args.panel_id);
        if (!found) {
          throw new ArgError(
            `Dashboard "${dashboard.title}" has no panel ${args.panel_id}; grafana_get_dashboard lists the panel ids.`,
          );
        }
        const panel = await withLibraryModel(client, found);
        const all = panel.targets ?? [];
        if (!all.some((t) => !t.hide)) {
          throw new ArgError(`Panel ${args.panel_id} ("${panel.title}") has no queries to run.`);
        }
        // An expression reads other queries by refId, hidden ones included: a
        // panel often hides the raw query and shows only the math over it. So
        // with an expression every target is sent, and only the visible ones
        // are returned, as the panel shows them.
        const targets = all.some(isExpressionTarget) ? all : all.filter((t) => !t.hide);

        const now = ctx.now();
        const from = parseTime(args.from ?? dashboard.time?.from ?? "now-1h", now);
        const to = parseTime(args.to ?? dashboard.time?.to ?? "now", now, true);
        if (from >= to) throw new ArgError("from must be before to.");

        const datasources = await ctx.datasources();
        const variables = dashboard.templating?.list ?? [];
        const needed = neededVariables(
          [...strings(targets), formatDsRef(panel.datasource) ?? ""],
          variables,
        );
        const resolved = await resolveVariables(variables, needed, args.vars, {
          datasources,
          labelValues: (ds, label, selector) =>
            LABEL_DATASOURCES.has(ds.type)
              ? labelValues(client, ds, { label, selector, from, to })
              : Promise.resolve([]),
        });

        const panelDs = resolveDatasource(panel.datasource, resolved, datasources);
        const minInterval = panel.interval
          ? parseDuration(panel.interval.replace(/^>/, ""))
          : undefined;
        const { intervalMs, maxDataPoints } = intervalFor({ from, to }, args.points, minInterval);
        const builtins = {
          __from: String(Math.round(from * 1000)),
          __to: String(Math.round(to * 1000)),
          __dashboard: dashboard.title,
        };

        const sent: {
          refId: string;
          datasource: string;
          query?: string;
          instant: boolean;
          hidden: boolean;
        }[] = [];
        const refIds = assignRefIds(targets.map((t) => t.refId || undefined));
        const queries: DsQuery[] = targets.map((t: Target, i) => {
          const refId = refIds[i] as string;
          const fallback: DsResolution | undefined = panelDs.kind === "mixed" ? undefined : panelDs;
          const res = resolveDatasource(t.datasource, resolved, datasources, fallback);
          if (res.kind === "mixed") {
            throw new ArgError(`Query ${refId} names no datasource of its own in a Mixed panel.`);
          }
          const ds =
            res.kind === "expression"
              ? { uid: EXPRESSION, type: EXPRESSION, name: "Expression" }
              : res.ds;
          const query = interpolateTarget(t, resolved, ds.type, builtins);
          const instant = t.instant === true && t.range !== true;
          const text = queryText(query);
          sent.push({
            refId,
            datasource: ds.name,
            ...(text ? { query: text } : {}),
            instant,
            hidden: t.hide === true,
          });
          return {
            ...query,
            refId,
            datasource: { uid: ds.uid, type: ds.type },
            intervalMs,
            maxDataPoints,
            // Loki caps log lines per query; the panel's own value, else ours.
            ...(ds.type === "loki" && query.maxLines === undefined ? { maxLines: args.limit } : {}),
          };
        });

        const response = await runQueries(client, queries, { from, to });
        return {
          dashboard: dashboard.title,
          panel: {
            id: panel.id,
            title: panel.title,
            type: panel.type,
            ...(panel.fieldConfig?.defaults?.unit ? { unit: panel.fieldConfig.defaults.unit } : {}),
          },
          url: `${ctx.baseUrl}/d/${args.uid}?viewPanel=${args.panel_id}&from=${Math.round(from * 1000)}&to=${Math.round(to * 1000)}`,
          from: isoTime(from),
          to: isoTime(to),
          ...(resolved.size
            ? {
                variables: Object.fromEntries(
                  [...resolved.values()].map((r) => [r.name, describeResolved(r)]),
                ),
              }
            : {}),
          results: sent
            .filter((s) => !s.hidden)
            .map((s) => {
              const { refId, instant, hidden: _hidden, ...rest } = s;
              return {
                ...rest,
                ...shapeResult(refId, response.results[refId], {
                  limit: args.limit,
                  precision: args.precision,
                  view: args.view,
                  sort: args.sort,
                  maxLineChars: args.max_line_chars,
                  ...(instant ? { instant: true } : {}),
                }),
              };
            }),
        };
      }),
  );
};

export const registerDashboardWriteTools = (
  server: McpServer,
  client: GrafanaClient,
  ctx: ToolContext,
): void => {
  server.registerTool(
    "grafana_save_dashboard",
    {
      title: "Grafana: Save Dashboard",
      description:
        "Create or update a dashboard from its full JSON. To edit: grafana_get_dashboard " +
        "view=full, change the JSON, and pass it back with its `version` unchanged — Grafana " +
        "refuses the save if someone else saved in between, rather than overwriting them. " +
        "Omit `uid` and `id` to create a new dashboard. Every save is kept in the dashboard's " +
        "version history, so a bad edit can be restored. A provisioned dashboard cannot be " +
        "saved here: it is overwritten from its file, so change the file instead.",
      inputSchema: z.object({
        dashboard: z
          .record(z.string(), z.unknown())
          .describe(
            'The complete dashboard JSON model, e.g. {"uid": "abc", "title": "API", "version": 7, ' +
              '"panels": [...]}. A partial object replaces the dashboard with only those fields.',
          ),
        folder_uid: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Folder to save into, by uid, e.g. "cfcg0bg46k5q8d". Omit to keep the current folder (or General for a new one).',
          ),
        message: z
          .string()
          .optional()
          .describe('Version history note, e.g. "Add p99 latency panel".'),
      }),
      // Not destructive in the MCP sense: the previous version stays restorable.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ dashboard, folder_uid, message }) =>
      wrapData(ctx, async () => {
        if (typeof dashboard.title !== "string" || !dashboard.title) {
          throw new ArgError("dashboard.title is required.");
        }
        const res = await client.request<{
          uid: string;
          url: string;
          version: number;
          status: string;
        }>("POST", "/api/dashboards/db", {
          body: {
            dashboard,
            ...(folder_uid ? { folderUid: folder_uid } : {}),
            message: message ?? "Saved via mcp-grafana",
            overwrite: false,
          },
        });
        return { saved: true, uid: res.uid, version: res.version, url: `${ctx.baseUrl}${res.url}` };
      }),
  );

  server.registerTool(
    "grafana_delete_dashboard",
    {
      title: "Grafana: Delete Dashboard",
      description:
        "Delete a dashboard, with its version history, permissions and annotations. Not " +
        "reversible through this server; read it with grafana_get_dashboard view=full first if " +
        "it may be wanted back. A provisioned dashboard comes back on the next provisioning sync.",
      inputSchema: z.object({
        uid: uidArg("dashboard"),
        confirm: confirmArg("deletes the dashboard"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ uid }) =>
      wrapData(ctx, async () => {
        const res = await client.request<{ title?: string; message?: string }>(
          "DELETE",
          `/api/dashboards/uid/${encodeURIComponent(uid)}`,
        );
        return { deleted: true, uid, ...(res?.title ? { title: res.title } : {}) };
      }),
  );
};
