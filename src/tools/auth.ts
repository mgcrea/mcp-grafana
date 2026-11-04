import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { authMode, setupInstructions } from "#/config";
import type { ToolContext } from "#/tools/index";
import { describeError, wrap } from "#/tools/util";

/**
 * Registered first and unconditionally, so an unconfigured server is still a
 * useful one rather than a connection that closes.
 */
export const registerAuthTools = (server: McpServer, ctx: ToolContext): void => {
  server.registerTool(
    "grafana_auth_status",
    {
      title: "Grafana: Auth Status",
      description:
        "Report which Grafana and which organization this server reads, as whom, and what that " +
        "credential may do: the URL, Grafana version, org id and name, the login (a service " +
        "account or a user), its effective role and permissions, and whether write tools are " +
        "registered. When the server is not configured, says exactly what to set. Call this " +
        "first when a tool you expected is missing, and before trusting data from an instance " +
        "you have not checked: a service account token picks its org silently.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () =>
      wrap(async () => {
        const { config } = ctx;
        const base = {
          configured: ctx.hasCredentials,
          ...(config.url ? { url: config.url } : {}),
          auth: authMode(config),
          ...(config.orgId !== undefined ? { expectedOrgId: config.orgId } : {}),
          // Names only: a header is as likely as not to carry a secret.
          ...(Object.keys(config.headers).length ? { headers: Object.keys(config.headers) } : {}),
          writes: ctx.allowWrites ? "enabled" : "disabled",
          ...(config.warnings?.length ? { warnings: config.warnings } : {}),
        };
        if (!ctx.hasCredentials) return { ...base, setup: setupInstructions(config) };
        try {
          const id = await ctx.identity();
          const orgMatches = config.orgId === undefined || config.orgId === id.org.id;
          return {
            ...base,
            reachable: true,
            ...(orgMatches
              ? {}
              : {
                  orgMismatch:
                    `This credential reads org ${id.org.id} ("${id.org.name}"), not ` +
                    `GRAFANA_ORG_ID=${config.orgId}. Every data tool refuses until that is fixed.`,
                }),
            grafana: id,
          };
        } catch (err) {
          // Unreachable is an answer, not a failure of this tool.
          return { ...base, reachable: false, ...describeError(err) };
        }
      }),
  );
};
