import { McpServer } from "@modelcontextprotocol/server";

import { BUILD_INFO } from "#/build-info";
import { authHeaders, type Logger } from "#/client/auth";
import { GrafanaClient } from "#/client/grafana";
import { isConfigured, type Config } from "#/config";
import { createToolContext, registerTools, type ToolContext } from "#/tools/index";

export const SERVER_NAME = BUILD_INFO.name;
export const SERVER_VERSION = BUILD_INFO.version;
export const USER_AGENT = `mcp-grafana-js/${BUILD_INFO.version}`;

export type CreateServerOptions = {
  config: Config;
  fetch?: typeof fetch;
  logger?: Logger;
  /** Seconds since the epoch, for relative times; injectable for tests. */
  now?: () => number;
};

export type CreatedServer = {
  server: McpServer;
  client: GrafanaClient;
  ctx: ToolContext;
};

export const createServer = (opts: CreateServerOptions): CreatedServer => {
  const { config } = opts;
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  const client = new GrafanaClient({
    // Never fetched while unconfigured: no data tool is registered then.
    baseUrl: config.url ?? "http://unconfigured.invalid",
    headers: authHeaders(config),
    timeoutSeconds: config.timeoutSeconds,
    maxRetries: config.maxRetries,
    userAgent: USER_AGENT,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.logger ? { logger: opts.logger } : {}),
  });

  const ctx = createToolContext(client, config, isConfigured(config), opts.now);
  registerTools(server, client, ctx);

  return { server, client, ctx };
};
