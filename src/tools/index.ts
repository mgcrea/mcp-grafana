import type { McpServer } from "@modelcontextprotocol/server";

import { GrafanaApiError } from "#/client/errors";
import type { GrafanaClient } from "#/client/grafana";
import { assertOrg, fetchIdentity, type Identity } from "#/client/identity";
import { isRecord, type Datasource } from "#/client/shape";
import type { Config } from "#/config";
import { registerAlertingTools, registerAlertingWriteTools } from "#/tools/alerting";
import { registerAnnotationTools, registerAnnotationWriteTools } from "#/tools/annotations";
import { registerAuthTools } from "#/tools/auth";
import { registerDashboardTools, registerDashboardWriteTools } from "#/tools/dashboards";
import { registerDatasourceTools } from "#/tools/datasources";
import { registerQueryTools } from "#/tools/query";
import { registerRequestTools } from "#/tools/request";

export type ToolContext = {
  config: Config;
  /** Register the mutating tools too. Off by default — see GRAFANA_ALLOW_WRITES. */
  allowWrites: boolean;
  hasCredentials: boolean;
  /** GRAFANA_URL without a trailing slash, for the links every response carries. */
  baseUrl: string;
  /** Who answered, memoized after the first success. */
  identity: () => Promise<Identity>;
  /** identity(), refusing when the org is not GRAFANA_ORG_ID. Every data tool goes through it. */
  tenant: () => Promise<Identity>;
  /** The datasources, cached briefly: every query tool resolves names against them. */
  datasources: () => Promise<Datasource[]>;
  /** Seconds since the epoch; injectable so tests can pin relative times. */
  now: () => number;
};

const DATASOURCES_TTL_MS = 5 * 60 * 1000;

type FrontendDatasource = { uid: string; name: string; type: string; isDefault?: boolean };

/**
 * /api/datasources needs `datasources:read`, which a Viewer lacks on most
 * installs. The frontend settings carry the same list for anyone who can log
 * in, so a Viewer token falls back to them.
 */
const loadDatasources = async (client: GrafanaClient): Promise<Datasource[]> => {
  try {
    return await client.get<Datasource[]>("/api/datasources");
  } catch (err) {
    if (!(err instanceof GrafanaApiError) || err.status !== 403) throw err;
    const settings = await client.get<{ datasources?: Record<string, FrontendDatasource> }>(
      "/api/frontend/settings",
    );
    return Object.values(settings.datasources ?? {})
      .filter(
        (d) =>
          isRecord(d) &&
          d.uid &&
          !["grafana", "-- Mixed --", "-- Dashboard --", "__expr__"].includes(d.uid),
      )
      .map((d) => ({
        uid: d.uid,
        name: d.name,
        type: d.type,
        ...(d.isDefault ? { isDefault: true } : {}),
      }));
  }
};

export const createToolContext = (
  client: GrafanaClient,
  config: Config,
  hasCredentials: boolean,
  // Whole seconds: a fraction would only put milliseconds on every time we return.
  now: () => number = () => Math.floor(Date.now() / 1000),
): ToolContext => {
  let identity: Promise<Identity> | undefined;
  let datasources: { at: number; value: Promise<Datasource[]> } | undefined;
  const ctx: ToolContext = {
    config,
    allowWrites: config.allowWrites,
    hasCredentials,
    baseUrl: (config.url ?? "").replace(/\/+$/, ""),
    now,
    identity: () => {
      // A failure is not cached: the next call may find the VPN up.
      identity ??= fetchIdentity(client).catch((err: unknown) => {
        identity = undefined;
        throw err;
      });
      return identity;
    },
    tenant: async () => {
      const id = await ctx.identity();
      assertOrg(id, config.orgId);
      return id;
    },
    datasources: () => {
      if (!datasources || Date.now() - datasources.at > DATASOURCES_TTL_MS) {
        const value = loadDatasources(client);
        value.catch(() => {
          datasources = undefined;
        });
        datasources = { at: Date.now(), value };
      }
      return datasources.value;
    },
  };
  return ctx;
};

/**
 * Register the tools. Read tools are always registered; write tools are only
 * registered when `allowWrites` is set, so with the flag off they are not merely
 * refused — they are invisible, and cannot be called at all.
 */
export const registerTools = (server: McpServer, client: GrafanaClient, ctx: ToolContext): void => {
  // Always available: needs no credentials, so an unconfigured server can still
  // explain itself instead of closing the connection.
  registerAuthTools(server, ctx);

  if (!ctx.hasCredentials) return;

  registerDashboardTools(server, client, ctx);
  registerQueryTools(server, client, ctx);
  registerDatasourceTools(server, ctx);
  registerAlertingTools(server, client, ctx);
  registerAnnotationTools(server, client, ctx);
  // Widens to POST/PUT/PATCH/DELETE when writes are on.
  registerRequestTools(server, client, ctx);

  if (ctx.allowWrites) {
    registerDashboardWriteTools(server, client, ctx);
    registerAnnotationWriteTools(server, client, ctx);
    registerAlertingWriteTools(server, client, ctx);
  }
};
