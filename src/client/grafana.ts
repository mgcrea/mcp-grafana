// The Grafana HTTP API (https://grafana.com/docs/grafana/latest/developers/http_api/).
//
// There is no common success envelope: each endpoint answers its own JSON.
// Errors are `{message, messageId?, statusCode?, traceID?}`, except where a
// proxied backend answers in its own format:
//
// - `/api/ds/query` answers 400 when ANY query failed, with the per-query
//   error inside `results.<refId>.error` and the others' frames beside it. So
//   that endpoint is read with `partial: true`, which returns the body instead
//   of throwing whenever it has `results`.
// - `/api/datasources/uid/<uid>/resources/...` and `/api/prometheus/...` pass
//   the backend's answer through: Prometheus and Loki's `{status, data}`
//   envelope, unwrapped by `unwrapProm()`.
// - `/api/alertmanager/<uid>/api/v2/...` is the Alertmanager v2 API verbatim.

import type { Logger } from "#/client/auth";
import { GrafanaApiError } from "#/client/errors";

/** Repeated keys are arrays; undefined values are dropped. */
export type Params = Record<string, string | number | boolean | string[] | undefined>;

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export const backoffMs = (attempt: number): number => Math.min(500 * 2 ** attempt, 4000);

export const retryAfterMs = (res: Response): number | undefined => {
  const header = res.headers.get("Retry-After");
  if (header === null) return undefined;
  const seconds = Number(header);
  return Number.isFinite(seconds) ? Math.min(Math.max(seconds, 0), 30) * 1000 : undefined;
};

export const encodeParams = (params: Params = {}): URLSearchParams => {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue;
    for (const item of Array.isArray(v) ? v : [v]) search.append(k, String(item));
  }
  return search;
};

type ErrorEnvelope = {
  message?: string;
  messageId?: string;
  // Prometheus/Loki through a resource or ruler proxy.
  status?: string;
  error?: string;
  errorType?: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isHtml = (value: unknown): boolean => typeof value === "string" && /^\s*</.test(value);

/** What to do about a failed request — the half of an error a model acts on. */
export const remedyFor = (
  status: number,
  messageId?: string,
  message?: string,
): string | undefined => {
  if (status === 401) {
    return (
      "The credential was rejected. Check GRAFANA_SERVICE_ACCOUNT_TOKEN (a service account " +
      "token starts with glsa_; it may have expired or been revoked) or GRAFANA_USERNAME / " +
      "GRAFANA_PASSWORD, and that it belongs to the Grafana at GRAFANA_URL."
    );
  }
  if (status === 403) {
    return (
      "Authenticated, but this credential's role does not allow it. Reads need Viewer, " +
      "dashboard and annotation writes need Editor, datasource and alerting changes usually " +
      "need Admin. grafana_auth_status lists what the credential can do."
    );
  }
  if (
    status === 412 ||
    messageId === "dashboards.versionMismatch" ||
    /version-mismatch/.test(message ?? "")
  ) {
    return (
      "The dashboard changed since it was read. Fetch it again with grafana_get_dashboard " +
      "view=full, reapply the edit to that version, and save with its `version`."
    );
  }
  if (/provisioned/i.test(message ?? "")) {
    return (
      "This dashboard is provisioned (from a file, a Git sync or an operator), and its source " +
      "would overwrite any API edit on the next sync. Change the source instead, or save a copy " +
      "without uid and id."
    );
  }
  if (status === 429) return "Rate limited. Wait a moment before calling again.";
  if (status === 404) {
    return /data ?source/i.test(message ?? "")
      ? "No datasource with that uid. grafana_list_datasources lists them."
      : "Not found. Check the uid (grafana_search finds dashboards and folders).";
  }
  return undefined;
};

const retryable = (status: number): boolean =>
  status === 429 || status === 502 || status === 503 || status === 504;

export type RequestOptions = {
  params?: Params;
  body?: unknown;
  /**
   * Return the body instead of throwing when it carries `results`, for
   * /api/ds/query, whose 400 means "at least one query failed".
   */
  partial?: boolean;
  /**
   * Safe to send twice. GETs always are; a POST is only marked so when it
   * reads (a query), because retrying a create after a proxy 502 can create
   * the thing twice.
   */
  idempotent?: boolean;
};

export type GrafanaClientOptions = {
  baseUrl: string;
  headers: Record<string, string>;
  timeoutSeconds: number;
  maxRetries: number;
  userAgent: string;
  fetch?: typeof fetch;
  logger?: Logger;
};

export class GrafanaClient {
  readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly timeoutSeconds: number;
  private readonly maxRetries: number;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof fetch;
  private readonly logger: Logger | undefined;

  constructor(opts: GrafanaClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.headers = opts.headers;
    this.timeoutSeconds = opts.timeoutSeconds;
    this.maxRetries = opts.maxRetries;
    this.userAgent = opts.userAgent;
    this.fetchImpl = opts.fetch ?? fetch;
    this.logger = opts.logger;
  }

  async get<T = unknown>(path: string, params?: Params): Promise<T> {
    return this.request<T>("GET", path, { params });
  }

  async request<T = unknown>(method: Method, path: string, opts: RequestOptions = {}): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    url.search = encodeParams(opts.params).toString();
    const body = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const idempotent = method === "GET" || opts.idempotent === true;

    let attempt = 0;
    for (;;) {
      this.logger?.debug?.(`${method} ${url.pathname} (attempt ${attempt + 1})`);
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers: {
            "User-Agent": this.userAgent,
            Accept: "application/json",
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
            ...this.headers,
          },
          ...(body !== undefined ? { body } : {}),
          signal: AbortSignal.timeout(this.timeoutSeconds * 1000),
        });
      } catch (err) {
        throw networkError(method, path, err);
      }

      const text = await res.text();
      let parsed: unknown = undefined;
      if (text) {
        // A proxy's 502 page is HTML; parsing it must not hide the status.
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text.slice(0, 500);
        }
      }

      if (!res.ok && idempotent && retryable(res.status) && attempt < this.maxRetries) {
        const delay = retryAfterMs(res) ?? backoffMs(attempt);
        this.logger?.warn?.(`HTTP ${res.status} on ${path} — retrying in ${delay}ms`);
        await new Promise((r) => setTimeout(r, delay));
        attempt += 1;
        continue;
      }

      if (opts.partial && isRecord(parsed) && isRecord(parsed.results)) return parsed as T;

      const envelope = isRecord(parsed) ? (parsed as ErrorEnvelope) : undefined;
      if (!res.ok || envelope?.status === "error") {
        const upstream = (envelope?.message ?? envelope?.error)?.trim();
        const message = upstream
          ? `${upstream}${envelope?.errorType ? ` (${envelope.errorType})` : ""}`
          : typeof parsed === "string" && parsed.trim() && !isHtml(parsed)
            ? `${parsed.trim()} (HTTP ${res.status})`
            : `${method} ${path} failed: HTTP ${res.status} ${res.statusText}`.trim();
        const remedy = remedyFor(res.status, envelope?.messageId, upstream);
        throw new GrafanaApiError(message, {
          status: res.status,
          ...(envelope?.messageId ? { messageId: envelope.messageId } : {}),
          ...(remedy ? { remedy } : {}),
          // The envelope's own fields are already in the message, a plain-text
          // body is too, and a proxy's HTML error page says nothing the status
          // does not.
          ...(envelope || parsed === undefined || typeof parsed === "string"
            ? {}
            : { details: parsed }),
        });
      }
      return parsed as T;
    }
  }
}

/** A Prometheus/Loki `{status: "success", data}` envelope, passed through by a Grafana proxy. */
export const unwrapProm = <T>(body: unknown): T =>
  (isRecord(body) && "data" in body ? body.data : body) as T;

const networkError = (method: string, path: string, err: unknown): GrafanaApiError => {
  const timedOut =
    err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
  // fetch() hides the real reason (ENOTFOUND, ECONNREFUSED, a TLS failure) in `cause`.
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : undefined;
  const reason = timedOut
    ? "timed out"
    : (cause ?? (err instanceof Error ? err.message : String(err)));
  return new GrafanaApiError(`${method} ${path} failed: ${reason}`, {
    status: 0,
    remedy: timedOut
      ? "No answer before GRAFANA_TIMEOUT. Narrow the query or the time range, or raise GRAFANA_TIMEOUT."
      : "Grafana could not be reached. Check GRAFANA_URL, DNS and VPN; a self-signed " +
        "certificate needs NODE_EXTRA_CA_CERTS.",
  });
};
