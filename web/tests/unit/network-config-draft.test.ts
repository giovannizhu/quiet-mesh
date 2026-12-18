import {
  addConfigRow,
  ApiError,
  configDraft,
  configSaveFailure,
  readConfigDraft,
  type NetworkConfig,
} from "@/domain";

const config: NetworkConfig = {
  name: "example-lab",
  private: true,
  enableBroadcast: true,
  mtu: 2800,
  multicastLimit: 32,
  v4AssignMode: { zt: true },
  v6AssignMode: { zt: false, "6plane": false, rfc4193: true },
  routes: [
    { target: "192.0.2.0/24", via: null },
    { target: "198.51.100.0/24", via: "192.0.2.10" },
  ],
  ipAssignmentPools: [{ ipRangeStart: "192.0.2.1", ipRangeEnd: "192.0.2.254" }],
  dns: { domain: "lab.example.com", servers: ["192.0.2.53", "2001:db8::53"] },
  rules: [{ type: "ACTION_ACCEPT" }],
  capabilities: [],
  tags: [],
};

const rejection = (code: string, details: ConstructorParameters<typeof ApiError>[0]["details"] = {}, status = 422) =>
  new ApiError({ status, code, message: "no", requestId: "req-1", details });

describe("network config draft", () => {
  it("starts from the config as text, with no changes and no problems", () => {
    const draft = configDraft(config);
    expect(draft).toMatchObject({
      name: "example-lab",
      mtu: "2800",
      multicastLimit: "32",
      dnsDomain: "lab.example.com",
      dnsServers: "192.0.2.53, 2001:db8::53",
    });
    expect(draft.routes.map(({ first, second }) => [first, second])).toEqual([["192.0.2.0/24", ""], ["198.51.100.0/24", "192.0.2.10"]]);
    expect(readConfigDraft(draft, config)).toMatchObject({ changed: [], changes: {}, problems: [] });
  });

  it("collects only the changed fields, in display order", () => {
    const draft = { ...configDraft(config), enableBroadcast: false, mtu: " 1400 ", name: " renamed " };
    const reading = readConfigDraft(draft, config);
    expect(reading.changed).toEqual(["name", "mtu", "enableBroadcast"]);
    expect(reading.changes).toEqual({ name: "renamed", mtu: 1400, enableBroadcast: false });
  });

  it("reads a route without a gateway as a route on this Network, and splits DNS servers on commas and spaces", () => {
    let draft = addConfigRow(configDraft(config), "routes");
    draft = { ...draft, routes: draft.routes.map((row, index) => index === 2 ? { ...row, first: " 203.0.113.0/24 ", second: " " } : row) };
    draft = { ...draft, dnsServers: "192.0.2.53,192.0.2.54  2001:db8::54" };
    expect(readConfigDraft(draft, config).changes).toEqual({
      routes: [...config.routes, { target: "203.0.113.0/24", via: null }],
      dns: { domain: "lab.example.com", servers: ["192.0.2.53", "192.0.2.54", "2001:db8::54"] },
    });
  });

  it("clears DNS when both domain and servers are empty", () => {
    const draft = { ...configDraft(config), dnsDomain: " ", dnsServers: "" };
    expect(readConfigDraft(draft, config)).toMatchObject({ changes: { dns: null }, problems: [] });
  });

  it("gives every added row its own key", () => {
    const draft = addConfigRow(addConfigRow(configDraft(config), "pools"), "pools");
    const keys = [...draft.routes, ...draft.pools].map((row) => row.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(draft.pools.slice(1).map(({ first, second }) => [first, second])).toEqual([["", ""], ["", ""]]);
  });

  it("finds whole numbers, incomplete DNS and empty rows before asking the backend", () => {
    let draft = addConfigRow(addConfigRow(configDraft(config), "routes"), "pools");
    draft = { ...draft, mtu: "big", multicastLimit: "1e3", dnsServers: "" };
    draft = { ...draft, pools: draft.pools.map((row, index) => index === 1 ? { ...row, first: "192.0.2.1" } : row) };
    expect(readConfigDraft(draft, config).problems).toEqual([
      { field: "routes", index: 2, code: "required" },
      { field: "ipAssignmentPools", index: 1, code: "required" },
      { field: "dns", code: "dns_incomplete" },
      { field: "mtu", code: "invalid_integer" },
      { field: "multicastLimit", code: "invalid_integer" },
    ]);
  });
});

describe("network config save failure", () => {
  it("locates a backend rejection to its field or row, with the affected Members", () => {
    const members = [{ nodeId: "a1b2c3d4e5", ips: ["192.0.2.10"] }];
    expect(configSaveFailure(rejection("invalid_config_field", { field: "routes", index: 1 }, 400))).toEqual({
      kind: "located", problem: { field: "routes", index: 1, code: "invalid_config_field", members: undefined },
    });
    expect(configSaveFailure(rejection("members_outside_routes", { field: "routes", members }))).toEqual({
      kind: "located", problem: { field: "routes", index: undefined, code: "members_outside_routes", members },
    });
    for (const [code, field] of [["managed_route_removed", "routes"], ["pool_outside_routes", "ipAssignmentPools"], ["dns_incomplete", "dns"]]) {
      expect(configSaveFailure(rejection(code!, { field }))).toMatchObject({ kind: "located", problem: { field, code } });
    }
  });

  it("does not locate a rejection without a known code and an editable field", () => {
    const unknownField = rejection("invalid_config_field", { field: "rules" });
    expect(configSaveFailure(unknownField)).toEqual({ kind: "other", error: unknownField });
    const unknownCode = rejection("something_else", { field: "mtu" });
    expect(configSaveFailure(unknownCode)).toEqual({ kind: "other", error: unknownCode });
  });

  it("tells a revision conflict and a read-back mismatch apart from other failures", () => {
    expect(configSaveFailure(rejection("revision_conflict", {}, 409))).toEqual({ kind: "conflict" });
    expect(configSaveFailure(rejection("controller_state_mismatch", {}, 502))).toEqual({ kind: "mismatch" });
    const offline = new TypeError("offline");
    expect(configSaveFailure(offline)).toEqual({ kind: "other", error: offline });
  });
});
