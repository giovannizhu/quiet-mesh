import { ApiError } from "@/domain";
import { decodeAdminAuditPage, decodeAuditPage, decodeCapabilities, HttpApiClient, HttpPortalApiClient } from "@/api";
import { MockApiClient } from "@/api/mock-client";
import { MockPortalApiClient } from "@/api/mock-portal-client";

const networkId = "deadbeef00c0ffee";

const memberEvent = {
  id: "m:42",
  source: "member",
  timestampMs: 1_700_000_000_000,
  type: "member.updated",
  nodeId: "a1b2c3d4e5",
  changedFields: ["ipAssignments", "name"],
  requestId: "req-42",
  actor: "owner",
};

const registryEvent = {
  id: "r:3f2a8a3c-6d2e-4a8f-9f61-0d8e1f6b2c11",
  source: "registry",
  timestampMs: 1_699_000_000_000,
  type: "network.password_changed",
  actor: "owner",
};

/** An event as recorded before audit events named their actor. */
function withoutActor(event: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(event).filter(([key]) => key !== "actor"));
}

const mergedCursor = "42.1699000000000~3f2a8a3c-6d2e-4a8f-9f61-0d8e1f6b2c11";

describe("audit API contract", () => {
  it("decodes a merged audit page, its opaque cursor and the member audit state", () => {
    expect(decodeAuditPage({
      events: [memberEvent, registryEvent],
      nextCursor: mergedCursor,
      memberAudit: "available",
      requestId: "r",
    })).toEqual({ events: [memberEvent, registryEvent], nextCursor: mergedCursor, memberAudit: "available" });
    expect(decodeAuditPage({ events: [], nextCursor: null, memberAudit: "unsupported" }))
      .toEqual({ events: [], nextCursor: null, memberAudit: "unsupported" });
  });

  it.each([
    [{ events: [{ ...memberEvent, type: "member.exploded" }], nextCursor: null, memberAudit: "available" }, /type/],
    [{ events: [{ ...memberEvent, type: "network.password_changed" }], nextCursor: null, memberAudit: "available" }, /type/],
    [{ events: [{ ...registryEvent, type: "member.approved" }], nextCursor: null, memberAudit: "available" }, /type/],
    [{ events: [{ ...registryEvent, type: "network.created" }], nextCursor: null, memberAudit: "available" }, /type/],
    [{ events: [{ ...memberEvent, source: "elsewhere" }], nextCursor: null, memberAudit: "available" }, /source/],
    [{ events: [{ ...memberEvent, nodeId: "NOT-A-NODE" }], nextCursor: null, memberAudit: "available" }, /nodeId/],
    [{ events: [{ ...memberEvent, id: 42 }], nextCursor: null, memberAudit: "available" }, /id/],
    [{ events: [{ ...memberEvent, timestampMs: "yesterday" }], nextCursor: null, memberAudit: "available" }, /timestampMs/],
    [{ events: [{ ...memberEvent, changedFields: "name" }], nextCursor: null, memberAudit: "available" }, /changedFields/],
    [{ events: [{ ...memberEvent, changedFields: ["198.51.100.8"] }], nextCursor: null, memberAudit: "available" }, /changedFields/],
    [{ events: [memberEvent], nextCursor: "next page", memberAudit: "available" }, /nextCursor/],
    [{ events: [memberEvent], memberAudit: "available" }, /nextCursor/],
    [{ events: [memberEvent], nextCursor: null, memberAudit: "maybe" }, /memberAudit/],
    [{ nextCursor: null, memberAudit: "available" }, /events/],
  ])("rejects a malformed audit page %#", (value, field) => {
    expect(() => decodeAuditPage(value)).toThrowError(ApiError);
    expect(() => decodeAuditPage(value)).toThrowError(field);
  });

  it("drops values from an event, keeping only field names", () => {
    const decoded = decodeAuditPage({
      events: [
        { ...memberEvent, name: "Laptop", physicalIp: "198.51.100.8" },
        { ...registryEvent, maskedNetworkId: "************ffee", nodeId: "a1b2c3d4e5" },
      ],
      nextCursor: null,
      memberAudit: "available",
    });
    expect(decoded.events).toEqual([memberEvent, registryEvent]);
  });

  it("decodes who made a change, reading an old event or an unknown actor as unrecorded", () => {
    const oldMemberEvent = withoutActor(memberEvent);
    const oldRegistryEvent = withoutActor(registryEvent);
    const decoded = decodeAuditPage({
      events: [
        memberEvent,
        { ...memberEvent, id: "m:43", actor: "admin" },
        { ...memberEvent, id: "m:44", actor: "system" },
        { ...memberEvent, id: "m:45", actor: null },
        { ...memberEvent, id: "m:46", actor: "root" },
        { ...oldMemberEvent, id: "m:47" },
        { ...oldRegistryEvent },
      ],
      nextCursor: null,
      memberAudit: "available",
    });
    expect(decoded.events.map((event) => event.actor)).toEqual(["owner", "admin", "system", null, null, null, null]);
  });

  it("decodes declared capabilities", () => {
    expect(decodeCapabilities({ capabilities: ["audit", "notYetKnown"] })).toEqual(["audit", "notYetKnown"]);
    expect(() => decodeCapabilities({ capabilities: "audit" })).toThrowError(/capabilities/);
    expect(() => decodeCapabilities({})).toThrowError(/capabilities/);
  });

  it("sends only the provided audit filters to the network-scoped route", async () => {
    const page = { events: [memberEvent], nextCursor: null, memberAudit: "available" };
    const request = vi.fn<typeof fetch>(async () => Response.json(page));
    const client = new HttpApiClient(networkId, request);

    await expect(client.auditEvents()).resolves.toEqual(page);
    expect(request).toHaveBeenLastCalledWith(`/api/network/${networkId}/audit`, expect.objectContaining({ credentials: "same-origin" }));

    await client.auditEvents({
      types: ["member.approved", "network.password_changed"],
      sinceMs: 100,
      untilMs: 200,
      nodeId: "A1B2C3D4E5",
      cursor: mergedCursor,
      limit: 25,
    });
    expect(request).toHaveBeenLastCalledWith(
      `/api/network/${networkId}/audit?type=member.approved%2Cnetwork.password_changed&since=100&until=200&nodeId=a1b2c3d4e5&cursor=42.1699000000000%7E3f2a8a3c-6d2e-4a8f-9f61-0d8e1f6b2c11&limit=25`,
      expect.anything(),
    );
  });

  it("reads capabilities from the network-scoped route", async () => {
    const request = vi.fn<typeof fetch>(async () => Response.json({ capabilities: ["audit"] }));
    await expect(new HttpApiClient(networkId, request).capabilities()).resolves.toEqual(["audit"]);
    expect(request).toHaveBeenCalledWith(`/api/network/${networkId}/capabilities`, expect.anything());
  });
});

const adminEvent = {
  id: "3f2a8a3c-6d2e-4a8f-9f61-0d8e1f6b2c11",
  type: "grant.claim.issued",
  timestampMs: 1_700_000_000_000,
  maskedNetworkId: "************ffee",
  privateLabel: "Lab",
  actor: "admin",
};

describe("Admin audit API contract", () => {
  it("decodes a Registry audit page, keeping only documented fields", () => {
    expect(decodeAdminAuditPage({
      events: [{ ...adminEvent, networkId: "deadbeef00c0ffee", publicRef: "x" }, { ...adminEvent, maskedNetworkId: null, privateLabel: null }],
      nextCursor: "1700000000000~3f2a8a3c-6d2e-4a8f-9f61-0d8e1f6b2c11",
    })).toEqual({
      events: [adminEvent, { ...adminEvent, maskedNetworkId: null, privateLabel: null }],
      nextCursor: "1700000000000~3f2a8a3c-6d2e-4a8f-9f61-0d8e1f6b2c11",
    });
  });

  it("decodes who made a Registry change, reading an old event or an unknown actor as unrecorded", () => {
    const oldEvent = withoutActor(adminEvent);
    const decoded = decodeAdminAuditPage({
      events: [adminEvent, { ...adminEvent, actor: "owner" }, { ...adminEvent, actor: "system" }, { ...adminEvent, actor: "Admin" }, oldEvent],
      nextCursor: null,
    });
    expect(decoded.events.map((event) => event.actor)).toEqual(["admin", "owner", "system", null, null]);
  });

  it.each([
    [{ events: [{ ...adminEvent, type: "member.approved" }], nextCursor: null }, /type/],
    [{ events: [{ ...adminEvent, maskedNetworkId: "deadbeef00c0ffee" }], nextCursor: null }, /maskedNetworkId/],
    [{ events: [adminEvent], nextCursor: "bad cursor" }, /nextCursor/],
  ])("rejects a malformed Registry audit page %#", (value, field) => {
    expect(() => decodeAdminAuditPage(value)).toThrowError(field);
  });

  it("queries the Admin audit route with only the provided filters", async () => {
    const request = vi.fn<typeof fetch>(async () => Response.json({ events: [adminEvent], nextCursor: null }));
    const client = new HttpPortalApiClient(request);
    await expect(client.adminAuditEvents()).resolves.toEqual({ events: [adminEvent], nextCursor: null });
    expect(request).toHaveBeenLastCalledWith("/api/admin/audit", expect.objectContaining({ credentials: "same-origin" }));
    await client.adminAuditEvents({ types: ["network.created", "network.deleted"], sinceMs: 5, cursor: "9~abc", limit: 10 });
    expect(request).toHaveBeenLastCalledWith(
      "/api/admin/audit?type=network.created%2Cnetwork.deleted&since=5&cursor=9%7Eabc&limit=10",
      expect.anything(),
    );
  });
});

describe("mock audit", () => {
  it("records successful member changes newest first and filters by type", async () => {
    const client = new MockApiClient();
    expect(await client.capabilities()).toContain("audit");
    const before = (await client.auditEvents()).events.length;

    await client.update("b1c2d3e4f5", { name: "Renamed" });
    await client.approve("a1b2c3d4e5", { ip: "192.0.2.30" });
    await expect(client.delete("deadbeef00")).rejects.toMatchObject({ status: 403 });

    const all = await client.auditEvents();
    expect(all.events).toHaveLength(before + 2);
    expect(all.events.slice(0, 2).map((event) => event.source === "member" ? [event.type, event.nodeId, event.changedFields] : null)).toEqual([
      ["member.approved", "a1b2c3d4e5", ["authorized", "ipAssignments"]],
      ["member.updated", "b1c2d3e4f5", ["name"]],
    ]);
    expect(all.events.slice(0, 2).map((event) => event.actor)).toEqual(["owner", "owner"]);
    const approvals = await client.auditEvents({ types: ["member.approved"] });
    expect(approvals.events.length).toBeGreaterThan(0);
    expect(approvals.events.every((event) => event.type === "member.approved")).toBe(true);
    expect(JSON.stringify(all)).not.toContain("192.0.2.30");
    expect(JSON.stringify(all)).not.toContain("Renamed");
  });

  it("merges Registry events into the timeline and pages with a cursor", async () => {
    const client = new MockApiClient();
    const all = await client.auditEvents();
    expect(all.events.some((event) => event.source === "registry")).toBe(true);
    const first = await client.auditEvents({ limit: 1 });
    expect(first.events).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    const second = await client.auditEvents({ limit: 1, cursor: first.nextCursor! });
    expect(second.events[0]!.timestampMs).toBeLessThanOrEqual(first.events[0]!.timestampMs);
    expect(second.events[0]!.id).not.toBe(first.events[0]!.id);
  });

  it("keeps Registry events for a backend that predates capabilities", async () => {
    const client = new MockApiClient("legacy-backend");
    expect(await client.capabilities()).toEqual([]);
    const page = await client.auditEvents();
    expect(page.memberAudit).toBe("unsupported");
    expect(page.events.length).toBeGreaterThan(0);
    expect(page.events.every((event) => event.source === "registry")).toBe(true);
  });
});

describe("mock Admin audit", () => {
  it("lists Registry lifecycle events, recording new ones newest first", async () => {
    const client = new MockPortalApiClient();
    await expect(client.adminAuditEvents()).rejects.toMatchObject({ status: 401 });
    await client.adminLogin("quiet-admin");
    const before = await client.adminAuditEvents();
    expect(before.events.length).toBeGreaterThan(0);
    await client.createNetwork({ networkId: "0123456789abcdef", privateLabel: "Lab" });
    const after = await client.adminAuditEvents();
    expect(after.events[0]).toMatchObject({ type: "network.created", maskedNetworkId: "************cdef", privateLabel: "Lab" });
    const created = await client.adminAuditEvents({ types: ["network.created"] });
    expect(created.events.every((event) => event.type === "network.created")).toBe(true);
  });
});
