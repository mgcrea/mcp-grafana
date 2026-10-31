import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { ArgError } from "#/client/errors";
import type { GrafanaClient } from "#/client/grafana";
import type { ToolContext } from "#/tools/index";
import { wrapData } from "#/tools/util";

/** `/api/` and `/apis/` (the Kubernetes-style resource API of Grafana 12+), nothing else. */
const PATH_RE = /^\/apis?\/[A-Za-z0-9_\-./%:~]+$/;

const EXAMPLES =
  "/api/v1/provisioning/alert-rules/<uid>, /api/v1/provisioning/contact-points, " +
  "/api/v1/provisioning/policies, /api/folders, /api/library-elements, /api/teams/search, " +
  "/api/org/users, /api/dashboards/uid/<uid>/versions, " +
  "/apis/dashboard.grafana.app/v2beta1/namespaces/default/dashboards/<uid>";

const pathArg = z
  .string()
  .regex(PATH_RE, "The path must start with /api/ or /apis/ and contain no query string.")
  .refine((p) => !p.includes(".."), "The path must not contain `..`.")
  .describe('API path, starting with /api/ or /apis/, e.g. "/api/v1/provisioning/contact-points".');

const paramsArg = z
  .record(z.string(), z.union([z.string(), z.array(z.string())]))
  .default({})
  .describe('Query parameters. A repeated parameter is an array: {"tag": ["a", "b"]}.');

const maxCharsArg = z
  .number()
  .int()
  .min(100)
  .max(200_000)
  .default(20_000)
  .describe("Cut the serialized answer at this many characters (100-200000). Defaults to 20000.");

const truncate = (data: unknown, maxChars: number): Record<string, unknown> => {
  const text = JSON.stringify(data);
  if (text === undefined || text.length <= maxChars) return { data };
  return {
    truncated: true,
    chars: text.length,
    note: `Showing the first ${maxChars} of ${text.length} characters of the JSON; narrow the request with params.`,
    data: text.slice(0, maxChars),
  };
};

/**
 * One tool, two shapes: GET-only when writes are off, and any method when they
 * are on. The non-GET methods are not merely refused with writes off — the
 * schema has no `method` to ask for them with.
 */
export const registerRequestTools = (
  server: McpServer,
  client: GrafanaClient,
  ctx: ToolContext,
): void => {
  if (!ctx.allowWrites) {
    server.registerTool(
      "grafana_request",
      {
        title: "Grafana: Request",
        description:
          `Escape hatch: GET any Grafana HTTP API endpoint the other tools do not wrap — ${EXAMPLES}. ` +
          "The answer is the raw JSON, unshaped, cut at max_chars. Read-only: only GET is ever " +
          "sent. Prefer the named tools, which shape their output.",
        inputSchema: z.object({ path: pathArg, params: paramsArg, max_chars: maxCharsArg }),
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async ({ path, params, max_chars }) =>
        wrapData(ctx, async () => truncate(await client.get(path, params), max_chars)),
    );
    return;
  }

  server.registerTool(
    "grafana_request",
    {
      title: "Grafana: Request",
      description:
        `Escape hatch: call any Grafana HTTP API endpoint the other tools do not wrap — ${EXAMPLES}. ` +
        "GET reads; POST/PUT/PATCH/DELETE change Grafana (alert rules, contact points, " +
        "notification policies, folders, teams, users) and require confirm: true. The answer " +
        "is the raw JSON, unshaped, cut at max_chars. Prefer the named tools where one exists.",
      inputSchema: z.object({
        method: z
          .enum(["GET", "POST", "PUT", "PATCH", "DELETE"])
          .default("GET")
          .describe("HTTP method. Defaults to GET; anything else changes Grafana."),
        path: pathArg,
        params: paramsArg,
        body: z
          .unknown()
          .optional()
          .describe(
            'JSON body for POST/PUT/PATCH, e.g. {"title": "Payments"} for POST /api/folders.',
          ),
        confirm: z
          .boolean()
          .optional()
          .describe(
            "Must be true for any method but GET: explicit acknowledgement that this changes Grafana.",
          ),
        max_chars: maxCharsArg,
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ method, path, params, body, confirm, max_chars }) =>
      wrapData(ctx, async () => {
        if (method !== "GET" && confirm !== true) {
          throw new ArgError(`${method} changes Grafana; pass confirm: true to send it.`);
        }
        const res = await client.request(method, path, {
          params,
          ...(body !== undefined ? { body } : {}),
        });
        return { method, ...truncate(res, max_chars) };
      }),
  );
};
