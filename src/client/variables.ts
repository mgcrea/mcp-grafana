// Template variables, resolved on this side because /api/ds/query does not.
//
// The browser interpolates `$namespace` into a panel's PromQL before it sends
// the query, so a target copied out of the dashboard JSON is not runnable as
// it stands. Grafana's backend datasources only expand their own built-ins
// (`$__interval`, `$__rate_interval`, `$__range`, `$__auto`), and those are
// left alone here.
//
// The values a variable takes, in Grafana's own order:
//   1. what the caller passed in `vars`;
//   2. the value saved with the dashboard (`current`);
//   3. with no saved value: "All" when the variable has one, otherwise the
//      first value of its query, run here for `label_values(...)`.
// Case 3 is the common one, not an edge: on provisioned dashboards (every
// kube-prometheus-stack mixin) the query variables are saved with no current
// value and no options at all, since the browser refreshes them on load.

import {
  formatDsRef,
  variableQuery,
  type DsRef,
  type Target,
  type Variable,
} from "#/client/dashboard";
import { ArgError } from "#/client/errors";
import { isRecord, type Datasource } from "#/client/shape";

export type Resolved = {
  name: string;
  values: string[];
  all: boolean;
  allValue?: string;
  multi: boolean;
  includeAll: boolean;
  /** For a datasource variable: the datasource it selects. */
  datasource?: Datasource;
  /** Where the values came from, reported back so a caller can override them. */
  from: "vars" | "saved" | "query" | "all" | "constant" | "default";
};

export type VariableDeps = {
  datasources: Datasource[];
  labelValues: (ds: Datasource, label: string, selector: string | undefined) => Promise<string[]>;
};

/** Grafana's own variable syntax: `$var`, `[[var]]`, `[[var:fmt]]`, `${var}`, `${var:fmt}`. */
const VAR_RE = /\$(\w+)|\[\[(\w+?)(?::(\w+))?\]\]|\$\{(\w+)(?:\.[^:}]+)?(?::([^}]+))?\}/g;

export const referencedNames = (text: string): string[] =>
  [...text.matchAll(VAR_RE)].map((m) => (m[1] ?? m[2] ?? m[4]) as string);

const ALL = "$__all";

const isAll = (value: unknown): boolean =>
  value === ALL || (Array.isArray(value) && value.includes(ALL)) || value === "All";

const asValues = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [value])
    .filter((v) => v !== undefined && v !== null && v !== "")
    .map(String);

/** PromQL/LogQL regex escaping, doubled for the string literal it lands in. */
const regexEscape = (value: string): string =>
  value.replace(/\\/g, "\\\\\\\\").replace(/[$^*{}[\]'+?.()|]/g, "\\\\$&");

const REGEX_DATASOURCES = new Set(["prometheus", "loki"]);

/** `.*` stands for "All" when the variable has no `allValue`: every value, without listing them. */
const ALL_REGEX = ".*";

/**
 * Where a variable's default form is matched as a regex (`=~"$x"`, InfluxQL's
 * `=~ /^$x$/`), so `.*` can stand for All. Elsewhere All means the values
 * written out (`IN ('a','b')`), and this server never has a variable's options.
 */
const ALL_AS_REGEX = new Set(["prometheus", "loki", "influxdb"]);

export const formatValue = (r: Resolved, format: string | undefined, dsType: string): string => {
  if (r.datasource) return r.datasource.name;
  if (r.all) {
    if (r.allValue) return r.allValue;
    if (format === "regex" || format === "pipe") return ALL_REGEX;
    if (!ALL_AS_REGEX.has(dsType)) {
      throw new ArgError(
        `$${r.name} is All, which a ${dsType} query needs written out as its values, and this ` +
          `server cannot list a variable's options. Pass the values in vars, e.g. ` +
          `{"${r.name}": ["a", "b"]}, or give the variable a custom all value.`,
      );
    }
    if (format === undefined) return ALL_REGEX;
  }
  const values = r.values;
  switch (format) {
    case "raw":
      return values.join(",");
    case "csv":
      return values.join(",");
    case "pipe":
      return values.join("|");
    case "json":
      return JSON.stringify(values);
    case "singlequote":
      return values.map((v) => `'${v.replace(/'/g, "\\'")}'`).join(",");
    case "doublequote":
      return values.map((v) => `"${v.replace(/"/g, '\\"')}"`).join(",");
    case "sqlstring":
      return values.map((v) => `'${v.replace(/'/g, "''")}'`).join(",");
    case "glob":
      return values.length > 1 ? `{${values.join(",")}}` : (values[0] ?? "");
    case "queryparam":
      return values.map((v) => `var-${r.name}=${encodeURIComponent(v)}`).join("&");
    case "percentencode":
      return encodeURIComponent(values.join(","));
    case "text":
      return values.join(" + ");
    case "regex": {
      const escaped = values.map((v) => v.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"));
      return escaped.length > 1 ? `(${escaped.join("|")})` : (escaped[0] ?? "");
    }
    default:
      break;
  }
  // Grafana's default for Prometheus and Loki: a multi-value or All-capable
  // variable is written for =~, so its values are regex-escaped and joined.
  if (REGEX_DATASOURCES.has(dsType) && (r.multi || r.includeAll)) {
    const escaped = values.map(regexEscape);
    return escaped.length > 1 ? `(${escaped.join("|")})` : (escaped[0] ?? "");
  }
  if (values.length > 1) return `{${values.join(",")}}`;
  return values[0] ?? "";
};

/** Replace every variable this resolution knows; leave built-ins and unknowns as they are. */
export const interpolate = (
  text: string,
  resolved: Map<string, Resolved>,
  dsType: string,
  builtins: Record<string, string> = {},
): string =>
  text.replace(VAR_RE, (match, a, b, bFormat, c, cFormat) => {
    const name = (a ?? b ?? c) as string;
    // Own keys only: `in` would also find `constructor`, `toString`, ….
    if (Object.hasOwn(builtins, name)) return builtins[name] as string;
    const r = resolved.get(name);
    if (!r) return match;
    return formatValue(r, (bFormat ?? cFormat) as string | undefined, dsType);
  });

/** Interpolate every string inside a target, recursively; `datasource` is resolved separately. */
export const interpolateTarget = (
  target: Target,
  resolved: Map<string, Resolved>,
  dsType: string,
  builtins: Record<string, string>,
): Target => {
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return interpolate(value, resolved, dsType, builtins);
    if (Array.isArray(value)) return value.map(walk);
    if (isRecord(value))
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    return value;
  };
  const { datasource, ...rest } = target;
  return { ...(walk(rest) as Target), ...(datasource !== undefined ? { datasource } : {}) };
};

// ── Datasources ─────────────────────────────────────────────────────────────

export const MIXED = "-- Mixed --";
export const EXPRESSION = "__expr__";

export type DsResolution =
  | { kind: "datasource"; ds: Datasource }
  | { kind: "mixed" }
  | { kind: "expression" };

export const byNameOrUid = (list: Datasource[], key: string): Datasource | undefined =>
  list.find((d) => d.uid === key) ?? list.find((d) => d.name === key);

export const defaultDatasource = (list: Datasource[], type?: string): Datasource | undefined => {
  const pool = type ? list.filter((d) => d.type === type) : list;
  return pool.find((d) => d.isDefault) ?? (type ? pool[0] : undefined);
};

/** Resolve a datasource reference from a panel, a target or a variable. */
export const resolveDatasource = (
  ref: DsRef,
  resolved: Map<string, Resolved>,
  list: Datasource[],
  fallback?: DsResolution,
): DsResolution => {
  const key = formatDsRef(ref);
  const type = isRecord(ref) && typeof ref.type === "string" ? ref.type : undefined;
  if (key === MIXED || type === "mixed") return { kind: "mixed" };
  if (key === EXPRESSION || type === EXPRESSION) return { kind: "expression" };
  // `{type: "loki"}` with no uid is the default of that type. formatDsRef
  // shows the type there, which reads well in a summary but is not a uid.
  const uidless = isRecord(ref) && !ref.uid;
  if (key === undefined || key === "default" || uidless) {
    if (fallback && key === undefined) return fallback;
    const pluginType = type === "datasource" ? undefined : type;
    const ds = defaultDatasource(list, pluginType);
    if (ds) return { kind: "datasource", ds };
    throw new ArgError(
      pluginType
        ? `This panel uses the default ${pluginType} datasource, and Grafana has none.`
        : "This panel uses the default datasource, and Grafana has none set.",
    );
  }
  const names = referencedNames(key);
  if (names.length) {
    const r = resolved.get(names[0] as string);
    if (r?.datasource) return { kind: "datasource", ds: r.datasource };
    throw new ArgError(
      `The datasource is the variable ${key}, which did not resolve. Pass its uid in vars, ` +
        `e.g. {"${names[0]}": "<datasource uid>"}; grafana_list_datasources lists them.`,
    );
  }
  const ds = byNameOrUid(list, key);
  if (ds) return { kind: "datasource", ds };
  // `-- Grafana --` (random walk, annotations) and plugins hidden from the
  // list: send the reference as it is and let Grafana answer.
  return { kind: "datasource", ds: { uid: key, name: key, type: type ?? "unknown" } };
};

// ── Variable resolution ─────────────────────────────────────────────────────

/**
 * `label_values(label)` or `label_values(selector, label)`, the Prometheus and
 * Loki forms; a Loki variable saved by the query editor is an object
 * `{label, stream}` instead.
 */
export const parseLabelValuesQuery = (
  v: Variable,
): { label: string; selector?: string } | undefined => {
  if (isRecord(v.query) && typeof v.query.label === "string" && v.query.label) {
    const stream =
      typeof v.query.stream === "string" && v.query.stream ? v.query.stream : undefined;
    return { label: v.query.label, ...(stream ? { selector: stream } : {}) };
  }
  const q = variableQuery(v)?.trim();
  const m = q && /^label_values\(\s*(?:(.*),\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\)$/s.exec(q);
  if (!m) return undefined;
  return { label: m[2] as string, ...(m[1]?.trim() ? { selector: m[1].trim() } : {}) };
};

/** Grafana's variable `regex`: a filter, and when it has a capture group, the value is the group. */
const applyRegex = (values: string[], regex: string | undefined): string[] => {
  if (!regex) return values;
  const m = /^\/(.*)\/([gimsuy]*)$/s.exec(regex);
  let re: RegExp;
  try {
    re = m ? new RegExp(m[1] as string, (m[2] as string).replace("g", "")) : new RegExp(regex);
  } catch {
    return values;
  }
  const out: string[] = [];
  for (const v of values) {
    const match = re.exec(v);
    if (!match) continue;
    out.push(match.groups?.value ?? match[1] ?? v);
  }
  return [...new Set(out)];
};

/** The first number in a value, for the numeric sorts. */
const firstNumber = (s: string): number => Number(/-?\d+(\.\d+)?/.exec(s)?.[0] ?? Number.NaN);

const sortValues = (values: string[], sort: number | undefined): string[] => {
  switch (sort) {
    case 1:
      return values.toSorted();
    case 2:
      return values.toSorted().toReversed();
    case 3:
      return values.toSorted((a, b) => firstNumber(a) - firstNumber(b));
    case 4:
      return values.toSorted((a, b) => firstNumber(b) - firstNumber(a));
    case 5:
      return values.toSorted((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
    case 6:
      return values.toSorted((a, b) => b.localeCompare(a, undefined, { sensitivity: "base" }));
    default:
      return values;
  }
};

/** Comma-separated `custom`/`interval` options, where an option may be `text : value`. */
const listOptions = (query: string | undefined): string[] =>
  (query ?? "")
    .split(/,(?![^{]*\})/)
    .map((o) => o.trim())
    .filter(Boolean)
    .map((o) => {
      const kv = /^(.*?)\s+:\s+(.*)$/.exec(o);
      return kv ? (kv[2] as string) : o;
    });

/** The variables a set of strings depends on, followed through variable queries. */
export const neededVariables = (texts: string[], variables: Variable[]): Set<string> => {
  const byName = new Map(variables.map((v) => [v.name, v]));
  const needed = new Set<string>();
  const queue = texts.flatMap(referencedNames);
  while (queue.length) {
    const name = queue.pop() as string;
    if (needed.has(name) || !byName.has(name)) continue;
    needed.add(name);
    const v = byName.get(name) as Variable;
    const q = variableQuery(v);
    if (q) queue.push(...referencedNames(q));
    if (isRecord(v.query) && typeof v.query.stream === "string") {
      queue.push(...referencedNames(v.query.stream));
    }
    const ds = formatDsRef(v.datasource);
    if (ds) queue.push(...referencedNames(ds));
  }
  return needed;
};

const base = (v: Variable) => ({
  name: v.name,
  multi: v.multi === true,
  includeAll: v.includeAll === true,
  ...(v.allValue ? { allValue: v.allValue } : {}),
});

/**
 * Resolve the variables `needed`, in dashboard order (which is dependency
 * order: Grafana itself refuses a variable that refers to a later one).
 */
export const resolveVariables = async (
  variables: Variable[],
  needed: Set<string>,
  overrides: Record<string, string | string[]>,
  deps: VariableDeps,
): Promise<Map<string, Resolved>> => {
  const resolved = new Map<string, Resolved>();
  const unresolved: string[] = [];

  for (const v of variables) {
    if (!needed.has(v.name)) continue;
    const override = overrides[v.name];
    const saved = v.current?.value;

    if (v.type === "datasource") {
      const pick = override ?? (asValues(saved)[0] ? saved : undefined);
      const key = asValues(pick)[0];
      const pluginType = typeof v.query === "string" ? v.query : undefined;
      const ds =
        key && key !== "default"
          ? byNameOrUid(deps.datasources, key)
          : defaultDatasource(deps.datasources, pluginType);
      if (!ds) {
        unresolved.push(`${v.name} (no ${pluginType ?? ""} datasource "${key ?? "default"}")`);
        continue;
      }
      resolved.set(v.name, {
        ...base(v),
        values: [ds.uid],
        all: false,
        datasource: ds,
        from: override !== undefined ? "vars" : key ? "saved" : "default",
      });
      continue;
    }

    if (override !== undefined) {
      resolved.set(v.name, {
        ...base(v),
        values: asValues(override),
        all: isAll(override),
        from: "vars",
      });
      continue;
    }

    if (v.type === "constant") {
      resolved.set(v.name, {
        ...base(v),
        values: asValues(variableQuery(v)),
        all: false,
        from: "constant",
      });
      continue;
    }

    if (asValues(saved).length) {
      const values = asValues(saved).map((s) =>
        v.type === "interval" && s === "auto" ? "$__interval" : s,
      );
      resolved.set(v.name, { ...base(v), values, all: isAll(saved), from: "saved" });
      continue;
    }

    // No saved value: Grafana selects the first option, and "All" is first
    // when the variable has one.
    if (v.includeAll) {
      resolved.set(v.name, { ...base(v), values: [], all: true, from: "all" });
      continue;
    }

    if (v.type === "custom" || v.type === "interval" || v.type === "textbox") {
      const first =
        v.type === "textbox" ? asValues(variableQuery(v))[0] : listOptions(variableQuery(v))[0];
      if (first !== undefined) {
        resolved.set(v.name, {
          ...base(v),
          values: [v.type === "interval" && first === "auto" ? "$__interval" : first],
          all: false,
          from: "default",
        });
        continue;
      }
    }

    if (v.type === "query") {
      const parsed = parseLabelValuesQuery(v);
      if (!parsed) {
        unresolved.push(
          `${v.name} (its query is not label_values(...), which is all this server runs)`,
        );
        continue;
      }
      const dsRes = resolveDatasource(v.datasource ?? null, resolved, deps.datasources);
      if (dsRes.kind !== "datasource") {
        unresolved.push(`${v.name} (no datasource to run its query on)`);
        continue;
      }
      const selector = parsed.selector
        ? interpolate(parsed.selector, resolved, dsRes.ds.type)
        : undefined;
      const values = sortValues(
        applyRegex(await deps.labelValues(dsRes.ds, parsed.label, selector), v.regex),
        v.sort,
      );
      // No values is an answer, not a failure: Grafana then selects "None",
      // whose value is the empty string. The mixins rely on it — on a
      // single-cluster install `cluster` has no values, and `cluster=""`
      // matches every series that has no cluster label.
      resolved.set(v.name, { ...base(v), values: [values[0] ?? ""], all: false, from: "query" });
      continue;
    }

    unresolved.push(`${v.name} (a ${v.type} variable with no saved value)`);
  }

  if (unresolved.length) {
    throw new ArgError(
      `Could not resolve the dashboard variable(s) ${unresolved.join(", ")}. Pass them in vars, e.g. ` +
        `{"${unresolved[0]?.split(" ")[0]}": "value"}; grafana_list_labels lists the values a label takes.`,
    );
  }
  return resolved;
};
