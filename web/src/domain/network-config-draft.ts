import {
  isApiError,
  type AffectedMember,
  type EditableConfigField,
  type NetworkConfig,
  type NetworkConfigChanges,
} from "./types";

/** One editable row of a list field; `key` is stable across edits so the row keeps its input. */
export type ConfigRowDraft = { key: number; first: string; second: string };

/** The Network config form as typed. */
export type NetworkConfigDraft = {
  name: string;
  v4: boolean;
  v6: NetworkConfig["v6AssignMode"];
  mtu: string;
  multicastLimit: string;
  enableBroadcast: boolean;
  /** `first` is the target, `second` the gateway (empty for a route on this Network). */
  routes: ConfigRowDraft[];
  /** `first` is the range start, `second` the range end. */
  pools: ConfigRowDraft[];
  dnsDomain: string;
  dnsServers: string;
  /** The key the next added row gets. */
  nextKey: number;
};

/**
 * Why a field, or one row of a list field, cannot be saved. The first three are found before asking
 * the backend; the rest are the backend's own rejection codes.
 */
export type ConfigProblemCode =
  | "invalid_integer"
  | "required"
  | "dns_incomplete"
  | "invalid_config_field"
  | "managed_route_removed"
  | "pool_outside_routes"
  | "members_outside_routes";

export type ConfigProblem = { field: EditableConfigField; index?: number; code: ConfigProblemCode; members?: AffectedMember[] };

export type ConfigDraftReading = {
  /** The changed fields, in display order. */
  changed: EditableConfigField[];
  /** What to send: the candidate value of each changed field. */
  changes: NetworkConfigChanges;
  /** The candidate value of every editable field. */
  values: Required<NetworkConfigChanges>;
  problems: ConfigProblem[];
};

export type ConfigSaveFailure =
  | { kind: "located"; problem: ConfigProblem }
  | { kind: "conflict" }
  | { kind: "mismatch" }
  | { kind: "other"; error: unknown };

/** Display order, matching the read view. */
export const CONFIG_FIELD_ORDER: readonly EditableConfigField[] = [
  "name", "v4AssignMode", "v6AssignMode", "mtu", "multicastLimit", "enableBroadcast",
  "routes", "ipAssignmentPools", "dns",
];

const LOCATED_CODES: ReadonlySet<string> = new Set<ConfigProblemCode>([
  "invalid_config_field", "managed_route_removed", "pool_outside_routes", "dns_incomplete", "members_outside_routes",
]);

export function configDraft(config: NetworkConfig): NetworkConfigDraft {
  let key = 0;
  const row = (first: string, second: string): ConfigRowDraft => ({ key: key++, first, second });
  const routes = config.routes.map((route) => row(route.target, route.via ?? ""));
  const pools = config.ipAssignmentPools.map((pool) => row(pool.ipRangeStart, pool.ipRangeEnd));
  return {
    name: config.name,
    v4: config.v4AssignMode.zt,
    v6: { ...config.v6AssignMode },
    mtu: String(config.mtu),
    multicastLimit: String(config.multicastLimit),
    enableBroadcast: config.enableBroadcast,
    routes,
    pools,
    dnsDomain: config.dns?.domain ?? "",
    dnsServers: config.dns?.servers.join(", ") ?? "",
    nextKey: key,
  };
}

/** Appends an empty row to a list field. */
export function addConfigRow(draft: NetworkConfigDraft, list: "routes" | "pools"): NetworkConfigDraft {
  return { ...draft, [list]: [...draft[list], { key: draft.nextKey, first: "", second: "" }], nextKey: draft.nextKey + 1 };
}

/** The draft's candidate values against the current config, and the problems found before asking the backend. */
export function readConfigDraft(draft: NetworkConfigDraft, config: NetworkConfig): ConfigDraftReading {
  const problems: ConfigProblem[] = [];
  const integer = (field: "mtu" | "multicastLimit", raw: string) => {
    const trimmed = raw.trim();
    if (/^[0-9]{1,9}$/.test(trimmed)) return Number(trimmed);
    problems.push({ field, code: "invalid_integer" });
    return 0;
  };
  const routes = draft.routes.map((entry, index) => {
    const target = entry.first.trim();
    if (!target) problems.push({ field: "routes", index, code: "required" });
    return { target, via: entry.second.trim() || null };
  });
  const ipAssignmentPools = draft.pools.map((entry, index) => {
    const ipRangeStart = entry.first.trim();
    const ipRangeEnd = entry.second.trim();
    if (!ipRangeStart || !ipRangeEnd) problems.push({ field: "ipAssignmentPools", index, code: "required" });
    return { ipRangeStart, ipRangeEnd };
  });
  const domain = draft.dnsDomain.trim();
  const servers = draft.dnsServers.split(/[\s,]+/).filter(Boolean);
  if (!domain !== (servers.length === 0)) problems.push({ field: "dns", code: "dns_incomplete" });
  const values: Required<NetworkConfigChanges> = {
    name: draft.name.trim(),
    v4AssignMode: { zt: draft.v4 },
    v6AssignMode: { ...draft.v6 },
    mtu: integer("mtu", draft.mtu),
    multicastLimit: integer("multicastLimit", draft.multicastLimit),
    enableBroadcast: draft.enableBroadcast,
    routes,
    ipAssignmentPools,
    dns: domain || servers.length ? { domain, servers } : null,
  };
  const changed = CONFIG_FIELD_ORDER.filter((field) => JSON.stringify(values[field]) !== JSON.stringify(config[field]));
  const changes = Object.fromEntries(changed.map((field) => [field, values[field]])) as NetworkConfigChanges;
  return { changed, changes, values, problems };
}

/** What a failed save means for the form: a problem to show at a field, a stale revision, a read-back mismatch, or anything else. */
export function configSaveFailure(error: unknown): ConfigSaveFailure {
  if (!isApiError(error)) return { kind: "other", error };
  if (error.code === "revision_conflict") return { kind: "conflict" };
  if (error.code === "controller_state_mismatch") return { kind: "mismatch" };
  const field = error.details.field as EditableConfigField | undefined;
  if (LOCATED_CODES.has(error.code) && field && CONFIG_FIELD_ORDER.includes(field)) {
    return {
      kind: "located",
      problem: { field, index: error.details.index, code: error.code as ConfigProblemCode, members: error.details.members },
    };
  }
  return { kind: "other", error };
}
