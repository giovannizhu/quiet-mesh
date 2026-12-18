import { ApiError } from "@/domain";
import { decodeApiError, decodeNetworkConfigSnapshot, HttpApiClient } from "@/api";
import { MockApiClient } from "@/api/mock-client";

const networkId = "deadbeef00c0ffee";

const rawConfig = {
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
  capabilities: [{ id: 1, rules: [] }],
  tags: [{ id: 100, default: 0 }],
};

const rawSnapshot = { networkId, revision: "a".repeat(64), config: rawConfig, requestId: "req-1" };

describe("network config API contract", () => {
  it("decodes the config and its revision", () => {
    expect(decodeNetworkConfigSnapshot(rawSnapshot)).toEqual({ revision: "a".repeat(64), config: rawConfig });
  });

  it("decodes unset DNS as null", () => {
    expect(decodeNetworkConfigSnapshot({ ...rawSnapshot, config: { ...rawConfig, dns: null } }).config.dns).toBeNull();
  });

  it("keeps only the documented fields", () => {
    const decoded = decodeNetworkConfigSnapshot({
      ...rawSnapshot,
      config: {
        ...rawConfig,
        authTokens: [{ token: "never-shown" }],
        routes: [{ target: "192.0.2.0/24", via: null, flags: 1 }],
        dns: { domain: "lab.example.com", servers: [], extra: true },
      },
    });
    expect(Object.keys(decoded.config).sort()).toEqual(Object.keys(rawConfig).sort());
    expect(decoded.config.routes).toEqual([{ target: "192.0.2.0/24", via: null }]);
    expect(decoded.config.dns).toEqual({ domain: "lab.example.com", servers: [] });
  });

  it.each([
    [{ ...rawSnapshot, revision: "" }, /revision/],
    [{ ...rawSnapshot, revision: "has space" }, /revision/],
    [{ ...rawSnapshot, config: undefined }, /config/],
    [{ ...rawSnapshot, config: { ...rawConfig, name: 7 } }, /name/],
    [{ ...rawSnapshot, config: { ...rawConfig, mtu: "2800" } }, /mtu/],
    [{ ...rawSnapshot, config: { ...rawConfig, multicastLimit: 1.5 } }, /multicastLimit/],
    [{ ...rawSnapshot, config: { ...rawConfig, enableBroadcast: "yes" } }, /enableBroadcast/],
    [{ ...rawSnapshot, config: { ...rawConfig, v6AssignMode: { zt: false } } }, /v6AssignMode/],
    [{ ...rawSnapshot, config: { ...rawConfig, routes: [{ target: "<script>", via: null }] } }, /routes/],
    [{ ...rawSnapshot, config: { ...rawConfig, routes: [{ target: "192.0.2.0/24" }] } }, /routes/],
    [{ ...rawSnapshot, config: { ...rawConfig, ipAssignmentPools: [{ ipRangeStart: "192.0.2.1" }] } }, /ipAssignmentPools/],
    [{ ...rawSnapshot, config: { ...rawConfig, dns: [] } }, /dns/],
    [{ ...rawSnapshot, config: { ...rawConfig, dns: { domain: "lab.example.com", servers: ["not an ip"] } } }, /dns/],
    [{ ...rawSnapshot, config: { ...rawConfig, rules: {} } }, /rules/],
    [{ ...rawSnapshot, config: { ...rawConfig, tags: null } }, /tags/],
  ])("rejects a malformed config %#", (value, field) => {
    expect(() => decodeNetworkConfigSnapshot(value)).toThrowError(ApiError);
    expect(() => decodeNetworkConfigSnapshot(value)).toThrowError(field);
  });

  it("reads the config from the network-scoped route", async () => {
    const request = vi.fn<typeof fetch>(async () => Response.json(rawSnapshot));
    await expect(new HttpApiClient(networkId, request).networkConfig()).resolves.toEqual({
      revision: "a".repeat(64),
      config: rawConfig,
    });
    expect(request).toHaveBeenCalledWith(`/api/network/${networkId}/config`, expect.anything());
  });

  it("saves changes with the expected revision and returns the new snapshot", async () => {
    const saved = { ...rawSnapshot, revision: "b".repeat(64), config: { ...rawConfig, mtu: 1400 }, changedFields: ["mtu"] };
    const request = vi.fn<typeof fetch>(async () => Response.json(saved));
    await expect(new HttpApiClient(networkId, request).updateNetworkConfig("a".repeat(64), { mtu: 1400 })).resolves.toEqual({
      revision: "b".repeat(64),
      config: { ...rawConfig, mtu: 1400 },
    });
    const [url, init] = request.mock.calls[0];
    expect(url).toBe(`/api/network/${networkId}/config`);
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(String(init?.body))).toEqual({ expectedRevision: "a".repeat(64), mtu: 1400 });
  });

  it("carries the located field and affected Members of a rejected change", async () => {
    const body = {
      error: {
        code: "members_outside_routes",
        message: "Members would be left outside every route.",
        field: "routes",
        members: [{ nodeId: "aaaaaaaaaa", ips: ["198.51.100.5"] }],
      },
      requestId: "req-2",
    };
    const request = vi.fn<typeof fetch>(async () => Response.json(body, { status: 422 }));
    const error = await new HttpApiClient(networkId, request).updateNetworkConfig("a".repeat(64), { routes: [] }).catch((caught) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 422,
      code: "members_outside_routes",
      details: { field: "routes", members: [{ nodeId: "aaaaaaaaaa", ips: ["198.51.100.5"] }] },
    });
  });

  it("keeps an index but drops malformed error details", () => {
    const located = decodeApiError(400, { error: { code: "invalid_config_field", message: "x", field: "routes", index: 2 }, requestId: "r" });
    expect(located.details).toEqual({ field: "routes", index: 2 });
    const junk = decodeApiError(422, {
      error: { code: "pool_outside_routes", message: "x", field: "<b>", index: -1, members: [{ nodeId: "zz" }] },
      requestId: "r",
    });
    expect(junk.details).toEqual({});
  });
});

describe("mock network config", () => {
  it("declares the capability and serves a representative config", async () => {
    const client = new MockApiClient();
    expect(await client.capabilities()).toContain("networkConfig");
    const snapshot = await client.networkConfig();
    expect(decodeNetworkConfigSnapshot(snapshot)).toEqual(snapshot);
    expect(snapshot.config.routes.some((route) => route.via === null)).toBe(true);
    expect(snapshot.config.routes.some((route) => route.via !== null)).toBe(true);
    expect(snapshot.config.ipAssignmentPools.length).toBeGreaterThan(0);
    expect(snapshot.config.dns?.servers.length).toBeGreaterThan(0);
    expect(snapshot.config.rules.length).toBeGreaterThan(1);
  });

  it("hands out copies, so callers cannot change the mock's state", async () => {
    const client = new MockApiClient();
    const first = await client.networkConfig();
    first.config.routes.length = 0;
    expect((await client.networkConfig()).config.routes.length).toBeGreaterThan(0);
  });

  it("is unavailable on a backend that predates the capability", async () => {
    const client = new MockApiClient("legacy-backend");
    expect(await client.capabilities()).not.toContain("networkConfig");
    await expect(client.networkConfig()).rejects.toMatchObject({ status: 404, code: "capability_unavailable" });
  });

  it("saves a change, bumps the revision and records a config audit event", async () => {
    const client = new MockApiClient();
    const before = await client.networkConfig();
    const after = await client.updateNetworkConfig(before.revision, { mtu: 1400 });
    expect(after.config.mtu).toBe(1400);
    expect(after.revision).not.toBe(before.revision);
    expect(await client.networkConfig()).toEqual(after);
    const { events } = await client.auditEvents({ types: ["config.updated"] });
    expect(events[0]).toMatchObject({ type: "config.updated", nodeId: null, changedFields: ["mtu"] });
  });

  it("rejects a stale revision as a conflict", async () => {
    const client = new MockApiClient();
    const before = await client.networkConfig();
    await client.updateNetworkConfig(before.revision, { mtu: 1400 });
    await expect(client.updateNetworkConfig(before.revision, { mtu: 1500 })).rejects.toMatchObject({ status: 409, code: "revision_conflict" });
  });

  it("rejects DNS with only one of domain and servers", async () => {
    const client = new MockApiClient();
    const { revision } = await client.networkConfig();
    await expect(client.updateNetworkConfig(revision, { dns: { domain: "lab.example.com", servers: [] } }))
      .rejects.toMatchObject({ status: 422, code: "dns_incomplete", details: { field: "dns" } });
  });
});
