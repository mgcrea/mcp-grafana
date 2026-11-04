import { describe, expect, it } from "vitest";

import type { Variable } from "#/client/dashboard";
import { flattenPanels } from "#/client/dashboard";
import { shapeResult, type Frame } from "#/client/frames";
import { parseMatcher, shapeRule } from "#/client/shape";
import { isoTime, parseTime } from "#/client/time";
import {
  formatValue,
  interpolate,
  neededVariables,
  parseLabelValuesQuery,
  referencedNames,
  resolveDatasource,
  type Resolved,
} from "#/client/variables";

const r = (values: string[], extra: Partial<Resolved> = {}): Resolved => ({
  name: "v",
  values,
  all: false,
  multi: false,
  includeAll: false,
  from: "vars",
  ...extra,
});

describe("variable references", () => {
  it("finds every syntax Grafana accepts", () => {
    expect(referencedNames("$a [[b]] [[c:csv]] ${d} ${e:regex} ${f.g} $__interval")).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
      "f",
      "__interval",
    ]);
  });

  it("follows variables through other variables' queries", () => {
    const vars: Variable[] = [
      { name: "ds", type: "datasource" },
      {
        name: "ns",
        type: "query",
        query: "label_values(up, namespace)",
        datasource: { uid: "$ds" },
      },
      { name: "pod", type: "query", query: 'label_values(kube_pod_info{namespace="$ns"}, pod)' },
      { name: "other", type: "query", query: "label_values(job)" },
    ];
    expect([...neededVariables(['x{pod="$pod"}'], vars)].toSorted()).toEqual(["ds", "ns", "pod"]);
  });
});

describe("formatting values", () => {
  it("writes a single-select Prometheus value raw", () => {
    expect(formatValue(r(["a.b"]), undefined, "prometheus")).toBe("a.b");
  });

  it("regex-escapes a multi value for =~, doubled for the PromQL string", () => {
    expect(formatValue(r(["a.b", "c"], { multi: true }), undefined, "prometheus")).toBe(
      "(a\\\\.b|c)",
    );
  });

  it("writes All as allValue, else .*", () => {
    expect(
      formatValue(r([], { all: true, includeAll: true, allValue: ".+" }), undefined, "prometheus"),
    ).toBe(".+");
    expect(formatValue(r([], { all: true, includeAll: true }), undefined, "loki")).toBe(".*");
  });

  it("refuses All with no allValue where a regex cannot stand for every value", () => {
    const all = r([], { name: "host", all: true, includeAll: true });
    expect(() => formatValue(all, undefined, "postgres")).toThrow(/\$host is All.*vars/);
    expect(() => formatValue(all, "sqlstring", "mysql")).toThrow(/\$host is All/);
    // An explicit regex format, and InfluxQL's =~ /^$host$/, still take .*.
    expect(formatValue(all, "regex", "postgres")).toBe(".*");
    expect(formatValue(all, undefined, "influxdb")).toBe(".*");
  });

  it("honours explicit formats", () => {
    const v = r(["a", "b"], { multi: true });
    expect(formatValue(v, "csv", "prometheus")).toBe("a,b");
    expect(formatValue(v, "pipe", "prometheus")).toBe("a|b");
    expect(formatValue(v, "json", "postgres")).toBe('["a","b"]');
    expect(formatValue(v, "sqlstring", "postgres")).toBe("'a','b'");
    expect(formatValue(v, "queryparam", "postgres")).toBe("var-v=a&var-v=b");
  });

  it("leaves built-ins and unknown variables alone, and fills in the given built-ins", () => {
    const resolved = new Map([["ns", r(["x"], { name: "ns" })]]);
    expect(
      interpolate("$ns [$__rate_interval] $missing ${__from}", resolved, "prometheus", {
        __from: "1",
      }),
    ).toBe("x [$__rate_interval] $missing 1");
  });

  it("does not take an Object.prototype member for a built-in", () => {
    expect(interpolate('up{job="$constructor"}', new Map(), "prometheus", { __from: "1" })).toBe(
      'up{job="$constructor"}',
    );
  });
});

describe("variable queries", () => {
  it("reads both label_values forms and the Loki editor object", () => {
    expect(
      parseLabelValuesQuery({ name: "a", type: "query", query: "label_values(namespace)" }),
    ).toEqual({ label: "namespace" });
    expect(
      parseLabelValuesQuery({
        name: "a",
        type: "query",
        query: { query: 'label_values(up{job="x"}, instance)' },
      }),
    ).toEqual({ label: "instance", selector: 'up{job="x"}' });
    expect(
      parseLabelValuesQuery({
        name: "a",
        type: "query",
        query: { label: "app", stream: '{ns="a"}' },
      }),
    ).toEqual({
      label: "app",
      selector: '{ns="a"}',
    });
    expect(
      parseLabelValuesQuery({ name: "a", type: "query", query: "query_result(up)" }),
    ).toBeUndefined();
  });
});

describe("panel flattening", () => {
  it("reads collapsed rows, expanded rows and pre-16 rows", () => {
    const flat = flattenPanels({
      uid: "u",
      title: "t",
      panels: [
        { id: 1, type: "stat" },
        { id: 2, type: "row", title: "Open", collapsed: false },
        { id: 3, type: "graph" },
        {
          id: 4,
          type: "row",
          title: "Closed",
          collapsed: true,
          panels: [{ id: 5, type: "graph" }],
        },
      ],
      rows: [{ title: "Old", panels: [{ id: 6, type: "graph" }] }],
    });
    expect(flat.filter((p) => p.type !== "row").map((p) => [p.id, p.row])).toEqual([
      [1, undefined],
      [3, "Open"],
      [5, "Closed"],
      [6, "Old"],
    ]);
  });
});

describe("matchers", () => {
  it("reads every operator, with or without quotes", () => {
    expect(parseMatcher('a="b"')).toEqual({ name: "a", value: "b", isRegex: false, isEqual: true });
    expect(parseMatcher("a!~b.*")).toEqual({
      name: "a",
      value: "b.*",
      isRegex: true,
      isEqual: false,
    });
    expect(parseMatcher("nonsense")).toBeUndefined();
  });
});

describe("frame shaping", () => {
  const instantFrame = (pod: string, value: number | null): Frame => ({
    schema: {
      meta: { type: "numeric-multi" },
      fields: [
        { name: "Time", type: "time" },
        { name: "Value", type: "number", labels: { pod } },
      ],
    },
    data: { values: [[1_769_860_800_000], [value]] },
  });

  it("ranks instant series before the limit cuts them, as sort promises", () => {
    const frames = [instantFrame("a", 1), instantFrame("b", 9), instantFrame("c", null)];
    const opts = {
      limit: 2,
      precision: 4,
      view: "values",
      maxLineChars: 1000,
      instant: true,
    } as const;
    expect(shapeResult("A", { frames }, { ...opts, sort: "max" }).series).toEqual([
      { labels: { pod: "b" }, value: 9 },
      { labels: { pod: "a" }, value: 1 },
    ]);
    expect(shapeResult("A", { frames }, { ...opts, sort: "labels" }).series).toEqual([
      { labels: { pod: "a" }, value: 1 },
      { labels: { pod: "b" }, value: 9 },
    ]);
  });
});

describe("datasource references", () => {
  const list = [
    { uid: "p1", name: "Prometheus", type: "prometheus", isDefault: true },
    { uid: "l1", name: "Loki", type: "loki" },
  ];

  it("reads a type with no uid as the default of that type", () => {
    expect(resolveDatasource({ type: "loki" }, new Map(), list)).toEqual({
      kind: "datasource",
      ds: list[1],
    });
    expect(resolveDatasource({ type: "loki", uid: null }, new Map(), list)).toEqual({
      kind: "datasource",
      ds: list[1],
    });
    expect(resolveDatasource({ type: "__expr__" }, new Map(), list)).toEqual({
      kind: "expression",
    });
    expect(resolveDatasource({ type: "mixed" }, new Map(), list)).toEqual({ kind: "mixed" });
  });
});

describe("rounded times", () => {
  // Saturday 2026-01-31T12:34:56Z.
  const now = Date.parse("2026-01-31T12:34:56Z") / 1000;
  const at = (value: string, roundUp?: boolean) => isoTime(parseTime(value, now, roundUp));

  it("rounds a start down to the UTC unit, and an end up to its last millisecond", () => {
    expect(at("now/d")).toBe("2026-01-31T00:00:00Z");
    expect(at("now/d", true)).toBe("2026-01-31T23:59:59.999Z");
    expect(at("now-1d/d")).toBe("2026-01-30T00:00:00Z");
    expect(at("now-1d/d", true)).toBe("2026-01-30T23:59:59.999Z");
    expect(at("now/h")).toBe("2026-01-31T12:00:00Z");
    expect(at("now/m", true)).toBe("2026-01-31T12:34:59.999Z");
    expect(at("now/w")).toBe("2026-01-26T00:00:00Z");
    expect(at("now/w", true)).toBe("2026-02-01T23:59:59.999Z");
    expect(at("now/M")).toBe("2026-01-01T00:00:00Z");
    expect(at("now/M", true)).toBe("2026-01-31T23:59:59.999Z");
    expect(at("now/y")).toBe("2026-01-01T00:00:00Z");
  });

  it("leaves unrounded times alone, whichever end they are", () => {
    expect(at("now-1h", true)).toBe("2026-01-31T11:34:56Z");
    expect(() => parseTime("now/q", now)).toThrow(/Cannot read/);
  });
});

describe("alert rules", () => {
  it("writes a rule's `for` the way steps are written", () => {
    const group = { name: "g", file: "f", rules: [] };
    const rule = (duration: number) => ({
      name: "r",
      query: "up",
      type: "alerting" as const,
      health: "ok",
      duration,
    });
    expect(shapeRule("prom", group, rule(5400), false).for).toBe("1h30m");
    expect(shapeRule("prom", group, rule(86_400), false).for).toBe("1d");
    expect(shapeRule("prom", group, rule(300), false).for).toBe("5m");
  });
});
