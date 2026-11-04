import { z } from "zod";

const DEFAULT_TIMEOUT_SECONDS = 30;
const DEFAULT_MAX_RETRIES = 2;

const ConfigSchema = z
  .object({
    /**
     * The Grafana root URL, including any sub-path Grafana is served under
     * (`root_url` with `serve_from_sub_path`), e.g. `https://host/grafana`.
     * API paths are appended to it.
     */
    url: z.url().optional(),
    /** A service account token (`glsa_…`), or a legacy API key. */
    token: z.string().min(1).optional(),
    username: z.string().min(1).optional(),
    password: z.string().min(1).optional(),
    /**
     * The organization this server must be reading. Sent as `X-Grafana-Org-Id`,
     * which is what selects the org for a basic-auth user who belongs to
     * several; a service account token is bound to one org already, and is
     * checked against this instead of silently answering from another.
     */
    orgId: z.number().int().positive().optional(),
    /** Extra request headers, e.g. a Cloudflare Access service token. */
    headers: z.record(z.string(), z.string()).default({}),
    allowWrites: z.boolean().default(false),
    /** Seconds. Bounds every HTTP request, queries included. */
    timeoutSeconds: z.number().positive().max(600).default(DEFAULT_TIMEOUT_SECONDS),
    maxRetries: z.number().int().nonnegative().max(10).default(DEFAULT_MAX_RETRIES),
    /**
     * Problems found while reading the environment. Deliberately data, not a
     * thrown error: an MCP server that exits on startup shows up in the client
     * as a bare "Connection closed", with stderr swallowed, so the one message
     * that would have explained the problem never reaches anyone. These are
     * reported through grafana_auth_status instead.
     */
    problems: z.array(z.string()).default([]),
    /**
     * Settings that could not be read and fell back to their default. Unlike
     * `problems` they leave the server configured: a typo in a timeout is not
     * worth losing every data tool over, but it is worth saying.
     */
    warnings: z.array(z.string()).optional(),
  })
  .strict();

export type Config = z.infer<typeof ConfigSchema>;

export type AuthMode = "token" | "basic" | "none";

const parseBool = (value: string | undefined): boolean | undefined => {
  const t = trimmed(value);
  if (t === undefined) return undefined;
  return ["1", "true", "yes", "on"].includes(t.toLowerCase());
};

const parseNumber = (value: string | undefined): number | undefined => {
  const t = trimmed(value);
  if (t === undefined) return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
};

/** Maps "" to undefined, so an empty env var means "unset" rather than "empty". */
const trimmed = (value: string | undefined): string | undefined => {
  const t = value?.trim();
  return t ? t : undefined;
};

const parseHeaders = (
  value: string | undefined,
  problems: string[],
): Record<string, string> | undefined => {
  const t = trimmed(value);
  if (t === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(t);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      Object.values(parsed).every((v) => typeof v === "string")
    ) {
      return parsed as Record<string, string>;
    }
  } catch {
    // Reported below.
  }
  problems.push(
    'GRAFANA_HEADERS must be a JSON object of string values, e.g. {"CF-Access-Client-Id":"…"}.',
  );
  return undefined;
};

/**
 * Environment only: the server persists nothing of its own, so there is no
 * config file to merge with. The names match Grafana's own mcp-grafana
 * (`GRAFANA_URL`, `GRAFANA_SERVICE_ACCOUNT_TOKEN`, `GRAFANA_API_KEY`,
 * `GRAFANA_USERNAME`/`PASSWORD`, `GRAFANA_ORG_ID`), so swapping is a one-line
 * change in an .mcp.json.
 */
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Config => {
  const problems: string[] = [];

  let url = trimmed(env.GRAFANA_URL);
  if (url !== undefined) {
    try {
      const parsed = new URL(url);
      if (parsed.username || parsed.password) {
        // Credentials in the URL would be printed by every log line and error
        // message that names the URL. Move them where they are never echoed.
        problems.push(
          "GRAFANA_URL contains credentials. Move them to GRAFANA_USERNAME and " +
            "GRAFANA_PASSWORD, which are never echoed back.",
        );
        url = undefined;
      } else if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        problems.push(`GRAFANA_URL must be http(s), got ${parsed.protocol}`);
        url = undefined;
      }
    } catch {
      problems.push("GRAFANA_URL is not a valid URL, e.g. https://grafana.example.com");
      url = undefined;
    }
  }

  const serviceAccountToken = trimmed(env.GRAFANA_SERVICE_ACCOUNT_TOKEN);
  const apiKey = trimmed(env.GRAFANA_API_KEY);
  if (serviceAccountToken && apiKey && serviceAccountToken !== apiKey) {
    problems.push(
      "GRAFANA_SERVICE_ACCOUNT_TOKEN and GRAFANA_API_KEY are both set to different values; keep only one.",
    );
  }
  const token = serviceAccountToken ?? apiKey;
  const username = trimmed(env.GRAFANA_USERNAME);
  const password = trimmed(env.GRAFANA_PASSWORD);
  if ((username === undefined) !== (password === undefined)) {
    problems.push("Set both GRAFANA_USERNAME and GRAFANA_PASSWORD for basic auth, or neither.");
  }
  if (token !== undefined && (username !== undefined || password !== undefined)) {
    // Not guessed: whichever one won, half the configuration would be silently ignored.
    problems.push(
      "GRAFANA_SERVICE_ACCOUNT_TOKEN and GRAFANA_USERNAME/PASSWORD are both set; keep only one.",
    );
  }

  const rawOrg = trimmed(env.GRAFANA_ORG_ID);
  const orgId = parseNumber(rawOrg);
  if (rawOrg !== undefined && (orgId === undefined || !Number.isInteger(orgId) || orgId < 1)) {
    problems.push(
      `GRAFANA_ORG_ID must be a positive integer (the org's numeric id), got "${rawOrg}".`,
    );
  }

  const warnings: string[] = [];
  const rawTimeout = trimmed(env.GRAFANA_TIMEOUT);
  const timeout = parseNumber(rawTimeout);
  const timeoutOk = timeout !== undefined && timeout > 0 && timeout <= 600;
  if (rawTimeout !== undefined && !timeoutOk) {
    warnings.push(
      `GRAFANA_TIMEOUT must be a number of seconds above 0 and at most 600, got "${rawTimeout}"; ` +
        `using ${DEFAULT_TIMEOUT_SECONDS}.`,
    );
  }
  const rawRetries = trimmed(env.GRAFANA_MAX_RETRIES);
  const retries = parseNumber(rawRetries);
  const retriesOk =
    retries !== undefined && Number.isInteger(retries) && retries >= 0 && retries <= 10;
  if (rawRetries !== undefined && !retriesOk) {
    warnings.push(
      `GRAFANA_MAX_RETRIES must be a whole number from 0 to 10, got "${rawRetries}"; ` +
        `using ${DEFAULT_MAX_RETRIES}.`,
    );
  }

  return ConfigSchema.parse({
    url,
    token,
    username,
    password,
    orgId: orgId !== undefined && Number.isInteger(orgId) && orgId >= 1 ? orgId : undefined,
    headers: parseHeaders(env.GRAFANA_HEADERS, problems),
    allowWrites: parseBool(env.GRAFANA_ALLOW_WRITES),
    timeoutSeconds: timeoutOk ? timeout : undefined,
    maxRetries: retriesOk ? retries : undefined,
    problems,
    ...(warnings.length ? { warnings } : {}),
  });
};

export const authMode = (config: Config): AuthMode =>
  config.token ? "token" : config.username && config.password ? "basic" : "none";

/**
 * A URL, a credential and no contradictions. Anonymous Grafana exists but is
 * rare, and a URL with no credential is far more often a half-finished setup.
 */
export const isConfigured = (config: Config): boolean =>
  Boolean(config.url) && authMode(config) !== "none" && config.problems.length === 0;

/** Returned by grafana_auth_status and printed to stderr at startup. */
export const setupInstructions = (config: Config): string[] => {
  const out = [...config.problems];
  if (!config.url && !config.problems.some((p) => p.startsWith("GRAFANA_URL"))) {
    out.push("Set GRAFANA_URL to the Grafana root URL, e.g. https://grafana.example.com.");
  }
  if (authMode(config) === "none" && !config.problems.some((p) => p.includes("USERNAME"))) {
    out.push(
      "Set GRAFANA_SERVICE_ACCOUNT_TOKEN to a service account token (Administration → Users and " +
        "access → Service accounts → Add service account → Add token; it starts with glsa_). A " +
        "Viewer role is enough for every read tool; writes need Editor. Basic auth " +
        "(GRAFANA_USERNAME + GRAFANA_PASSWORD) also works.",
    );
  }
  if (out.length) out.push("Then restart the server.");
  return out;
};
