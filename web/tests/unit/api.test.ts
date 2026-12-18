import { ApiError } from "@/domain";
import {
  decodeAdminNetworks,
  decodeApiError,
  decodeDeploymentInfo,
  decodeMember,
  decodeMemberSnapshot,
  decodeNetworkSession,
  decodePublicNetworks,
  decodeSetupInspection,
  HttpApiClient,
  HttpPortalApiClient,
  resolveApiMode,
} from "@/api";
import { MockApiClient } from "@/api/mock-client";

const networkId = "deadbeef00c0ffee";
const networkContext = {
  networkId,
  controllerNodeId: "deadbeef00",
  managedSubnet: "192.0.2.0/24",
  usableIpRange: { first: "192.0.2.1", last: "192.0.2.254" },
};

const rawMember = {
  nodeId: "a1b2c3d4e5", authorized: true, controller: false, protected: false, name: "Laptop", ipAssignments: [], online: true,
  deviceInfo: { virtualMac: null, physicalIp: null, os: null, architecture: null },
};

describe("API contract", () => {
  it("normalizes missing nullable fields to null", () => {
    expect(decodeMember(rawMember)).toMatchObject({
      clientVersion: null,
      creationTime: null,
      deviceInfo: { virtualMac: null, physicalIp: null, os: null, architecture: null },
      lastSeenMs: null,
      lastSeenAgoMs: null,
      latency: null,
      pathType: null,
      onlineSinceMs: null,
    });
  });

  it("decodes Online since only for an online member, and Direct / Relayed", () => {
    expect(decodeMember({ ...rawMember, pathType: "relayed", onlineSinceMs: 1_700_000_000_000 })).toMatchObject({ pathType: "relayed", onlineSinceMs: 1_700_000_000_000 });
    expect(decodeMember({ ...rawMember, online: false, pathType: "direct", onlineSinceMs: 1_700_000_000_000 })).toMatchObject({ pathType: "direct", onlineSinceMs: null });
    expect(() => decodeMember({ ...rawMember, pathType: "tunnel" })).toThrowError(/pathType/);
    expect(() => decodeMember({ ...rawMember, onlineSinceMs: "yesterday" })).toThrowError(/onlineSinceMs/);
  });

  it("rejects missing safety fields and invalid telemetry", () => {
    expect(() => decodeMember({ ...rawMember, protected: undefined })).toThrowError(ApiError);
    expect(() => decodeMember({ ...rawMember, controller: undefined })).toThrowError(ApiError);
    expect(() => decodeMember({ ...rawMember, controller: true })).toThrowError(/controller\/protected/);
    expect(() => decodeMember({ ...rawMember, nodeId: "NOT-A-NODE" })).toThrowError(/nodeId/);
    expect(() => decodeMember({ ...rawMember, deviceInfo: undefined })).toThrowError(/deviceInfo/);
    expect(() => decodeMember({ ...rawMember, deviceInfo: { ...rawMember.deviceInfo, physicalIp: undefined } })).toThrowError(/deviceInfo\.physicalIp/);
    expect(() => decodeMember({ ...rawMember, deviceInfo: { ...rawMember.deviceInfo, architecture: "" } })).toThrowError(/deviceInfo\.architecture/);
    expect(() => decodeMember({ ...rawMember, deviceInfo: { ...rawMember.deviceInfo, os: "bad\nvalue" } })).toThrowError(/deviceInfo\.os/);
    expect(() => decodeMemberSnapshot({ observedAtMs: 1, onlineWindowMs: 2, peerTelemetry: { status: "maybe" }, members: [] })).toThrowError(/peerTelemetry/);
  });

  it("flattens wire errors", () => {
    expect(decodeApiError(409, { error: { code: "state_conflict", message: "changed" }, requestId: "req-1" })).toMatchObject({ status: 409, code: "state_conflict", message: "changed", requestId: "req-1" });
    expect(decodeApiError(500, "html")).toMatchObject({ status: 500, code: "unexpected_response", requestId: "" });
  });

  it("strictly decodes multi-network public, admin, setup, and session contracts", () => {
    expect(decodePublicNetworks({
      networks: [{ publicRef: "ExampleRef0123456789ab", maskedNetworkId: "************ffee" }],
    }).networks).toHaveLength(1);
    expect(() => decodePublicNetworks({
      networks: [{ publicRef: "bad/ref", maskedNetworkId: networkId }],
    })).toThrowError(/public/);

    expect(decodeNetworkSession({
      authenticated: true,
      expiresAtMs: 123,
      context: networkContext,
    }).context).toEqual(networkContext);
    expect(() => decodeNetworkSession({
      authenticated: true,
      expiresAtMs: 123,
      context: { ...networkContext, controllerNodeId: "aaaaaaaaaa" },
    })).toThrowError(/controller/);

    expect(decodeAdminNetworks({
      networks: [{
        networkId,
        publicRef: "ExampleRef0123456789ab",
        maskedNetworkId: "************ffee",
        status: "active",
        privateLabel: "Home",
        configured: true,
        verified: true,
        revision: 3,
        createdAt: 1,
        updatedAt: 2,
        activeGrant: null,
      }],
    }).networks[0]).toMatchObject({ networkId, status: "active", configured: true });

    expect(decodeSetupInspection({
      purpose: "claim",
      maskedNetworkId: "************ffee",
      expiresAt: 123,
      preloaded: false,
    })).toMatchObject({ purpose: "claim", preloaded: false });
  });

  it("decodes Networks discovered on the Docker deployment's Controller", () => {
    expect(decodeAdminNetworks({ networks: [] })).toEqual({
      networks: [],
      discovered: [],
      discoveryUnavailable: false,
    });
    expect(decodeAdminNetworks({
      networks: [],
      discovered: [{ networkId, maskedNetworkId: "************ffee" }],
    }).discovered).toEqual([{ networkId, maskedNetworkId: "************ffee" }]);
    expect(decodeAdminNetworks({ networks: [], discovered: [], discoveryUnavailable: true }).discoveryUnavailable)
      .toBe(true);
    expect(() => decodeAdminNetworks({
      networks: [],
      discovered: [{ networkId: "not-a-network", maskedNetworkId: "************ffee" }],
    })).toThrowError(/discovered/);
  });

  it("decodes the deployment's access settings", () => {
    expect(decodeDeploymentInfo({ deployment: "docker", publicDirectory: false, insecureHttp: true })).toEqual({
      deployment: "docker",
      publicDirectory: false,
      insecureHttp: true,
    });
    expect(() => decodeDeploymentInfo({ deployment: "edge", publicDirectory: true, insecureHttp: false }))
      .toThrowError(/deployment/);
    expect(() => decodeDeploymentInfo({ deployment: "docker", publicDirectory: "no", insecureHttp: false }))
      .toThrowError(/publicDirectory/);
  });

  it("reports leftover notification config only when the delete's purge was not confirmed", async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ deleted: true, notificationPurge: "purged", purgedChannels: 2 }))
      .mockResolvedValueOnce(Response.json({ deleted: true, notificationPurge: "not_needed" }))
      .mockResolvedValueOnce(Response.json({
        deleted: true,
        notificationPurge: "failed",
        warning: "notification_channels_may_remain",
      }));
    const client = new HttpPortalApiClient(request);
    const input = { adminPassword: "admin-password-example", confirmation: networkId, revision: 3 };

    expect(await client.deleteNetwork(networkId, input)).toEqual({ notificationsMayRemain: false });
    expect(await client.deleteNetwork(networkId, input)).toEqual({ notificationsMayRemain: false });
    expect(await client.deleteNetwork(networkId, input)).toEqual({ notificationsMayRemain: true });
    expect(request).toHaveBeenCalledWith(`/api/admin/networks/${networkId}`, expect.objectContaining({ method: "DELETE" }));
  });

  it("reports leftover notification config only when a claim's purge was not confirmed", async () => {
    const context = {
      networkId,
      controllerNodeId: networkId.slice(0, 10),
      managedSubnet: "192.0.2.0/24",
      usableIpRange: { first: "192.0.2.1", last: "192.0.2.254" },
    };
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ authenticated: true, expiresAtMs: 1, context }))
      .mockResolvedValueOnce(Response.json({
        authenticated: true,
        expiresAtMs: 1,
        context,
        warning: "notification_channels_may_remain",
      }));
    const client = new HttpPortalApiClient(request);
    const input = { token: "t".repeat(43), password: "owner-password-example" };

    await expect(client.claimSetup(input)).resolves.toMatchObject({ context, notificationsMayRemain: false });
    await expect(client.claimSetup(input)).resolves.toMatchObject({ context, notificationsMayRemain: true });
  });

  it("sends the Admin Setup link token and password to the admin setup route", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ authenticated: true, expiresAtMs: 1 }));
    const client = new HttpPortalApiClient(request);

    await expect(client.adminSetup({ token: "t".repeat(43), password: "admin-password-example" }))
      .resolves.toMatchObject({ authenticated: true, context: null });

    expect(request).toHaveBeenCalledWith("/api/admin/setup", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ token: "t".repeat(43), password: "admin-password-example" }),
    }));
  });

  it("allows only explicit modes and forbids production mock", () => {
    expect(resolveApiMode("live", "production")).toBe("live");
    expect(() => resolveApiMode(undefined, "development")).toThrow(/explicitly/);
    expect(() => resolveApiMode("mock", "production")).toThrow(/forbidden/);
  });

  it("uses only same-origin /api routes and flattens HTTP failures", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      authenticated: true,
      expiresAtMs: null,
      context: networkContext,
    }));
    const client = new HttpApiClient(networkId, request);
    await expect(client.session()).resolves.toMatchObject({ authenticated: true });
    expect(request).toHaveBeenCalledWith(`/api/network/${networkId}/session`, expect.objectContaining({ credentials: "same-origin", cache: "no-store" }));

    request.mockResolvedValueOnce(Response.json({ error: { code: "state_conflict", message: "Conflict" }, requestId: "r2" }, { status: 409 }));
    await expect(client.reject("A1B2C3D4E5")).rejects.toMatchObject({ status: 409, code: "state_conflict", requestId: "r2" });
    expect(request).toHaveBeenLastCalledWith(`/api/network/${networkId}/members/a1b2c3d4e5/reject`, expect.anything());
  });

  it("binds the default browser fetch receiver", async () => {
    const request = vi.fn(function (this: unknown) {
      expect(this).toBe(globalThis);
      return Promise.resolve(Response.json({
        authenticated: true,
        expiresAtMs: null,
        context: networkContext,
      }));
    }) as typeof fetch;
    vi.stubGlobal("fetch", request);

    try {
      await expect(new HttpApiClient(networkId).session()).resolves.toMatchObject({ authenticated: true });
      expect(request).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("mock covers online, offline, unknown and triggerable failures", async () => {
    const client = new MockApiClient();
    const snapshot = await client.members();
    expect(snapshot.members.map((item) => item.online)).toEqual([true, false, true, true]);
    expect(snapshot.members.map((item) => item.pathType)).toEqual(expect.arrayContaining(["direct", "relayed", null]));
    expect(snapshot.members.filter((item) => item.online !== true).every((item) => item.onlineSinceMs === null)).toBe(true);
    expect(snapshot.members.filter((item) => item.online === true).every((item) => item.onlineSinceMs !== null)).toBe(true);
    const legacy = await new MockApiClient("legacy-backend").members();
    expect(legacy.members.every((item) => item.pathType === null && item.onlineSinceMs === null)).toBe(true);
    expect(snapshot.members.some((item) => item.protected)).toBe(true);
    expect(snapshot.members.find((item) => item.nodeId === "b1c2d3e4f5")?.deviceInfo.physicalIp).not.toBeNull();
    expect(snapshot.members.find((item) => item.controller)?.deviceInfo.virtualMac).not.toBeNull();
    client.failNext(401);
    await expect(client.members()).rejects.toMatchObject({ status: 401 });
    const unavailable = await new MockApiClient("telemetry-unavailable").members();
    expect(unavailable.peerTelemetry.status).toBe("unavailable");
    expect(unavailable.members.filter((item) => !item.controller).every((item) => item.online === null)).toBe(true);
    expect(unavailable.members.every((item) => item.deviceInfo.physicalIp === null)).toBe(true);
    expect(unavailable.members.find((item) => item.controller)?.online).toBe(true);
    expect(unavailable.members.every((item) => item.pathType === null)).toBe(true);
    await expect(new MockApiClient("missing-security-field").members()).rejects.toMatchObject({ code: "malformed_response" });
  });
});
