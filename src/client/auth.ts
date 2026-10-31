import { authMode, type Config } from "#/config";

export type Logger = {
  debug?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
};

/**
 * The headers every request carries. A service account token and a password
 * are both static, so there is nothing to refresh and a 401 is always final.
 */
export const authHeaders = (config: Config): Record<string, string> => {
  const mode = authMode(config);
  const auth: Record<string, string> =
    mode === "token"
      ? { Authorization: `Bearer ${config.token}` }
      : mode === "basic"
        ? {
            Authorization: `Basic ${Buffer.from(`${config.username}:${config.password}`).toString("base64")}`,
          }
        : {};
  return {
    ...auth,
    ...(config.orgId !== undefined ? { "X-Grafana-Org-Id": String(config.orgId) } : {}),
    // Explicit headers last, so GRAFANA_HEADERS can override anything above.
    ...config.headers,
  };
};
