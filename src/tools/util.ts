import { z } from "zod";

import { ArgError, GrafanaApiError, OrgMismatchError, WritesDisabledError } from "#/client/errors";
import { TimeArgError } from "#/client/time";
import type { ToolContext } from "#/tools/index";

export type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

/** Compact, not pretty-printed: indentation adds 19-41% to every row and no model needs it. */
export const ok = (data: unknown): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(data ?? { ok: true }) }],
});

/**
 * `extra` is spread at the top level, so a `remedy` lands beside the error
 * rather than inside the upstream envelope, where it gets skimmed past.
 */
export const fail = (message: string, extra?: Record<string, unknown>): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify({ error: message, ...extra }) }],
  isError: true,
});

/** A thrown value as `{error, remedy?, status?, details?}`, for a tool error or a status field. */
export const describeError = (err: unknown): { error: string } & Record<string, unknown> => {
  if (err instanceof GrafanaApiError) {
    return {
      error: err.message,
      ...(err.remedy ? { remedy: err.remedy } : {}),
      status: err.status,
      ...(err.details !== undefined ? { details: err.details } : {}),
    };
  }
  if (
    err instanceof WritesDisabledError ||
    err instanceof TimeArgError ||
    err instanceof ArgError ||
    err instanceof OrgMismatchError
  ) {
    return { error: err.message };
  }
  if (err instanceof Error) return { error: err.message };
  return { error: "Unknown error", details: err };
};

/** Render a thrown value as a tool error, preserving upstream detail. */
export const toFailure = (err: unknown): ToolResult => {
  const { error, ...extra } = describeError(err);
  return fail(error, extra);
};

/** Run a tool body, JSON-formatting the result and turning errors into a tool error. */
export const wrap = async <T>(fn: () => Promise<T>): Promise<ToolResult> => {
  try {
    return ok(await fn());
  } catch (err) {
    return toFailure(err);
  }
};

/**
 * wrap() for a tool that reads data: checks the org first (GRAFANA_ORG_ID)
 * and stamps the answer with it, so the org a number came from is never more
 * than one field away.
 */
export const wrapData = async (
  ctx: ToolContext,
  fn: () => Promise<Record<string, unknown>>,
): Promise<ToolResult> =>
  wrap(async () => {
    const id = await ctx.tenant();
    return { org: id.org.name, ...(await fn()) };
  });

/** Drop undefined values so we never send `{"start": undefined}` upstream. */
export const compact = <T extends Record<string, unknown>>(obj: T): Partial<T> =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;

/** Case-insensitive substring match, the filter every list tool offers. */
export const matches = (
  needle: string | undefined,
  ...haystack: (string | undefined)[]
): boolean => {
  if (!needle) return true;
  const n = needle.toLowerCase();
  return haystack.some((h) => h?.toLowerCase().includes(n));
};

/** Cut a list at `limit`, saying so. */
export const cut = <T>(
  items: T[],
  limit: number,
): { total: number; truncated?: true; items: T[] } => ({
  total: items.length,
  ...(items.length > limit ? { truncated: true as const } : {}),
  items: items.slice(0, limit),
});

// ── Arg atoms ───────────────────────────────────────────────────────────────

const TIME_FORMS =
  "now, now-1h, -30m, an RFC3339 timestamp (2026-01-31T12:00:00Z) or unix seconds/ms";

export const timeArg = (what: string, fallback?: string) =>
  z
    .string()
    .optional()
    .describe(`${what}: ${TIME_FORMS}.${fallback ? ` Defaults to ${fallback}.` : ""}`);

export const datasourceArg = (what: string) =>
  z
    .string()
    .min(1)
    .optional()
    .describe(
      `Datasource uid or name, e.g. "prometheus" or "Loki". Defaults to ${what}. ` +
        "grafana_list_datasources lists them.",
    );

export const precisionArg = z
  .number()
  .int()
  .min(0)
  .max(17)
  .default(4)
  .describe(
    "Significant digits to round fractional values to (whole numbers are never rounded). " +
      "Defaults to 4; 0 returns the exact value.",
  );

export const viewArg = z
  .enum(["values", "stats"])
  .default("values")
  .describe(
    "For time series. values: stats (min/max/avg/last) plus one value per step on a shared " +
      "grid given by start and step, null where there was no sample. stats: the stats only, " +
      "about a tenth of the size — use it to survey many series before reading a few.",
  );

export const sortArg = z
  .enum(["labels", "max", "avg", "last"])
  .default("labels")
  .describe(
    "Order of time series, applied before `limit` cuts: labels keeps the datasource's order; " +
      "max/avg/last rank highest first, so a cut keeps the biggest.",
  );

export const pointsArg = z
  .number()
  .int()
  .min(2)
  .max(1000)
  .default(60)
  .describe(
    "Target points per series (2-1000), from which the step is picked. Defaults to 60; a " +
      "dashboard in a browser asks for ~1000, which is rarely worth the tokens.",
  );

export const maxLineCharsArg = z
  .number()
  .int()
  .min(50)
  .max(20_000)
  .default(1000)
  .describe("Cut each log line at this many characters (50-20000). Defaults to 1000.");

export const searchArg = z
  .string()
  .min(1)
  .optional()
  .describe("Case-insensitive substring to filter by, e.g. `nginx`.");

export const uidArg = (what: string) =>
  z
    .string()
    .min(1)
    .describe(
      `The ${what} uid, e.g. "alertmanager-overview" (from grafana_search or a /d/<uid>/ URL).`,
    );

/** Destructive tools require this, so an agent can never mutate something in passing. */
export const confirmArg = (what: string) =>
  z.literal(true).describe(`Must be true. Explicit acknowledgement that this ${what}.`);
