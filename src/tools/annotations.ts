import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { GrafanaClient } from "#/client/grafana";
import { shapeAnnotation, type RawAnnotation } from "#/client/shape";
import { parseTime, TimeArgError } from "#/client/time";
import type { ToolContext } from "#/tools/index";
import { timeArg, wrapData } from "#/tools/util";

const tagsArg = z.array(z.string().min(1)).optional().describe('Tags, e.g. ["deploy", "api"].');

export const registerAnnotationTools = (
  server: McpServer,
  client: GrafanaClient,
  ctx: ToolContext,
): void => {
  server.registerTool(
    "grafana_list_annotations",
    {
      title: "Grafana: List Annotations",
      description:
        "Annotations in a time window, newest first: deploys, incidents and notes people or CI " +
        "marked on dashboards, and alert state changes (type=alert). Each has its time (and end " +
        'for a region), text, tags, dashboard and panel. The usual question — "what changed ' +
        'around the spike?" — is a window around the spike with no other filter.',
      inputSchema: z.object({
        from: timeArg("Window start", "now-24h"),
        to: timeArg("Window end", "now"),
        dashboard_uid: z
          .string()
          .min(1)
          .optional()
          .describe('Only this dashboard\'s annotations, e.g. "alertmanager-overview".'),
        panel_id: z.number().int().optional().describe("Only this panel's (with dashboard_uid)."),
        tags: z
          .array(z.string().min(1))
          .optional()
          .describe(
            'Only annotations with ALL of these tags, e.g. ["deploy"]. Organization-wide annotations only.',
          ),
        type: z
          .enum(["annotation", "alert", "any"])
          .default("any")
          .describe("annotation (made by people or CI), alert (alert state changes), or any."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .default(100)
          .describe("Maximum annotations (1-1000). Defaults to 100."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ from, to, dashboard_uid, panel_id, tags, type, limit }) =>
      wrapData(ctx, async () => {
        const now = ctx.now();
        const end = to !== undefined ? parseTime(to, now, true) : now;
        const start = from !== undefined ? parseTime(from, now) : end - 86_400;
        if (start >= end) throw new TimeArgError("from must be before to.");
        const list = await client.get<RawAnnotation[]>("/api/annotations", {
          from: Math.round(start * 1000),
          to: Math.round(end * 1000),
          ...(dashboard_uid ? { dashboardUID: dashboard_uid } : {}),
          ...(panel_id !== undefined ? { panelId: panel_id } : {}),
          ...(tags?.length ? { tags, matchAny: false } : {}),
          ...(type !== "any" ? { type } : {}),
          limit: limit + 1,
        });
        return {
          count: Math.min(list.length, limit),
          ...(list.length > limit ? { truncated: true } : {}),
          annotations: list.slice(0, limit).map(shapeAnnotation),
        };
      }),
  );
};

export const registerAnnotationWriteTools = (
  server: McpServer,
  client: GrafanaClient,
  ctx: ToolContext,
): void => {
  server.registerTool(
    "grafana_create_annotation",
    {
      title: "Grafana: Create Annotation",
      description:
        "Mark a moment (or a region, with time_end) on the graphs: a deploy, an incident, a " +
        "finding. With dashboard_uid it shows on that dashboard (and panel_id narrows it to " +
        "one panel); without, it is organization-wide and shows wherever a dashboard queries " +
        "annotations by its tags.",
      inputSchema: z.object({
        text: z
          .string()
          .min(1)
          .describe('What happened, e.g. "Deployed api v2.3.1". Markdown links render.'),
        time: timeArg("When", "now"),
        time_end: timeArg("End of a region (omit for a single moment)"),
        tags: tagsArg,
        dashboard_uid: z
          .string()
          .min(1)
          .optional()
          .describe('Dashboard to attach it to, e.g. "alertmanager-overview".'),
        panel_id: z
          .number()
          .int()
          .optional()
          .describe("Panel to attach it to (with dashboard_uid), e.g. 4."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ text, time, time_end, tags, dashboard_uid, panel_id }) =>
      wrapData(ctx, async () => {
        const now = ctx.now();
        const at = time !== undefined ? parseTime(time, now) : now;
        const end = time_end !== undefined ? parseTime(time_end, now, true) : undefined;
        if (end !== undefined && end < at)
          throw new TimeArgError("time_end must not be before time.");
        const res = await client.request<{ id: number }>("POST", "/api/annotations", {
          body: {
            text,
            time: Math.round(at * 1000),
            ...(end !== undefined ? { timeEnd: Math.round(end * 1000) } : {}),
            ...(tags?.length ? { tags } : {}),
            ...(dashboard_uid ? { dashboardUID: dashboard_uid } : {}),
            ...(panel_id !== undefined ? { panelId: panel_id } : {}),
          },
        });
        return { created: true, id: res.id };
      }),
  );
};
