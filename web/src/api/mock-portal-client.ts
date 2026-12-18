import {
  ApiError,
  type AdminAuditEventType,
  type AuditActor,
  type AdminAuditPage,
  type AdminAuditQuery,
  type AdminNetwork,
  type AdminNetworkDirectory,
  type ClaimedSession,
  type DeploymentInfo,
  type IssuedGrant,
  type NetworkDeletion,
  type PortalApi,
  type PublicNetworkDirectory,
  type Session,
  type SetupInspection,
  type SetupPurpose,
} from "@/domain/types";
import { normalizeNetworkId } from "@/domain/validation";
import { mockNetworkContext, setMockNetworkAuthenticated } from "./mock-client";

const adminSessionKey = "zt.quiet-mesh.mock-admin-session";
const publicRef = "ExampleRef0123456789ab";

function adminAuthenticated(): boolean {
  return typeof window !== "undefined" && window.sessionStorage.getItem(adminSessionKey) === "true";
}

function adminSession(authenticated: boolean): Session {
  return {
    authenticated,
    expiresAtMs: authenticated ? Date.now() + 28_800_000 : null,
    context: null,
  };
}

function networkSession(): Session {
  return {
    authenticated: true,
    expiresAtMs: Date.now() + 28_800_000,
    context: mockNetworkContext,
  };
}

function initialNetwork(): AdminNetwork {
  const now = Date.now();
  return {
    networkId: mockNetworkContext.networkId,
    publicRef,
    maskedNetworkId: "************ffee",
    status: "active",
    privateLabel: "Production",
    configured: true,
    verified: true,
    revision: 1,
    createdAt: now - 86_400_000,
    updatedAt: now,
    activeGrant: null,
  };
}

/** A recorded Registry event; the Network ID stays internal and only its masked form is returned. */
type MockRegistryEntry = {
  seq: number;
  id: string;
  type: AdminAuditEventType;
  timestampMs: number;
  networkId: string;
  actor: AuditActor | null;
};

function masked(networkId: string): string {
  return `${"*".repeat(12)}${networkId.slice(-4)}`;
}

function initialAuditLog(now = Date.now()): MockRegistryEntry[] {
  const retired = "0f0e0d0c0b0a0909";
  const current = mockNetworkContext.networkId;
  return [
    { seq: 1, id: "7b1d2c3e-0000-4000-8000-000000000001", type: "network.created", timestampMs: now - 259_200_000, networkId: retired, actor: "admin" },
    { seq: 2, id: "7b1d2c3e-0000-4000-8000-000000000002", type: "network.deleted", timestampMs: now - 172_900_000, networkId: retired, actor: "admin" },
    { seq: 3, id: "7b1d2c3e-0000-4000-8000-000000000003", type: "network.created", timestampMs: now - 86_400_000, networkId: current, actor: "admin" },
    { seq: 4, id: "7b1d2c3e-0000-4000-8000-000000000004", type: "grant.claim.issued", timestampMs: now - 86_300_000, networkId: current, actor: "admin" },
    { seq: 5, id: "7b1d2c3e-0000-4000-8000-000000000005", type: "grant.claim.consumed", timestampMs: now - 86_000_000, networkId: current, actor: "owner" },
  ];
}

export class MockPortalApiClient implements PortalApi {
  private networks = [initialNetwork()];
  private auditLog = initialAuditLog();

  async deploymentInfo(): Promise<DeploymentInfo> {
    return { deployment: "cloudflare", publicDirectory: true, insecureHttp: false };
  }

  async publicNetworks(): Promise<PublicNetworkDirectory> {
    return {
      networks: this.networks
        .filter((network) => network.status === "active")
        .map(({ publicRef: ref, maskedNetworkId }) => ({ publicRef: ref, maskedNetworkId })),
    };
  }

  async adminSession(): Promise<Session> {
    return adminSession(adminAuthenticated());
  }

  async adminLogin(password: string): Promise<Session> {
    if (password !== "quiet-admin") throw this.error(401, "invalid_credentials");
    window.sessionStorage.setItem(adminSessionKey, "true");
    return adminSession(true);
  }

  async adminSetup(input: { token: string; password: string }): Promise<Session> {
    if (!input.token.includes("admin-setup")) throw this.error(410, "grant_unavailable");
    if (Array.from(input.password).length < 12) throw this.error(400, "invalid_password");
    window.sessionStorage.setItem(adminSessionKey, "true");
    return adminSession(true);
  }

  async adminLogout(): Promise<void> {
    window.sessionStorage.removeItem(adminSessionKey);
  }

  async adminNetworks(): Promise<AdminNetworkDirectory> {
    this.requireAdmin();
    return { networks: this.networks.map((network) => ({ ...network })), discovered: [], discoveryUnavailable: false };
  }

  /** Mirrors the BFF: Registry events only, newest first, with the Network's current label. */
  async adminAuditEvents(query: AdminAuditQuery = {}): Promise<AdminAuditPage> {
    this.requireAdmin();
    const limit = query.limit ?? 50;
    const position = /^([0-9]+)~([0-9]+)$/.exec(query.cursor ?? "");
    const matching = this.auditLog
      .filter((entry) => (!position || entry.timestampMs < Number(position[1])
          || (entry.timestampMs === Number(position[1]) && entry.seq < Number(position[2])))
        && (!query.types?.length || query.types.includes(entry.type))
        && (query.sinceMs === undefined || entry.timestampMs >= query.sinceMs)
        && (query.untilMs === undefined || entry.timestampMs < query.untilMs))
      .sort((left, right) => right.timestampMs - left.timestampMs || right.seq - left.seq);
    const page = matching.slice(0, limit);
    const last = page.at(-1);
    return {
      events: page.map((entry) => ({
        id: entry.id,
        type: entry.type,
        timestampMs: entry.timestampMs,
        maskedNetworkId: masked(entry.networkId),
        privateLabel: this.networks.find((network) => network.networkId === entry.networkId)?.privateLabel ?? null,
        actor: entry.actor,
      })),
      nextCursor: matching.length > limit && last ? `${last.timestampMs}~${last.seq}` : null,
    };
  }

  async createNetwork(input: { networkId: string; privateLabel: string | null }): Promise<void> {
    this.requireAdmin();
    const networkId = normalizeNetworkId(input.networkId);
    if (!networkId) throw this.error(400, "invalid_network_id");
    if (this.networks.some((network) => network.networkId === networkId)) throw this.error(409, "network_exists");
    const now = Date.now();
    const network: AdminNetwork = {
      networkId,
      publicRef: "VPMockNetworkAlias0001",
      maskedNetworkId: masked(networkId),
      status: "pending_claim",
      privateLabel: input.privateLabel,
      configured: false,
      verified: false,
      revision: 1,
      createdAt: now,
      updatedAt: now,
      activeGrant: null,
    };
    this.networks = [...this.networks, network];
    this.record("network.created", networkId);
  }

  async updateNetwork(networkId: string, input: { privateLabel: string | null; revision: number }): Promise<void> {
    this.update(networkId, input.revision, (network) => ({ ...network, privateLabel: input.privateLabel }));
    this.record("network.label_updated", networkId);
  }

  async setNetworkEnabled(networkId: string, enabled: boolean, revision: number): Promise<void> {
    this.update(networkId, revision, (network) => ({
      ...network,
      status: enabled ? "active" : "disabled",
      activeGrant: null,
    }));
    this.record(enabled ? "network.active" : "network.disabled", networkId);
  }

  async issueGrant(
    networkId: string,
    input: { purpose: SetupPurpose; adminPassword: string; revision: number },
  ): Promise<IssuedGrant> {
    this.requireAdmin();
    if (input.adminPassword !== "quiet-admin") throw this.error(403, "reauthentication_failed");
    const grant: IssuedGrant = {
      id: "MockGrantIdentifier000001",
      purpose: input.purpose,
      expiresAt: Date.now() + (input.purpose === "claim" ? 86_400_000 : 1_800_000),
      setupUrl: `${window.location.origin}/setup/#token=mock-${input.purpose}-token`,
    };
    this.update(networkId, input.revision, (network) => ({
      ...network,
      activeGrant: { id: grant.id, purpose: grant.purpose, expiresAt: grant.expiresAt },
    }));
    this.record(`grant.${input.purpose}.issued`, networkId);
    return grant;
  }

  async revokeGrant(networkId: string, grantId: string, revision: number): Promise<void> {
    this.update(networkId, revision, (network) => {
      if (network.activeGrant?.id !== grantId) throw this.error(409, "state_conflict");
      return { ...network, activeGrant: null };
    });
    this.record("grant.revoked", networkId);
  }

  async deleteNetwork(
    networkId: string,
    input: { adminPassword: string; confirmation: string; revision: number },
  ): Promise<NetworkDeletion> {
    this.requireAdmin();
    if (input.adminPassword !== "quiet-admin" || input.confirmation !== networkId) {
      throw this.error(403, "reauthentication_failed");
    }
    const current = this.requireNetwork(networkId);
    if (current.revision !== input.revision) throw this.error(409, "state_conflict");
    this.networks = this.networks.filter((network) => network.networkId !== networkId);
    this.record("network.deleted", networkId);
    return { notificationsMayRemain: false };
  }

  async loginByPublicRef(ref: string, password: string): Promise<Session> {
    if (ref !== publicRef || password !== "quiet-mesh") throw this.error(401, "invalid_credentials");
    setMockNetworkAuthenticated(true);
    return networkSession();
  }

  async inspectSetup(token: string): Promise<SetupInspection> {
    const purpose = token.includes("reset") ? "reset" : token.includes("rebind") ? "rebind" : "claim";
    return {
      purpose,
      maskedNetworkId: "************ffee",
      expiresAt: Date.now() + 1_800_000,
      preloaded: token.includes("preloaded"),
    };
  }

  async claimSetup(input: { token: string; password: string; upstreamOrigin?: string; bffBearer?: string }): Promise<ClaimedSession> {
    if (Array.from(input.password).length < 12) throw this.error(400, "invalid_password");
    setMockNetworkAuthenticated(true);
    return { ...networkSession(), notificationsMayRemain: false };
  }

  async resetSetup(input: { token: string; password: string }): Promise<Session> {
    if (Array.from(input.password).length < 12) throw this.error(400, "invalid_password");
    setMockNetworkAuthenticated(true);
    return networkSession();
  }

  async rebindSetup(input: { token: string; currentPassword: string; upstreamOrigin: string; bffBearer: string }): Promise<Session> {
    if (input.currentPassword !== "quiet-mesh" || !input.upstreamOrigin || !input.bffBearer) {
      throw this.error(401, "invalid_credentials");
    }
    setMockNetworkAuthenticated(true);
    return networkSession();
  }

  private record(type: AdminAuditEventType, networkId: string): void {
    const seq = Math.max(0, ...this.auditLog.map((entry) => entry.seq)) + 1;
    this.auditLog.push({ seq, id: `mock-registry-${seq}`, type, timestampMs: Date.now(), networkId, actor: "admin" });
  }

  private requireAdmin(): void {
    if (!adminAuthenticated()) throw this.error(401, "session_expired");
  }

  private requireNetwork(networkId: string): AdminNetwork {
    const network = this.networks.find((candidate) => candidate.networkId === networkId);
    if (!network) throw this.error(404, "network_not_found");
    return network;
  }

  private update(
    networkId: string,
    revision: number,
    transform: (network: AdminNetwork) => AdminNetwork,
  ): AdminNetwork {
    this.requireAdmin();
    const current = this.requireNetwork(networkId);
    if (current.revision !== revision) throw this.error(409, "state_conflict");
    const updated = {
      ...transform(current),
      revision: current.revision + 1,
      updatedAt: Date.now(),
    };
    this.networks = this.networks.map((network) => network.networkId === networkId ? updated : network);
    return { ...updated };
  }

  private error(status: number, code: string): ApiError {
    return new ApiError({
      status,
      code,
      message: code.replaceAll("_", " "),
      requestId: `mock-${status}`,
    });
  }
}
