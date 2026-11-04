import { describe, expect, it } from "vitest";

import {
  BASE_ENV,
  connect,
  IDENTITY_ROUTES,
  jsonResponse,
  NOW,
  promEnvelope,
  routes,
} from "#test/helpers";

const READ_TOOLS = [
  "grafana_auth_status",
  "grafana_get_dashboard",
  "grafana_list_alert_rules",
  "grafana_list_alerts",
  "grafana_list_annotations",
  "grafana_list_datasources",
  "grafana_list_labels",
  "grafana_list_silences",
  "grafana_query",
  "grafana_query_loki",
  "grafana_query_prometheus",
  "grafana_request",
  "grafana_run_panel_query",
  "grafana_search",
];
const WRITE_TOOLS = [
  "grafana_create_annotation",
  "grafana_create_silence",
  "grafana_delete_dashboard",
  "grafana_expire_silence",
  "grafana_save_dashboard",
];
const DESTRUCTIVE = ["grafana_delete_dashboard", "grafana_expire_silence"];

const WRITES_ENV = { ...BASE_ENV, GRAFANA_ALLOW_WRITES: "1" };

const allTools = async () => (await (await connect(WRITES_ENV)).client.listTools()).tools;

/** A Prometheus range answer as Grafana frames it: one frame per series. */
const seriesFrame = (
  labels: Record<string, string>,
  times: number[],
  values: (number | null)[],
) => ({
  schema: {
    refId: "A",
    meta: { type: "timeseries-multi", custom: { resultType: "matrix" } },
    fields: [
      { name: "Time", type: "time", config: { interval: 60_000 } },
      { name: "Value", type: "number", labels, config: { displayNameFromDS: "x" } },
    ],
  },
  data: { values: [times, values] },
});

const T0 = (NOW - 180) * 1000;

describe("with no credentials configured", () => {
  // The regression that produces "MCP error -32000: Connection closed": a server
  // that exits on startup takes the credential-free tools with it and leaves no
  // way to discover what to configure.
  it("still connects, and serves the tools that need no credentials", async () => {
    expect(await (await connect({})).toolNames()).toEqual(["grafana_auth_status"]);
  });

  it("answers grafana_auth_status as a setup guide", async () => {
    const res = await (await connect({})).call("grafana_auth_status");
    expect(res.configured).toBe(false);
    const setup = (res.setup as string[]).join(" ");
    expect(setup).toContain("GRAFANA_URL");
    expect(setup).toContain("GRAFANA_SERVICE_ACCOUNT_TOKEN");
  });

  it("does not count a URL with no credential as configured", async () => {
    const h = await connect({ GRAFANA_URL: "https://grafana.test" });
    expect(await h.toolNames()).toEqual(["grafana_auth_status"]);
  });

  it("treats a configuration contradiction like a missing one", async () => {
    const h = await connect({ ...BASE_ENV, GRAFANA_USERNAME: "u", GRAFANA_PASSWORD: "p" });
    expect(await h.toolNames()).toEqual(["grafana_auth_status"]);
    expect(((await h.call("grafana_auth_status")).setup as string[]).join(" ")).toContain(
      "keep only one",
    );
  });

  it("refuses credentials embedded in the URL", async () => {
    const res = await (
      await connect({ GRAFANA_URL: "https://u:p@grafana.test", GRAFANA_API_KEY: "k" })
    ).call("grafana_auth_status");
    expect(res.configured).toBe(false);
    expect(JSON.stringify(res)).not.toContain("u:p@");
  });
});

describe("settings that cannot be read", () => {
  it("falls back to the default, says so, and keeps serving", async () => {
    const h = await connect({ ...BASE_ENV, GRAFANA_TIMEOUT: "120s", GRAFANA_MAX_RETRIES: "-1" });
    expect(await h.toolNames()).toContain("grafana_query_prometheus");
    const res = await h.call("grafana_auth_status");
    expect(res.configured).toBe(true);
    expect(res.warnings).toEqual([
      'GRAFANA_TIMEOUT must be a number of seconds above 0 and at most 600, got "120s"; using 30.',
      'GRAFANA_MAX_RETRIES must be a whole number from 0 to 10, got "-1"; using 2.',
    ]);
  });
});

describe("tool registration matrix", () => {
  it("registers exactly the read tools when writes are off", async () => {
    expect(await (await connect()).toolNames()).toEqual(READ_TOOLS);
  });

  it("adds exactly the write tools when writes are on, and removes nothing", async () => {
    expect(await (await connect(WRITES_ENV)).toolNames()).toEqual(
      [...READ_TOOLS, ...WRITE_TOOLS].toSorted(),
    );
  });

  it("gives grafana_request no method to ask for while writes are off", async () => {
    const schema = async (env: Record<string, string>) =>
      (await (await connect(env)).client.listTools()).tools.find(
        (t) => t.name === "grafana_request",
      )?.inputSchema.properties ?? {};
    expect(Object.keys(await schema(BASE_ENV))).not.toContain("method");
    expect(Object.keys(await schema(WRITES_ENV))).toContain("method");
  });
});

/**
 * The contract every tool owes the model, enforced mechanically. A missing
 * `.describe()` is invisible in review and at runtime, and simply makes the
 * model guess.
 */
describe("tool contract", () => {
  it("gives every tool a service-prefixed title", async () => {
    for (const tool of await allTools()) expect(tool.title, tool.name).toMatch(/^Grafana: /);
  });

  it("describes every input field", async () => {
    for (const tool of await allTools()) {
      const props = (tool.inputSchema.properties ?? {}) as Record<string, { description?: string }>;
      for (const [field, schema] of Object.entries(props)) {
        expect(schema.description, `${tool.name}.${field}`).toBeTruthy();
      }
    }
  });

  it("annotates every tool, and marks the irreversible ones destructive with a required confirm", async () => {
    for (const tool of await allTools()) {
      expect(tool.annotations, tool.name).toBeDefined();
      if (WRITE_TOOLS.includes(tool.name))
        expect(tool.annotations?.readOnlyHint, tool.name).toBe(false);
      if (DESTRUCTIVE.includes(tool.name)) {
        expect(tool.annotations?.destructiveHint, tool.name).toBe(true);
        expect(tool.inputSchema.required, tool.name).toContain("confirm");
      }
      if (READ_TOOLS.includes(tool.name) && tool.name !== "grafana_request") {
        expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
      }
    }
  });
});

describe("identity and the org guard", () => {
  it("sends the token as a bearer, and the org header when GRAFANA_ORG_ID is set", async () => {
    const h = await connect({ ...BASE_ENV, GRAFANA_ORG_ID: "1" });
    await h.call("grafana_list_datasources");
    expect(h.headersAt(0).Authorization).toBe("Bearer glsa_test");
    expect(h.headersAt(0)["X-Grafana-Org-Id"]).toBe("1");
  });

  it("sends basic auth for a username and password", async () => {
    const h = await connect({
      GRAFANA_URL: "https://grafana.test",
      GRAFANA_USERNAME: "u",
      GRAFANA_PASSWORD: "p",
    });
    await h.call("grafana_list_datasources");
    expect(h.headersAt(0).Authorization).toBe(`Basic ${Buffer.from("u:p").toString("base64")}`);
  });

  it("reports org, login and role in auth_status", async () => {
    const res = await (await connect()).call("grafana_auth_status");
    expect(res.reachable).toBe(true);
    expect(res.grafana.org).toEqual({ id: 1, name: "Main Org." });
    expect(res.grafana.login).toBe("sa-1-mcp");
    expect(res.grafana.serviceAccount).toBe(true);
    expect(res.grafana.role).toBe("Viewer");
    expect(res.grafana.can.write_dashboards).toBe(false);
  });

  it("stamps every data response with the org", async () => {
    const res = await (await connect()).call("grafana_list_datasources");
    expect(res.org).toBe("Main Org.");
  });

  it("refuses every data tool when the credential reads another org", async () => {
    const h = await connect({ ...BASE_ENV, GRAFANA_ORG_ID: "2" });
    const res = await h.call("grafana_search");
    expect(res.isToolError).toBe(true);
    expect(res.error).toContain('org 1 ("Main Org.")');
    expect(h.dataCalls()).toEqual([]);
    expect((await h.call("grafana_auth_status")).orgMismatch).toContain("GRAFANA_ORG_ID=2");
  });

  it("reports an unreachable Grafana as an answer, with a remedy", async () => {
    const fetchMock = routes({
      "/api/org": jsonResponse(
        { message: "Invalid API key", messageId: "api-key.invalid" },
        { status: 401 },
      ),
    });
    const res = await (await connect(BASE_ENV, fetchMock)).call("grafana_auth_status");
    expect(res.isToolError).toBe(false);
    expect(res.reachable).toBe(false);
    expect(res.error).toBe("Invalid API key");
    expect(res.remedy).toContain("glsa_");
  });
});

describe("datasources", () => {
  it("falls back to the frontend settings when the role cannot list datasources", async () => {
    const fetchMock = routes({
      "/api/datasources": jsonResponse({ message: "Permission denied" }, { status: 403 }),
      "/api/frontend/settings": {
        datasources: {
          Prometheus: { uid: "prom", name: "Prometheus", type: "prometheus", isDefault: true },
          "-- Grafana --": { uid: "grafana", name: "-- Grafana --", type: "datasource" },
        },
      },
    });
    const res = await (await connect(BASE_ENV, fetchMock)).call("grafana_list_datasources");
    expect(res.datasources).toEqual([
      { uid: "prom", name: "Prometheus", type: "prometheus", default: true },
    ]);
  });

  it("never returns credentials", async () => {
    const fetchMock = routes({
      "/api/datasources": [
        {
          uid: "pg",
          name: "PG",
          type: "postgres",
          basicAuthUser: "admin",
          secureJsonFields: { password: true },
          jsonData: { sslmode: "x" },
        },
      ],
    });
    const res = await (await connect(BASE_ENV, fetchMock)).call("grafana_list_datasources");
    expect(res.datasources).toEqual([{ uid: "pg", name: "PG", type: "postgres" }]);
  });
});

describe("grafana_search", () => {
  const hit = (uid: string, type = "dash-db") => ({
    id: 1,
    uid,
    title: `T ${uid}`,
    uri: `db/${uid}`,
    url: `/d/${uid}/slug`,
    slug: "",
    type,
    tags: ["k8s"],
    isStarred: false,
    sortMeta: 0,
    isDeleted: false,
  });

  it("shapes hits, makes URLs absolute, and asks for one more to detect a cut", async () => {
    const fetchMock = routes({ "/api/search": [hit("a"), hit("b"), hit("c")] });
    const h = await connect(BASE_ENV, fetchMock);
    const res = await h.call("grafana_search", { query: "t", tags: ["k8s"], limit: 2 });
    expect(res.results).toEqual([
      {
        uid: "a",
        title: "T a",
        type: "dashboard",
        tags: ["k8s"],
        url: "https://grafana.test/d/a/slug",
      },
      {
        uid: "b",
        title: "T b",
        type: "dashboard",
        tags: ["k8s"],
        url: "https://grafana.test/d/b/slug",
      },
    ]);
    expect(res.truncated).toBe(true);
    const url = h.dataCalls()[0]?.url as URL;
    expect(url.searchParams.get("limit")).toBe("3");
    expect(url.searchParams.get("type")).toBe("dash-db");
    expect(url.searchParams.getAll("tag")).toEqual(["k8s"]);
  });
});

// A dashboard in the shape the kube-prometheus-stack mixins provision: a
// datasource variable, query variables saved with no current value, and a
// collapsed row holding panels.
const DASHBOARD = {
  uid: "k8s",
  title: "Kubernetes / Pods",
  version: 3,
  time: { from: "now-1h", to: "now" },
  templating: {
    list: [
      { name: "datasource", type: "datasource", query: "prometheus", current: {} },
      {
        name: "namespace",
        type: "query",
        datasource: { type: "prometheus", uid: "${datasource}" },
        query: { query: "label_values(kube_pod_info, namespace)", refId: "A" },
        current: {},
        options: [],
      },
      {
        name: "pod",
        type: "query",
        datasource: { type: "prometheus", uid: "${datasource}" },
        query: 'label_values(kube_pod_info{namespace="$namespace"}, pod)',
        multi: true,
        includeAll: true,
        current: {},
      },
      { name: "unused", type: "query", query: "label_values(up, job)", current: {} },
    ],
  },
  panels: [
    {
      id: 1,
      type: "timeseries",
      title: "CPU",
      datasource: { type: "prometheus", uid: "$datasource" },
      fieldConfig: { defaults: { unit: "short" }, overrides: [] },
      gridPos: { x: 0, y: 0, w: 12, h: 8 },
      targets: [
        {
          refId: "A",
          expr: 'sum by (pod) (rate(container_cpu_usage_seconds_total{namespace="$namespace", pod=~"$pod"}[$__rate_interval]))',
          legendFormat: "{{pod}}",
        },
        { refId: "B", expr: "up", hide: true },
      ],
    },
    {
      id: 10,
      type: "row",
      title: "Logs",
      collapsed: true,
      panels: [
        {
          id: 11,
          type: "logs",
          title: "Pod logs",
          datasource: { type: "datasource", uid: "-- Mixed --" },
          targets: [
            {
              refId: "A",
              datasource: { type: "loki", uid: "loki1" },
              expr: '{namespace="$namespace"}',
            },
          ],
        },
      ],
    },
  ],
};

describe("grafana_get_dashboard", () => {
  const fetchMock = () =>
    routes({
      "/api/dashboards/uid/k8s": {
        dashboard: DASHBOARD,
        meta: {
          url: "/d/k8s/pods",
          provisioned: true,
          folderUid: "",
          updated: "0001-01-01T00:00:00Z",
        },
      },
    });

  it("summarizes without layout, flattening collapsed rows", async () => {
    const res = await (
      await connect(BASE_ENV, fetchMock())
    ).call("grafana_get_dashboard", { uid: "k8s" });
    expect(res.url).toBe("https://grafana.test/d/k8s/pods");
    expect(res.provisioned).toBe(true);
    expect(res.updated).toBeUndefined();
    expect(res.panels.map((p: { id: number }) => p.id)).toEqual([1, 11]);
    expect(res.panels[0]).toMatchObject({
      id: 1,
      title: "CPU",
      unit: "short",
      datasource: "$datasource",
    });
    expect(res.panels[0].queries[1]).toEqual({ refId: "B", query: "up", hidden: true });
    expect(res.panels[1]).toMatchObject({ row: "Logs", datasource: "-- Mixed --" });
    expect(res.panels[1].queries[0].datasource).toBe("loki1");
    expect(JSON.stringify(res)).not.toContain("gridPos");
    expect(res.variables[1]).toEqual({
      name: "namespace",
      type: "query",
      query: "label_values(kube_pod_info, namespace)",
      datasource: "${datasource}",
    });
  });

  it("returns the full JSON with its version for view=full", async () => {
    const res = await (
      await connect(BASE_ENV, fetchMock())
    ).call("grafana_get_dashboard", { uid: "k8s", view: "full" });
    expect(res.version).toBe(3);
    expect(res.dashboard.panels[0].gridPos).toBeDefined();
  });

  it("returns one panel for view=panel, and names a missing one", async () => {
    const h = await connect(BASE_ENV, fetchMock());
    const res = await h.call("grafana_get_dashboard", { uid: "k8s", view: "panel", panel_id: 11 });
    expect(res.panel.title).toBe("Pod logs");
    expect(res.url).toBe("https://grafana.test/d/k8s?viewPanel=11");
    const missing = await h.call("grafana_get_dashboard", {
      uid: "k8s",
      view: "panel",
      panel_id: 99,
    });
    expect(missing.isToolError).toBe(true);
    expect(missing.error).toContain("no panel 99");
  });

  it("names the remedy for a missing dashboard", async () => {
    const res = await (await connect()).call("grafana_get_dashboard", { uid: "nope" });
    expect(res.isToolError).toBe(true);
    expect(res.status).toBe(404);
  });
});

describe("grafana_run_panel_query", () => {
  const setup = (extra: Record<string, unknown> = {}) =>
    routes({
      "/api/dashboards/uid/k8s": { dashboard: DASHBOARD, meta: {} },
      "/api/datasources/uid/prom/resources/api/v1/label/namespace/values": promEnvelope([
        "kube-system",
        "monitoring",
      ]),
      "/api/ds/query": (_url: URL, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { queries: { refId: string }[] };
        return jsonResponse({
          results: Object.fromEntries(
            body.queries.map((q) => [
              q.refId,
              {
                status: 200,
                frames: [
                  seriesFrame(
                    { pod: "a", namespace: "kube-system" },
                    [T0, T0 + 60_000, T0 + 120_000],
                    [1, null, 3],
                  ),
                  seriesFrame(
                    { pod: "b", namespace: "kube-system" },
                    [T0, T0 + 60_000, T0 + 120_000],
                    [10, 20, 5],
                  ),
                ],
              },
            ]),
          ),
        });
      },
      ...extra,
    });

  it("fills in variables the way the browser would, and sends only visible targets", async () => {
    const h = await connect(BASE_ENV, setup());
    const res = await h.call("grafana_run_panel_query", { uid: "k8s", panel_id: 1 });
    expect(res.isToolError).toBe(false);
    // datasource: no saved value → the default prometheus; namespace: no saved
    // value, no All → its query's first value; pod: no saved value with All → All.
    expect(res.variables).toEqual({
      datasource: "Prometheus",
      namespace: "kube-system",
      pod: "All",
    });

    const calls = h.dataCalls();
    const lookup = calls.find((c) => c.url.pathname.endsWith("/label/namespace/values"));
    expect(lookup?.url.searchParams.get("match[]")).toBe("kube_pod_info");
    // The unused variable is never resolved.
    expect(calls.some((c) => c.url.pathname.endsWith("/label/job/values"))).toBe(false);

    const query = calls.find((c) => c.url.pathname === "/api/ds/query")?.body as {
      from: string;
      to: string;
      queries: Record<string, unknown>[];
    };
    expect(query.queries).toHaveLength(1);
    expect(query.queries[0]?.expr).toBe(
      'sum by (pod) (rate(container_cpu_usage_seconds_total{namespace="kube-system", pod=~".*"}[$__rate_interval]))',
    );
    expect(query.queries[0]?.datasource).toEqual({ uid: "prom", type: "prometheus" });
    expect(query.to).toBe(String(NOW * 1000));
    expect(query.from).toBe(String((NOW - 3600) * 1000));
    expect(query.queries[0]?.intervalMs).toBe(60_000);

    const result = res.results[0];
    expect(result.query).toContain('namespace="kube-system"');
    expect(result.kind).toBe("timeseries");
    expect(result.common_labels).toEqual({ namespace: "kube-system" });
    expect(result.series[0]).toEqual({
      labels: { pod: "a" },
      stats: { min: 1, max: 3, avg: 2, last: 3 },
      values: [1, null, 3],
    });
    expect(result.step).toBe("1m");
  });

  it("sends a hidden query an expression needs, but returns only what the panel shows", async () => {
    const dashboard = {
      uid: "expr",
      title: "Expr",
      panels: [
        {
          id: 1,
          type: "timeseries",
          title: "Up, percent",
          datasource: { uid: "prom", type: "prometheus" },
          targets: [
            { refId: "A", expr: "up", hide: true },
            {
              refId: "B",
              datasource: { uid: "__expr__", type: "__expr__" },
              type: "math",
              expression: "$A * 100",
            },
          ],
        },
      ],
    };
    const h = await connect(
      BASE_ENV,
      setup({ "/api/dashboards/uid/expr": { dashboard, meta: {} } }),
    );
    const res = await h.call("grafana_run_panel_query", { uid: "expr", panel_id: 1 });
    expect(res.isToolError).toBe(false);
    const query = h.dataCalls().find((c) => c.url.pathname === "/api/ds/query")?.body as {
      queries: { refId: string; expression?: string }[];
    };
    expect(query.queries.map((q) => q.refId)).toEqual(["A", "B"]);
    expect(query.queries[1]?.expression).toBe("$A * 100");
    expect(res.results.map((r: { refId: string }) => r.refId)).toEqual(["B"]);
  });

  it("never gives a target without a refId one that another target already has", async () => {
    const dashboard = {
      uid: "refs",
      title: "Refs",
      panels: [
        {
          id: 1,
          type: "timeseries",
          datasource: { uid: "prom", type: "prometheus" },
          targets: [{ refId: "B", expr: "up" }, { expr: "down" }],
        },
      ],
    };
    const h = await connect(
      BASE_ENV,
      setup({ "/api/dashboards/uid/refs": { dashboard, meta: {} } }),
    );
    const res = await h.call("grafana_run_panel_query", { uid: "refs", panel_id: 1 });
    const query = h.dataCalls().find((c) => c.url.pathname === "/api/ds/query")?.body as {
      queries: { refId: string }[];
    };
    expect(query.queries.map((q) => q.refId)).toEqual(["B", "A"]);
    expect(res.results.map((r: { refId: string }) => r.refId)).toEqual(["B", "A"]);
  });

  it("takes values from vars, regex-escaping multi values", async () => {
    const h = await connect(BASE_ENV, setup());
    const res = await h.call("grafana_run_panel_query", {
      uid: "k8s",
      panel_id: 1,
      vars: { namespace: "monitoring", pod: ["api-1", "web.2"] },
    });
    expect(res.variables).toMatchObject({ namespace: "monitoring", pod: ["api-1", "web.2"] });
    expect(res.results[0].query).toContain('pod=~"(api-1|web\\\\.2)"');
    expect(h.dataCalls().some((c) => c.url.pathname.includes("/label/"))).toBe(false);
  });

  it("runs a Mixed panel's target against its own datasource", async () => {
    const h = await connect(BASE_ENV, setup());
    await h.call("grafana_run_panel_query", { uid: "k8s", panel_id: 11, vars: { namespace: "x" } });
    const query = h.dataCalls().find((c) => c.url.pathname === "/api/ds/query")?.body as {
      queries: Record<string, unknown>[];
    };
    expect(query.queries[0]).toMatchObject({
      datasource: { uid: "loki1", type: "loki" },
      expr: '{namespace="x"}',
      maxLines: 30,
    });
  });

  it("takes the empty value when a variable's query has none, as Grafana's None does", async () => {
    const h = await connect(
      BASE_ENV,
      setup({
        "/api/datasources/uid/prom/resources/api/v1/label/namespace/values": promEnvelope([]),
      }),
    );
    const res = await h.call("grafana_run_panel_query", { uid: "k8s", panel_id: 1 });
    expect(res.variables.namespace).toBe("");
    expect(res.results[0].query).toContain('namespace=""');
  });

  it("says which variable it could not resolve, and how to pass it", async () => {
    const templating = {
      list: DASHBOARD.templating.list.map((v) =>
        v.name === "namespace" ? { ...v, query: "query_result(up)" } : v,
      ),
    };
    const h = await connect(
      BASE_ENV,
      setup({ "/api/dashboards/uid/k8s": { dashboard: { ...DASHBOARD, templating }, meta: {} } }),
    );
    const res = await h.call("grafana_run_panel_query", { uid: "k8s", panel_id: 1 });
    expect(res.isToolError).toBe(true);
    expect(res.error).toContain("namespace (its query is not label_values");
    expect(res.error).toContain("vars");
  });

  it("returns a query's error in place, beside the others' data", async () => {
    const h = await connect(
      BASE_ENV,
      setup({
        "/api/ds/query": jsonResponse(
          {
            results: {
              A: {
                error:
                  'bad_data: invalid parameter "query": 1:5: parse error: unclosed left parenthesis',
                errorSource: "downstream",
                status: 400,
                frames: [{ schema: { refId: "A", fields: [] }, data: { values: [] } }],
              },
            },
          },
          { status: 400 },
        ),
      }),
    );
    const res = await h.call("grafana_run_panel_query", {
      uid: "k8s",
      panel_id: 1,
      vars: { namespace: "a" },
    });
    expect(res.isToolError).toBe(false);
    expect(res.results[0]).toMatchObject({ refId: "A", errorSource: "downstream" });
    expect(res.results[0].error).toContain("parse error");
  });
});

describe("query tools", () => {
  it("runs PromQL as an instant query against the default Prometheus", async () => {
    const fetchMock = routes({
      "/api/ds/query": {
        results: {
          A: {
            frames: [
              {
                schema: {
                  meta: { type: "numeric-multi", custom: { resultType: "vector" } },
                  fields: [
                    { name: "Time", type: "time" },
                    { name: "Value", type: "number", labels: { namespace: "a", job: "j" } },
                  ],
                },
                data: { values: [[NOW * 1000], [0.123456789]] },
              },
              {
                schema: {
                  meta: { type: "numeric-multi" },
                  fields: [
                    { name: "Time", type: "time" },
                    { name: "Value", type: "number", labels: { namespace: "b", job: "j" } },
                  ],
                },
                data: { values: [[NOW * 1000], [null]], entities: [null, { NaN: [0] }] },
              },
            ],
          },
        },
      },
    });
    const h = await connect(BASE_ENV, fetchMock);
    const res = await h.call("grafana_query_prometheus", { expr: "sum by (namespace) (x)" });
    expect(res).toMatchObject({
      datasource: "Prometheus",
      kind: "instant",
      time: "2026-01-31T12:00:00Z",
      common_labels: { job: "j" },
      series: [
        { labels: { namespace: "a" }, value: 0.1235 },
        { labels: { namespace: "b" }, value: "NaN" },
      ],
    });
    const body = h.dataCalls()[0]?.body as { queries: Record<string, unknown>[] };
    expect(body.queries[0]).toMatchObject({
      instant: true,
      range: false,
      datasource: { uid: "prom" },
    });
    expect(res.link).toContain("https://grafana.test/explore?left=");
  });

  it("names the datasources it knows when given an unknown one", async () => {
    const res = await (
      await connect()
    ).call("grafana_query_prometheus", { expr: "up", datasource: "nope" });
    expect(res.isToolError).toBe(true);
    expect(res.error).toContain("Prometheus (prom, prometheus)");
  });

  it("refuses a datasource of the wrong type", async () => {
    const res = await (
      await connect()
    ).call("grafana_query_prometheus", { expr: "up", datasource: "Loki" });
    expect(res.error).toContain("is loki, not prometheus");
  });

  it("shapes Loki lines: shared labels hoisted, level lifted, UI columns dropped, long lines cut", async () => {
    const labels = (pod: string) => ({ namespace: "api", pod, detected_level: "error" });
    const fetchMock = routes({
      "/api/ds/query": {
        results: {
          A: {
            frames: [
              {
                schema: {
                  meta: { custom: { frameType: "LabeledTimeValues" } },
                  fields: [
                    { name: "labels", type: "other" },
                    { name: "Time", type: "time" },
                    { name: "Line", type: "string" },
                    { name: "tsNs", type: "string" },
                    { name: "labelTypes", type: "other" },
                    { name: "id", type: "string" },
                  ],
                },
                data: {
                  values: [
                    [labels("p1"), labels("p2")],
                    [NOW * 1000, (NOW - 1) * 1000],
                    ["x".repeat(80), "short"],
                    ["1", "2"],
                    [{}, {}],
                    ["id1", "id2"],
                  ],
                },
              },
            ],
          },
        },
      },
    });
    const h = await connect(BASE_ENV, fetchMock);
    const res = await h.call("grafana_query_loki", {
      expr: '{namespace="api"}',
      max_line_chars: 50,
    });
    expect(res).toMatchObject({
      datasource: "Loki",
      kind: "logs",
      total: 2,
      common_labels: { namespace: "api" },
      lines_cut: 1,
    });
    expect(res.lines[0]).toEqual({
      time: "2026-01-31T12:00:00Z",
      level: "error",
      labels: { pod: "p1" },
      line: `${"x".repeat(50)}…`,
    });
    expect(JSON.stringify(res)).not.toContain("tsNs");
    const body = h.dataCalls()[0]?.body as { queries: Record<string, unknown>[] };
    expect(body.queries[0]).toMatchObject({
      queryType: "range",
      maxLines: 50,
      direction: "backward",
    });
  });

  it("returns a non-series frame as a table", async () => {
    const fetchMock = routes({
      "/api/ds/query": {
        results: {
          A: {
            frames: [
              {
                schema: {
                  fields: [
                    { name: "host", type: "string" },
                    { name: "load", type: "number" },
                  ],
                },
                data: {
                  values: [
                    ["a", "b", "c"],
                    [1.23456, 2, 3],
                  ],
                },
              },
            ],
          },
        },
      },
    });
    const res = await (
      await connect(BASE_ENV, fetchMock)
    ).call("grafana_query", {
      queries: [{ rawSql: "SELECT host, load FROM t", format: "table" }],
      limit: 2,
    });
    expect(res.results[0]).toEqual({
      refId: "A",
      kind: "table",
      columns: ["host", "load"],
      total: 3,
      truncated: true,
      rows: [
        ["a", 1.235],
        ["b", 2],
      ],
    });
  });

  it("never gives a query without a refId one that another query already has", async () => {
    const fetchMock = routes({ "/api/ds/query": { results: {} } });
    const h = await connect(BASE_ENV, fetchMock);
    await h.call("grafana_query", { queries: [{ refId: "B", expr: "up" }, { expr: "down" }] });
    const body = h.dataCalls()[0]?.body as { queries: { refId: string }[] };
    expect(body.queries.map((q) => q.refId)).toEqual(["B", "A"]);
  });

  it("reads now/d as the whole UTC day: from its start, to its end", async () => {
    const fetchMock = routes({ "/api/ds/query": { results: {} } });
    const h = await connect(BASE_ENV, fetchMock);
    const res = await h.call("grafana_query", {
      queries: [{ expr: "up" }],
      from: "now/d",
      to: "now/d",
    });
    expect(res).toMatchObject({ from: "2026-01-31T00:00:00Z", to: "2026-01-31T23:59:59.999Z" });
  });

  it("lists label values over the last hour, with the selector", async () => {
    const fetchMock = routes({
      "/api/datasources/uid/loki1/resources/label/pod/values": promEnvelope([
        "keycloak-0",
        "postgresql-1",
      ]),
    });
    const h = await connect(BASE_ENV, fetchMock);
    const res = await h.call("grafana_list_labels", {
      datasource: "Loki",
      label: "pod",
      selector: '{namespace="keycloak"}',
      search: "key",
    });
    expect(res).toMatchObject({
      datasource: "Loki",
      label: "pod",
      total: 1,
      values: ["keycloak-0"],
    });
    const url = h.dataCalls()[0]?.url as URL;
    expect(url.searchParams.get("query")).toBe('{namespace="keycloak"}');
    expect(url.searchParams.get("start")).toBe(`${NOW - 3600}000000000`);
  });

  it("refuses label discovery on a datasource that has none", async () => {
    const res = await (await connect()).call("grafana_list_labels", { datasource: "Alertmanager" });
    expect(res.error).toContain("Prometheus or Loki");
  });
});

describe("alerting", () => {
  const alert = (alertname: string, severity: string, ns: string) => ({
    labels: { alertname, severity, namespace: ns, prometheus: "monitoring/kps" },
    annotations: { summary: `${alertname} summary`, runbook_url: "https://runbooks/x" },
    startsAt: "2026-01-31T10:38:39.356Z",
    endsAt: "2026-01-31T13:00:00Z",
    fingerprint: "abc",
    generatorURL: "http://prometheus/graph?g0.expr=up",
    receivers: [{ name: "null" }],
    status: { state: "active", silencedBy: [], inhibitedBy: [] },
  });

  it("merges every Alertmanager, most severe first, and reports a source that failed", async () => {
    const fetchMock = routes({
      "/api/alertmanager/grafana/api/v2/alerts": jsonResponse({ message: "boom" }, { status: 500 }),
      "/api/alertmanager/am/api/v2/alerts": [
        alert("TargetDown", "warning", "a"),
        alert("NodeDown", "critical", "b"),
      ],
    });
    const res = await (await connect(BASE_ENV, fetchMock)).call("grafana_list_alerts");
    expect(res.total).toBe(2);
    expect(res.bySeverity).toEqual({ warning: 1, critical: 1 });
    expect(res.common_labels).toEqual({ prometheus: "monitoring/kps" });
    expect(res.alerts[0]).toEqual({
      alertname: "NodeDown",
      severity: "critical",
      state: "active",
      since: "2026-01-31T10:38:39Z",
      source: "Alertmanager",
      labels: { namespace: "b" },
      summary: "NodeDown summary",
      annotations: { runbook_url: "https://runbooks/x" },
    });
    expect(res.unavailable).toEqual({ grafana: "boom" });
    expect(JSON.stringify(res)).not.toContain("generatorURL");
  });

  it("passes matchers to the Alertmanager filter, and rejects an unreadable one", async () => {
    const fetchMock = routes({ "/api/alertmanager/am/api/v2/alerts": [] });
    const h = await connect(BASE_ENV, fetchMock);
    await h.call("grafana_list_alerts", { source: "am", matchers: ['namespace=~"team-.*"'] });
    const url = h.dataCalls()[0]?.url as URL;
    expect(url.searchParams.getAll("filter")).toEqual(['namespace=~"team-.*"']);
    expect(url.searchParams.get("silenced")).toBe("false");
    const bad = await h.call("grafana_list_alerts", { matchers: ["nope"] });
    expect(bad.error).toContain("Cannot read matcher");
  });

  it("lists alert rules from Grafana and the datasources, firing first, alerts only by default", async () => {
    const group = (rules: unknown[]) =>
      promEnvelope({ groups: [{ name: "g", file: "/etc/rules.yaml", rules }] });
    const rule = (name: string, state: string, type = "alerting") => ({
      name,
      type,
      state,
      health: "ok",
      query: "up == 0",
      duration: 300,
      labels: { severity: "warning" },
      annotations: { summary: "s" },
      alerts: state === "firing" ? [{}] : [],
    });
    const fetchMock = routes({
      "/api/prometheus/grafana/api/v1/rules": promEnvelope({ groups: [] }),
      "/api/prometheus/prom/api/v1/rules": group([
        rule("A", "inactive"),
        rule("B", "firing"),
        rule("rec", "", "recording"),
      ]),
      "/api/prometheus/loki1/api/v1/rules": jsonResponse(
        { message: "ruler not enabled" },
        { status: 404 },
      ),
    });
    const res = await (await connect(BASE_ENV, fetchMock)).call("grafana_list_alert_rules");
    expect(res.total).toBe(2);
    expect(res.rules[0]).toEqual({
      name: "B",
      source: "Prometheus",
      group: "g",
      type: "alert",
      state: "firing",
      health: "ok",
      activeAlerts: 1,
      for: "5m",
      labels: { severity: "warning" },
      summary: "s",
    });
    expect(res.unavailable.Loki).toContain("ruler not enabled");
  });

  it("lists current silences with readable matchers", async () => {
    const silence = (id: string, state: string) => ({
      id,
      status: { state },
      matchers: [
        { name: "alertname", value: "X", isRegex: false, isEqual: true },
        { name: "ns", value: "a.*", isRegex: true, isEqual: false },
      ],
      startsAt: "2026-01-31T10:00:00.000Z",
      endsAt: "2026-01-31T14:00:00.000Z",
      createdBy: "olivier",
      comment: "maintenance",
    });
    const fetchMock = routes({
      "/api/alertmanager/grafana/api/v2/silences": [],
      "/api/alertmanager/am/api/v2/silences": [silence("s1", "active"), silence("s2", "expired")],
    });
    const res = await (await connect(BASE_ENV, fetchMock)).call("grafana_list_silences");
    expect(res.silences).toEqual([
      {
        id: "s1",
        state: "active",
        source: "Alertmanager",
        matchers: ['alertname="X"', 'ns!~"a.*"'],
        startsAt: "2026-01-31T10:00:00Z",
        endsAt: "2026-01-31T14:00:00Z",
        createdBy: "olivier",
        comment: "maintenance",
      },
    ]);
  });
});

describe("annotations", () => {
  it("lists a window, shaped", async () => {
    const fetchMock = routes({
      "/api/annotations": [
        {
          id: 7,
          time: NOW * 1000,
          timeEnd: NOW * 1000,
          text: "deploy",
          tags: ["deploy"],
          dashboardUID: "k8s",
          panelId: 0,
          login: "ci",
          email: "ci@x",
          avatarUrl: "/a",
        },
      ],
    });
    const h = await connect(BASE_ENV, fetchMock);
    const res = await h.call("grafana_list_annotations", { tags: ["deploy"] });
    expect(res.annotations).toEqual([
      {
        id: 7,
        time: "2026-01-31T12:00:00Z",
        text: "deploy",
        tags: ["deploy"],
        dashboardUid: "k8s",
        by: "ci",
      },
    ]);
    const url = h.dataCalls()[0]?.url as URL;
    expect(url.searchParams.get("from")).toBe(String((NOW - 86_400) * 1000));
  });
});

describe("write tools", () => {
  it("saves a dashboard without overwrite, so a concurrent edit is refused rather than clobbered", async () => {
    const fetchMock = routes({
      "/api/dashboards/db": (_url: URL, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as {
          overwrite: boolean;
          dashboard: { version: number };
        };
        return body.dashboard.version === 3
          ? jsonResponse({ uid: "k8s", url: "/d/k8s/pods", version: 4, status: "success" })
          : jsonResponse(
              {
                message: "The dashboard has been changed by someone else",
                status: "version-mismatch",
              },
              { status: 412 },
            );
      },
    });
    const h = await connect(WRITES_ENV, fetchMock);
    const saved = await h.call("grafana_save_dashboard", {
      dashboard: { ...DASHBOARD, version: 3 },
      message: "edit",
    });
    expect(saved).toMatchObject({
      saved: true,
      version: 4,
      url: "https://grafana.test/d/k8s/pods",
    });
    expect(h.dataCalls()[0]?.body).toMatchObject({ overwrite: false, message: "edit" });

    const stale = await h.call("grafana_save_dashboard", {
      dashboard: { ...DASHBOARD, version: 2 },
    });
    expect(stale.isToolError).toBe(true);
    expect(stale.remedy).toContain("Fetch it again");
  });

  it("refuses to delete without confirm, at the protocol layer", async () => {
    const h = await connect(WRITES_ENV);
    const res = await h.call("grafana_delete_dashboard", { uid: "k8s" });
    expect(res.isToolError).toBe(true);
    expect(h.dataCalls()).toEqual([]);
  });

  it("creates a silence from readable matchers, ending after the duration", async () => {
    const fetchMock = routes({ "/api/alertmanager/am/api/v2/silences": { silenceID: "new-id" } });
    const h = await connect(WRITES_ENV, fetchMock);
    const res = await h.call("grafana_create_silence", {
      source: "am",
      matchers: ['alertname="TargetDown"', 'namespace=~"team-.*"'],
      duration: "2h",
      comment: "maintenance",
    });
    expect(res).toMatchObject({ created: true, id: "new-id", endsAt: "2026-01-31T14:00:00Z" });
    expect(h.dataCalls()[0]?.body).toEqual({
      matchers: [
        { name: "alertname", value: "TargetDown", isRegex: false, isEqual: true },
        { name: "namespace", value: "team-.*", isRegex: true, isEqual: true },
      ],
      startsAt: "2026-01-31T12:00:00Z",
      endsAt: "2026-01-31T14:00:00Z",
      createdBy: "sa-1-mcp",
      comment: "maintenance",
    });
  });

  it("asks which Alertmanager when there are several", async () => {
    const res = await (
      await connect(WRITES_ENV)
    ).call("grafana_create_silence", { matchers: ['a="b"'], comment: "c" });
    expect(res.error).toContain("pass `source`");
  });

  it("does not retry a create after a proxy 502", async () => {
    let posts = 0;
    const fetchMock = routes({
      "/api/annotations": () => {
        posts += 1;
        return new Response("<html>bad gateway</html>", { status: 502 });
      },
    });
    const res = await (
      await connect(WRITES_ENV, fetchMock)
    ).call("grafana_create_annotation", { text: "x" });
    expect(res.isToolError).toBe(true);
    expect(res.status).toBe(502);
    expect(posts).toBe(1);
  });

  it("requires confirm for a non-GET request", async () => {
    const h = await connect(WRITES_ENV);
    const res = await h.call("grafana_request", { method: "DELETE", path: "/api/folders/x" });
    expect(res.error).toContain("confirm: true");
    expect(h.dataCalls()).toEqual([]);
  });
});

describe("client behaviour", () => {
  it("retries a GET after a proxy 502", async () => {
    let n = 0;
    const fetchMock = routes({
      "/api/search": () => {
        n += 1;
        return n === 1 ? new Response("<html>502</html>", { status: 502 }) : jsonResponse([]);
      },
    });
    const res = await (
      await connect({ ...BASE_ENV, GRAFANA_MAX_RETRIES: "1" }, fetchMock)
    ).call("grafana_search");
    expect(res.isToolError).toBe(false);
    expect(n).toBe(2);
  });

  it("rejects a request path outside the API", async () => {
    const res = await (await connect()).call("grafana_request", { path: "/login" });
    expect(res.isToolError).toBe(true);
    expect(res.error).toContain("must start with /api/");
  });

  it("cuts a large escape-hatch answer and says so", async () => {
    const fetchMock = routes({
      "/api/folders": Array.from({ length: 200 }, (_, i) => ({
        uid: `f${i}`,
        title: "x".repeat(20),
      })),
    });
    const res = await (
      await connect(BASE_ENV, fetchMock)
    ).call("grafana_request", { path: "/api/folders", max_chars: 100 });
    expect(res.truncated).toBe(true);
    expect((res.data as string).length).toBe(100);
  });

  it("only ever asks the identity routes once", async () => {
    const h = await connect();
    await h.call("grafana_list_datasources");
    await h.call("grafana_list_datasources");
    expect(h.urls().filter((u) => u.pathname === "/api/org")).toHaveLength(1);
    expect(Object.keys(IDENTITY_ROUTES)).toContain("/api/org");
  });
});
