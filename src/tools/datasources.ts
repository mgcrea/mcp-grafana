import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { shapeDatasource } from "#/client/shape";
import type { ToolContext } from "#/tools/index";
import { matches, searchArg, wrapData } from "#/tools/util";

export const registerDatasourceTools = (server: McpServer, ctx: ToolContext): void => {
  server.registerTool(
    "grafana_list_datasources",
    {
      title: "Grafana: List Datasources",
      description:
        "List the datasources: uid, name, type (prometheus, loki, alertmanager, postgres…), and " +
        "which one is the default. Every query tool takes a datasource by uid or name. " +
        "Credentials and plugin settings are never returned.",
      inputSchema: z.object({
        type: z
          .string()
          .min(1)
          .optional()
          .describe('Only datasources of this plugin type, e.g. "prometheus" or "loki".'),
        search: searchArg,
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ type, search }) =>
      wrapData(ctx, async () => {
        const list = (await ctx.datasources()).filter(
          (d) => (!type || d.type === type) && matches(search, d.name, d.uid, d.type),
        );
        return { count: list.length, datasources: list.map(shapeDatasource) };
      }),
  );
};
