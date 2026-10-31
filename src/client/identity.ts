// Which Grafana, which org, and as whom? The URL picks the instance, but a
// service account token picks the organization silently: it is bound to one
// org, takes no org in the request, and answers every query with plausible
// data from that org. So the org (and the account) are resolved once, shown in
// the startup banner and grafana_auth_status, stamped on every data response,
// and checked against GRAFANA_ORG_ID when that is set.

import { OrgMismatchError } from "#/client/errors";
import type { GrafanaClient } from "#/client/grafana";

export type Role = "Admin" | "Editor" | "Viewer";

export type Identity = {
  version?: string;
  org: { id: number; name: string };
  login: string;
  serviceAccount: boolean;
  /** Inferred from the permissions, which is what Grafana itself enforces. */
  role?: Role;
  /** The permissions the tools here depend on, as booleans. */
  can?: Record<string, boolean>;
};

type Org = { id: number; name: string };
type User = { login: string; uid?: string; isGrafanaAdmin?: boolean };
type Health = { version?: string };

/** The permission actions the tools rely on, under the names auth_status reports. */
const CAPABILITIES: Record<string, string> = {
  query_datasources: "datasources:query",
  write_dashboards: "dashboards:write",
  delete_dashboards: "dashboards:delete",
  write_annotations: "annotations:write",
  create_silences: "alert.silences:create",
  write_alert_rules: "alert.rules:write",
  write_datasources: "datasources:write",
};

export const inferRole = (actions: Set<string>): Role =>
  actions.has("org.users:write") || actions.has("datasources:write")
    ? "Admin"
    : actions.has("dashboards:write") || actions.has("dashboards:create")
      ? "Editor"
      : "Viewer";

export const fetchIdentity = async (client: GrafanaClient): Promise<Identity> => {
  // The org first and alone: it is the one that must succeed, and its error
  // (a rejected token) is the one worth reading.
  const org = await client.get<Org>("/api/org");
  const [user, health, perms] = await Promise.allSettled([
    client.get<User>("/api/user"),
    client.get<Health>("/api/health"),
    client.get<Record<string, unknown>>("/api/access-control/user/permissions"),
  ]);
  const u = user.status === "fulfilled" ? user.value : undefined;
  const actions = perms.status === "fulfilled" ? new Set(Object.keys(perms.value)) : undefined;
  return {
    ...(health.status === "fulfilled" && health.value.version
      ? { version: health.value.version }
      : {}),
    org: { id: org.id, name: org.name },
    login: u?.login ?? "?",
    serviceAccount: u?.uid?.startsWith("service-account:") ?? false,
    ...(actions
      ? {
          role: inferRole(actions),
          can: Object.fromEntries(
            Object.entries(CAPABILITIES).map(([name, action]) => [name, actions.has(action)]),
          ),
        }
      : {}),
  };
};

/** Refuse when the credential reads another org than the one configured. */
export const assertOrg = (identity: Identity, expected: number | undefined): void => {
  if (expected === undefined || identity.org.id === expected) return;
  throw new OrgMismatchError(
    `GRAFANA_ORG_ID is ${expected}, but this credential reads org ${identity.org.id} ` +
      `("${identity.org.name}"). Refusing to answer from the wrong organization: use a token ` +
      `created in org ${expected}, or correct GRAFANA_ORG_ID.`,
  );
};
