#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { ZodError } from "zod";

import { BUILD_INFO } from "#/build-info";
import { authMode, isConfigured, loadConfig, setupInstructions } from "#/config";
import { createServer } from "#/server";
import { describeError } from "#/tools/util";

// Everything goes to stderr: stdout is the MCP protocol channel, and a stray
// log line there corrupts the stream.
const stderrLogger = {
  debug: (...args: unknown[]) => {
    if (process.env.GRAFANA_DEBUG) console.error("[grafana-mcp]", ...args);
  },
  warn: (...args: unknown[]) => console.error("[grafana-mcp]", ...args),
  error: (...args: unknown[]) => console.error("[grafana-mcp]", ...args),
};

/** Show a config mistake as its field messages, not 40 frames of zod internals. */
const describeFatal = (err: unknown): string => {
  if (err instanceof ZodError) {
    return err.issues
      .map((issue) => {
        const path = issue.path.join(".");
        return path ? `${path}: ${issue.message}` : issue.message;
      })
      .join("\n");
  }
  return err instanceof Error ? err.message : String(err);
};

const main = async (): Promise<void> => {
  stderrLogger.warn(
    `${BUILD_INFO.name}@${BUILD_INFO.version} (git ${BUILD_INFO.gitCommit} ${BUILD_INFO.gitCommitDate}, node ${process.version})`,
  );
  const config = loadConfig();
  const { server, ctx } = createServer({ config, logger: stderrLogger });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  stderrLogger.warn(
    `grafana-mcp connected (url=${config.url ?? "MISSING"}, auth=${authMode(config)}, ` +
      `writes=${config.allowWrites ? "ENABLED" : "disabled"})`,
  );
  for (const line of setupInstructions(config)) stderrLogger.warn(line);
  for (const line of config.warnings ?? []) stderrLogger.warn(line);

  // Which org this credential reads, after connecting so a slow Grafana never
  // delays the handshake. A service account token picks its org silently, so
  // this line scrolling past is the cheapest chance to notice the wrong one.
  if (isConfigured(config)) {
    ctx
      .identity()
      .then((id) => {
        const mismatch =
          config.orgId !== undefined && config.orgId !== id.org.id
            ? ` — NOT GRAFANA_ORG_ID=${config.orgId}, data tools will refuse`
            : "";
        stderrLogger.warn(
          `grafana ${id.version ?? "?"}, org ${id.org.id} "${id.org.name}"${mismatch}, as ` +
            `${id.serviceAccount ? "service account " : ""}${id.login}${id.role ? ` (${id.role})` : ""}`,
        );
      })
      .catch((err: unknown) => {
        const { error, remedy } = describeError(err);
        stderrLogger.warn(`grafana unreachable: ${error}${remedy ? ` — ${String(remedy)}` : ""}`);
      });
  }

  const shutdown = (signal: string): void => {
    stderrLogger.warn(`received ${signal}, shutting down`);
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
};

main().catch((err: unknown) => {
  console.error(`[grafana-mcp] fatal: ${describeFatal(err)}`);
  process.exit(1);
});
