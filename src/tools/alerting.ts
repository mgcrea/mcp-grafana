// Alerting, from both places it lives:
//
// - Grafana-managed: rules at /api/prometheus/grafana/api/v1/rules, alerts and
//   silences in Grafana's own Alertmanager at /api/alertmanager/grafana/....
// - Datasource-managed: the rules a Prometheus (or Loki) evaluates itself, at
//   /api/prometheus/<ds uid>/api/v1/rules, and an external Alertmanager
//   datasource at /api/alertmanager/<ds uid>/....
//
// A kube-prometheus-stack install typically has no Grafana-managed rules at
// all and everything in the datasources, so the tools read every source by
// default and say which one each item came from. A source that does not
// answer (a Loki with no ruler) is reported in `unavailable`, not fatal.

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { ArgError } from "#/client/errors";
import type { GrafanaClient } from "#/client/grafana";
import {
  countBy,
  parseMatcher,
  shapeAmAlert,
  shapeRule,
  shapeSilence,
  sortAlerts,
  splitCommonLabels,
  type AmAlert,
  type Datasource,
  type RawGroup,
  type RawSilence,
} from "#/client/shape";
import { isoTime, parseDuration, parseTime, TimeArgError } from "#/client/time";
import type { ToolContext } from "#/tools/index";
import { confirmArg, describeError, matches, searchArg, timeArg, wrapData } from "#/tools/util";

const GRAFANA = "grafana";

type Source = { id: string; name: string };

const alertmanagerSources = (list: Datasource[]): Source[] => [
  { id: GRAFANA, name: "grafana" },
  ...list.filter((d) => d.type === "alertmanager").map((d) => ({ id: d.uid, name: d.name })),
];

const ruleSources = (list: Datasource[]): Source[] => [
  { id: GRAFANA, name: "grafana" },
  ...list
    .filter((d) => d.type === "prometheus" || d.type === "loki")
    .map((d) => ({ id: d.uid, name: d.name })),
];

/** Narrow to one source by uid or name, or keep them all. */
const selectSources = (sources: Source[], key: string | undefined): Source[] => {
  if (!key) return sources;
  const hit = sources.filter((s) => s.id === key || s.name === key);
  if (!hit.length) {
    throw new ArgError(
      `No source "${key}". Sources here: ${sources.map((s) => `${s.name} (${s.id})`).join(", ")}.`,
    );
  }
  return hit;
};

/** Fetch from every source; failures become `unavailable` entries instead of failing the tool. */
const fromSources = async <T>(
  sources: Source[],
  fetchOne: (s: Source) => Promise<T[]>,
): Promise<{ items: { source: Source; item: T }[]; unavailable: Record<string, string> }> => {
  const settled = await Promise.allSettled(sources.map(fetchOne));
  const items: { source: Source; item: T }[] = [];
  const unavailable: Record<string, string> = {};
  settled.forEach((r, i) => {
    const source = sources[i] as Source;
    if (r.status === "fulfilled") for (const item of r.value) items.push({ source, item });
    else unavailable[source.name] = describeError(r.reason).error;
  });
  return { items, unavailable };
};

const sourceArg = (what: string) =>
  z
    .string()
    .min(1)
    .optional()
    .describe(
      `Only this source: "grafana" for Grafana-managed alerting, or ${what} uid or name. ` +
        "Defaults to every source.",
    );

const matchersArg = z
  .array(z.string().min(1))
  .optional()
  .describe(
    'Label matchers, ANDed, e.g. ["namespace=~\\"team-.*\\"", "severity=\\"critical\\""]. ' +
      "Operators: = != =~ !~.",
  );

export const registerAlertingTools = (
  server: McpServer,
  client: GrafanaClient,
  ctx: ToolContext,
): void => {
  server.registerTool(
    "grafana_list_alerts",
    {
      title: "Grafana: List Alerts",
      description:
        "What is alerting right now: the alerts held by Grafana's Alertmanager and by every " +
        "Alertmanager datasource, most severe first, with since when, summary and description. " +
        "Silenced and inhibited alerts are left out unless state=suppressed or all. Labels " +
        "shared by every alert come back once as `common_labels`; counts by severity and " +
        "alertname cover the whole match even when the list is cut.",
      inputSchema: z.object({
        source: sourceArg("an Alertmanager datasource"),
        state: z
          .enum(["active", "suppressed", "all"])
          .default("active")
          .describe(
            "active (default): firing and not silenced; suppressed: silenced or inhibited; all.",
          ),
        matchers: matchersArg,
        severity: z
          .string()
          .min(1)
          .optional()
          .describe('Only this severity label, e.g. "critical".'),
        search: searchArg,
        limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .default(50)
          .describe("Maximum alerts (1-1000). Defaults to 50."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ source, state, matchers, severity, search, limit }) =>
      wrapData(ctx, async () => {
        for (const m of matchers ?? []) {
          if (!parseMatcher(m))
            throw new ArgError(`Cannot read matcher ${m}; use name="value", name=~"regex".`);
        }
        const sources = selectSources(alertmanagerSources(await ctx.datasources()), source);
        const { items, unavailable } = await fromSources(sources, (s) =>
          client.get<AmAlert[]>(`/api/alertmanager/${encodeURIComponent(s.id)}/api/v2/alerts`, {
            active: state !== "suppressed",
            silenced: state !== "active",
            inhibited: state !== "active",
            ...(matchers?.length ? { filter: matchers } : {}),
          }),
        );
        const filtered = items.filter(
          ({ item }) =>
            (state !== "suppressed" || item.status?.state === "suppressed") &&
            (!severity || item.labels.severity === severity) &&
            matches(
              search,
              item.labels.alertname,
              item.annotations?.summary,
              item.annotations?.description,
              ...Object.values(item.labels),
            ),
        );
        const sorted = sortAlerts(
          filtered.map(({ source: s, item }) => ({ ...item, source: s.name })),
        );
        const kept = sorted.slice(0, limit);
        const { common, rest } = splitCommonLabels(
          kept.map((a) => {
            const { alertname: _n, severity: _s, ...labels } = a.labels;
            return labels;
          }),
        );
        return {
          total: sorted.length,
          ...(sorted.length > kept.length ? { truncated: true } : {}),
          bySeverity: countBy(sorted, (a) => a.labels.severity),
          byAlertname: countBy(sorted, (a) => a.labels.alertname),
          ...(Object.keys(common).length ? { common_labels: common } : {}),
          alerts: kept.map((a, i) => shapeAmAlert(a, rest[i] ?? {}, a.source)),
          ...(Object.keys(unavailable).length ? { unavailable } : {}),
        };
      }),
  );

  server.registerTool(
    "grafana_list_alert_rules",
    {
      title: "Grafana: List Alert Rules",
      description:
        "The alert rules and their evaluation state, from Grafana-managed alerting and from every " +
        "Prometheus/Loki datasource that evaluates its own rules. Firing first, then pending. " +
        "Each rule has its group, state, health (and lastError when it fails to evaluate), its " +
        "`for` and labels; include_query adds the expression. Recording rules are left out " +
        "unless type=record or all. Use grafana_list_alerts for the alert instances themselves.",
      inputSchema: z.object({
        source: sourceArg("a Prometheus/Loki datasource"),
        state: z
          .enum(["firing", "pending", "inactive", "any"])
          .default("any")
          .describe("Only rules in this state. Defaults to any."),
        type: z
          .enum(["alert", "record", "all"])
          .default("alert")
          .describe("alert (default), record (recording rules), or all."),
        group: z
          .string()
          .min(1)
          .optional()
          .describe('Only this rule group (or folder), substring, e.g. "kubernetes-apps".'),
        search: searchArg,
        include_query: z
          .boolean()
          .default(false)
          .describe("Add each rule's expression. Off by default: it is most of the size."),
        unhealthy: z
          .boolean()
          .default(false)
          .describe("Only rules whose evaluation fails (health err / nodata)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(2000)
          .default(100)
          .describe("Maximum rules (1-2000). Defaults to 100."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) =>
      wrapData(ctx, async () => {
        const sources = selectSources(ruleSources(await ctx.datasources()), args.source);
        const { items, unavailable } = await fromSources(sources, async (s) => {
          const res = await client.get<{ data?: { groups?: RawGroup[] } }>(
            `/api/prometheus/${encodeURIComponent(s.id)}/api/v1/rules`,
          );
          return (res.data?.groups ?? []).flatMap((g) =>
            g.rules.map((r) => ({ group: g, rule: r })),
          );
        });
        const STATE_RANK: Record<string, number> = { firing: 0, pending: 1 };
        const rules = items
          .filter(({ item: { group, rule } }) => {
            const kind = rule.type === "alerting" ? "alert" : "record";
            return (
              (args.type === "all" || args.type === kind) &&
              (args.state === "any" || rule.state === args.state) &&
              (!args.unhealthy || rule.health !== "ok") &&
              matches(args.group, group.name, group.file) &&
              matches(args.search, rule.name, rule.annotations?.summary, group.name)
            );
          })
          .toSorted(
            (a, b) =>
              (STATE_RANK[a.item.rule.state ?? ""] ?? 2) -
              (STATE_RANK[b.item.rule.state ?? ""] ?? 2),
          );
        return {
          total: rules.length,
          ...(rules.length > args.limit ? { truncated: true } : {}),
          byState: countBy(rules, (r) => r.item.rule.state ?? r.item.rule.type),
          rules: rules
            .slice(0, args.limit)
            .map(({ source: s, item: { group, rule } }) =>
              shapeRule(s.id === GRAFANA ? GRAFANA : s.name, group, rule, args.include_query),
            ),
          ...(Object.keys(unavailable).length ? { unavailable } : {}),
        };
      }),
  );

  server.registerTool(
    "grafana_list_silences",
    {
      title: "Grafana: List Silences",
      description:
        "The silences in Grafana's Alertmanager and every Alertmanager datasource: id, state, " +
        "matchers, start and end, who created it and why. Expired silences are left out " +
        "unless state=expired or all.",
      inputSchema: z.object({
        source: sourceArg("an Alertmanager datasource"),
        state: z
          .enum(["current", "expired", "all"])
          .default("current")
          .describe("current (default): active and pending; expired; or all."),
        search: searchArg,
        limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .default(100)
          .describe("Maximum silences (1-1000). Defaults to 100."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ source, state, search, limit }) =>
      wrapData(ctx, async () => {
        const sources = selectSources(alertmanagerSources(await ctx.datasources()), source);
        const { items, unavailable } = await fromSources(sources, (s) =>
          client.get<RawSilence[]>(`/api/alertmanager/${encodeURIComponent(s.id)}/api/v2/silences`),
        );
        const silences = items
          .filter(
            ({ item }) =>
              (state === "all" || (state === "expired") === (item.status.state === "expired")) &&
              matches(search, item.comment, item.createdBy, ...item.matchers.map((m) => m.value)),
          )
          .toSorted((a, b) => b.item.endsAt.localeCompare(a.item.endsAt));
        return {
          total: silences.length,
          ...(silences.length > limit ? { truncated: true } : {}),
          silences: silences
            .slice(0, limit)
            .map(({ source: s, item }) => shapeSilence(item, s.name)),
          ...(Object.keys(unavailable).length ? { unavailable } : {}),
        };
      }),
  );
};

/** The one Alertmanager to write to: named, or the only one with data. */
const writeSource = async (ctx: ToolContext, key: string | undefined): Promise<Source> => {
  const sources = alertmanagerSources(await ctx.datasources());
  if (key) return selectSources(sources, key)[0] as Source;
  if (sources.length === 1) return sources[0] as Source;
  throw new ArgError(
    `Several Alertmanagers are configured (${sources.map((s) => `${s.name} (${s.id})`).join(", ")}); ` +
      "pass `source`. The one holding the alert is the `source` grafana_list_alerts reports.",
  );
};

export const registerAlertingWriteTools = (
  server: McpServer,
  client: GrafanaClient,
  ctx: ToolContext,
): void => {
  server.registerTool(
    "grafana_create_silence",
    {
      title: "Grafana: Create Silence",
      description:
        "Silence alerts matching every given matcher, for a duration or until a time. Silenced " +
        "alerts still fire but notify no one, so keep matchers narrow — a silence on " +
        'severity="critical" alone mutes every critical page. grafana_list_alerts with the same ' +
        "matchers shows what it would cover. Returns the silence id, which " +
        "grafana_expire_silence takes.",
      inputSchema: z.object({
        source: z
          .string()
          .min(1)
          .optional()
          .describe(
            '"grafana" or an Alertmanager datasource uid/name — the `source` grafana_list_alerts reports. Required when there are several.',
          ),
        matchers: z
          .array(z.string().min(1))
          .min(1)
          .describe(
            'Label matchers, ANDed, e.g. ["alertname=\\"TargetDown\\"", "namespace=\\"payments-staging\\""].',
          ),
        duration: z
          .string()
          .optional()
          .describe('How long, e.g. "2h" or "30m". Defaults to 1h. Ignored when ends_at is given.'),
        ends_at: timeArg("When the silence ends (instead of duration)"),
        comment: z
          .string()
          .min(1)
          .describe('Why, for whoever finds it, e.g. "Planned DB maintenance, TICKET-123".'),
        created_by: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Author shown on the silence. Defaults to the Grafana login of this server's credential.",
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) =>
      wrapData(ctx, async () => {
        const matchers = args.matchers.map((m) => {
          const parsed = parseMatcher(m);
          if (!parsed)
            throw new ArgError(`Cannot read matcher ${m}; use name="value", name=~"regex".`);
          return parsed;
        });
        const now = ctx.now();
        let end: number;
        if (args.ends_at !== undefined) {
          end = parseTime(args.ends_at, now, true);
        } else {
          const seconds = parseDuration(args.duration ?? "1h");
          if (seconds === undefined || seconds <= 0)
            throw new TimeArgError(`Cannot read duration "${args.duration}".`);
          end = now + seconds;
        }
        if (end <= now) throw new TimeArgError("The silence must end in the future.");
        const source = await writeSource(ctx, args.source);
        const id = await ctx.identity();
        const res = await client.request<{ silenceID: string }>(
          "POST",
          `/api/alertmanager/${encodeURIComponent(source.id)}/api/v2/silences`,
          {
            body: {
              matchers,
              startsAt: isoTime(now),
              endsAt: isoTime(end),
              createdBy: args.created_by ?? id.login,
              comment: args.comment,
            },
          },
        );
        return {
          created: true,
          id: res.silenceID,
          source: source.name,
          endsAt: isoTime(end),
          matchers: args.matchers,
        };
      }),
  );

  server.registerTool(
    "grafana_expire_silence",
    {
      title: "Grafana: Expire Silence",
      description:
        "End a silence now, so the alerts it covered notify again. An expired silence cannot be " +
        "revived — only replaced by a new one.",
      inputSchema: z.object({
        source: z
          .string()
          .min(1)
          .optional()
          .describe("The silence's source, as grafana_list_silences reports it."),
        id: z.string().min(1).describe('Silence id, e.g. "a8f3c2d1-6b0e-4f7a-9c2b-1d5e8f0a3b4c".'),
        confirm: confirmArg("re-enables notifications for the silenced alerts"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ source, id }) =>
      wrapData(ctx, async () => {
        const s = await writeSource(ctx, source);
        await client.request(
          "DELETE",
          `/api/alertmanager/${encodeURIComponent(s.id)}/api/v2/silence/${encodeURIComponent(id)}`,
        );
        return { expired: true, id, source: s.name };
      }),
  );
};
