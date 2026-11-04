export class GrafanaApiError extends Error {
  // `string`, not the literal, so a subclass can override it.
  override readonly name: string = "GrafanaApiError";
  /** HTTP status, or 0 when no response arrived at all (DNS, TLS, timeout). */
  readonly status: number;
  /** Grafana's machine-readable id from the error envelope, e.g. `api-key.invalid`. */
  readonly messageId: string | undefined;
  /**
   * What to do about it, kept separate from `message`: the message says what
   * happened, the remedy is the half a model should act on, and fail() lifts it
   * to a top-level field so it is not buried inside the upstream envelope.
   */
  readonly remedy: string | undefined;
  readonly details: unknown;

  constructor(
    message: string,
    opts: { status: number; messageId?: string; remedy?: string; details?: unknown },
  ) {
    super(message);
    this.status = opts.status;
    this.messageId = opts.messageId;
    this.remedy = opts.remedy;
    this.details = opts.details;
  }
}

/**
 * Meant for a write path reached while GRAFANA_ALLOW_WRITES is off.
 *
 * @deprecated Never thrown. Writes are gated by not registering the write
 * tools at all, so no write path is reachable with the flag off. Kept only
 * because the package exports it; it goes at the next major.
 */
export class WritesDisabledError extends Error {
  override readonly name = "WritesDisabledError";

  constructor(what: string) {
    super(
      `${what} is a write operation, but writes are disabled. ` +
        `Set GRAFANA_ALLOW_WRITES=1 to enable mutating tools.`,
    );
  }
}

/**
 * The credential reads a different organization than GRAFANA_ORG_ID names.
 * Every data tool refuses rather than answer with plausible data from the
 * wrong org.
 */
export class OrgMismatchError extends Error {
  override readonly name = "OrgMismatchError";
}

/** An argument that is well-formed for zod but makes no sense for Grafana. */
export class ArgError extends Error {
  override readonly name = "ArgError";
}
