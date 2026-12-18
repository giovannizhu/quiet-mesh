import {
  ApiError,
  type ApiErrorDetails,
  type AuditEvent,
  type AuditPage,
  type AuditQuery,
  type ConnectivitySnapshot,
  type FrontendApi,
  type Member,
  type MemberAuditEventType,
  type MemberPatch,
  type MemberSnapshot,
  type NetworkConfigChanges,
  type NetworkConfigSnapshot,
  type NetworkContext,
  type NotificationChannel,
  type NotificationChannelInput,
  type NotificationChannelPatch,
  type NotificationTestResult,
  type Session,
} from "@/domain/types";

export type MockScenario = "default" | "telemetry-unavailable" | "missing-security-field" | "legacy-backend";

export const mockNetworkContext: NetworkContext = {
  networkId: "deadbeef00c0ffee",
  controllerNodeId: "deadbeef00",
  managedSubnet: "192.0.2.0/24",
  usableIpRange: { first: "192.0.2.1", last: "192.0.2.254" },
};

const mockNetworkSessionKey = "zt.quiet-mesh.mock-network-session";

export function setMockNetworkAuthenticated(authenticated: boolean): void {
  if (typeof window === "undefined") return;
  if (authenticated) window.sessionStorage.setItem(mockNetworkSessionKey, "true");
  else window.sessionStorage.removeItem(mockNetworkSessionKey);
}

function mockNetworkAuthenticated(): boolean {
  return typeof window !== "undefined" && window.sessionStorage.getItem(mockNetworkSessionKey) === "true";
}

function fixtureMembers(now = Date.now()): Member[] {
  return [
    { nodeId: "a1b2c3d4e5", authorized: false, controller: false, protected: false, name: "新设备", ipAssignments: [], clientVersion: null, creationTime: now - 60_000, deviceInfo: { virtualMac: null, physicalIp: null, os: null, architecture: null }, online: true, lastSeenMs: now - 2_000, lastSeenAgoMs: 2_000, latency: 18, pathType: "relayed", onlineSinceMs: now - 45_000 },
    { nodeId: "b1c2d3e4f5", authorized: true, controller: false, protected: false, name: "Studio Mac", ipAssignments: ["192.0.2.20"], clientVersion: "1.16.2", creationTime: now - 90_000_000, deviceInfo: { virtualMac: null, physicalIp: "198.51.100.24", os: null, architecture: null }, online: false, lastSeenMs: now - 300_000, lastSeenAgoMs: 300_000, latency: null, pathType: null, onlineSinceMs: null },
    { nodeId: "c1d2e3f4a5", authorized: true, controller: false, protected: false, name: "Office NAS", ipAssignments: ["192.0.2.31"], clientVersion: "1.14.2", creationTime: now - 400_000_000, deviceInfo: { virtualMac: null, physicalIp: "203.0.113.41", os: null, architecture: null }, online: true, lastSeenMs: now - 60_000, lastSeenAgoMs: 60_000, latency: 23, pathType: "direct", onlineSinceMs: now - 26 * 3_600_000 },
    { nodeId: "deadbeef00", authorized: true, controller: true, protected: true, name: "Gateway", ipAssignments: ["192.0.2.87"], clientVersion: "1.16.2", creationTime: null, deviceInfo: { virtualMac: "02:de:ad:be:ef:00", physicalIp: null, os: null, architecture: null }, online: true, lastSeenMs: null, lastSeenAgoMs: null, latency: null, pathType: null, onlineSinceMs: now - 3 * 86_400_000 },
  ];
}

/** A timeline entry plus the sequence number the mock's keyset cursor orders ties by. */
type MockAuditEntry = { seq: number; event: AuditEvent };

function fixtureAudit(now = Date.now()): MockAuditEntry[] {
  return [
    { seq: 1, event: { id: "r:6a0c1d2e-0000-4000-8000-000000000001", source: "registry", timestampMs: now - 172_800_000, type: "grant.claim.consumed", actor: "owner" } },
    { seq: 2, event: { id: "m:1", source: "member", timestampMs: now - 90_000_000, type: "member.approved", nodeId: "b1c2d3e4f5", changedFields: ["authorized", "ipAssignments"], requestId: "mock-audit-1", actor: null } },
    { seq: 3, event: { id: "r:6a0c1d2e-0000-4000-8000-000000000002", source: "registry", timestampMs: now - 7_200_000, type: "network.password_changed", actor: "owner" } },
    { seq: 4, event: { id: "m:2", source: "member", timestampMs: now - 3_600_000, type: "member.updated", nodeId: "b1c2d3e4f5", changedFields: ["name"], requestId: "mock-audit-2", actor: "owner" } },
  ];
}

/** Member Peers for the fixture Members (the Controller is not its own Peer), one Planet and one Moon. */
function fixturePeers(members: Member[], now = Date.now()): ConnectivitySnapshot {
  const name = (nodeId: string) => members.find((member) => member.nodeId === nodeId)?.name ?? "";
  const known = (nodeId: string) => members.some((member) => member.nodeId === nodeId);
  return {
    observedAtMs: now,
    peerTelemetry: { status: "ok" },
    peers: [
      { nodeId: "a1b2c3d4e5", name: name("a1b2c3d4e5"), pathType: "relayed" as const, latency: null, version: "1.16.2", online: true },
      { nodeId: "b1c2d3e4f5", name: name("b1c2d3e4f5"), pathType: "direct" as const, latency: 41, version: "1.16.2", online: false },
      { nodeId: "c1d2e3f4a5", name: name("c1d2e3f4a5"), pathType: "direct" as const, latency: 23, version: "1.14.2", online: true },
    ].filter((peer) => known(peer.nodeId)),
    roots: [
      { nodeId: "1111111111", role: "planet", endpoints: ["203.0.113.1/9993", "2001:db8::1/9993"], latency: 86, version: "1.14.2", reachable: true },
      { nodeId: "2222222222", role: "moon", endpoints: ["203.0.113.50/9993"], latency: 12, version: "1.16.2", reachable: true },
    ],
  };
}

function copyEvent(event: AuditEvent): AuditEvent {
  return event.source === "registry" ? { ...event } : { ...event, changedFields: [...event.changedFields] };
}

/** A typical self-hosted Network: one managed subnet, a route behind a Member, LAN DNS and the default rules. */
function fixtureNetworkConfig(): NetworkConfigSnapshot {
  return {
    revision: "mock-config-revision-1",
    config: {
      name: "example-lab",
      private: true,
      enableBroadcast: true,
      mtu: 2800,
      multicastLimit: 32,
      v4AssignMode: { zt: true },
      v6AssignMode: { zt: false, "6plane": false, rfc4193: false },
      routes: [
        { target: "192.0.2.0/24", via: null },
        { target: "198.51.100.0/24", via: "192.0.2.20" },
      ],
      ipAssignmentPools: [{ ipRangeStart: "192.0.2.1", ipRangeEnd: "192.0.2.254" }],
      dns: { domain: "lab.example.com", servers: ["192.0.2.53", "2001:db8::53"] },
      rules: [
        { type: "MATCH_ETHERTYPE", not: true, or: false, etherType: 2048 },
        { type: "MATCH_ETHERTYPE", not: true, or: false, etherType: 2054 },
        { type: "MATCH_ETHERTYPE", not: true, or: false, etherType: 34525 },
        { type: "ACTION_DROP" },
        { type: "ACTION_ACCEPT" },
      ],
      capabilities: [],
      tags: [],
    },
  };
}

export class MockApiClient implements FrontendApi {
  private data = fixtureMembers();
  private audit: MockAuditEntry[] = fixtureAudit();
  private config = fixtureNetworkConfig();
  private channels: NotificationChannel[] = [];
  private nextFailure: number | null = null;

  constructor(
    private readonly scenario: MockScenario = "default",
    readonly networkId = mockNetworkContext.networkId,
  ) {}

  failNext(status: 401 | 409 | 500): void { this.nextFailure = status; }

  async session(): Promise<Session> {
    this.maybeFail();
    const authenticated = mockNetworkAuthenticated();
    return {
      authenticated,
      expiresAtMs: authenticated ? Date.now() + 28_800_000 : null,
      context: authenticated ? { ...mockNetworkContext, networkId: this.networkId } : null,
    };
  }

  async login(password: string): Promise<Session> {
    this.maybeFail();
    if (password !== "quiet-mesh") throw this.error(401, "invalid_credentials");
    setMockNetworkAuthenticated(true);
    return this.session();
  }

  async logout(): Promise<void> { setMockNetworkAuthenticated(false); }

  async members(): Promise<MemberSnapshot> {
    this.maybeFail();
    if (this.scenario === "missing-security-field") {
      throw new ApiError({ status: 502, code: "malformed_response", message: "Malformed API response: protected", requestId: "mock-required-field" });
    }
    const unavailable = this.scenario === "telemetry-unavailable";
    const legacy = this.scenario === "legacy-backend";
    return {
      observedAtMs: Date.now(), onlineWindowMs: 120_000,
      peerTelemetry: { status: unavailable ? "unavailable" : "ok" },
      members: this.data.map((member) => unavailable
        ? {
            ...member,
            deviceInfo: { ...member.deviceInfo, physicalIp: null },
            online: member.controller ? true : null,
            lastSeenMs: null,
            lastSeenAgoMs: null,
            latency: null,
            pathType: null,
            onlineSinceMs: member.controller && !legacy ? member.onlineSinceMs : null,
          }
        : {
            ...member,
            deviceInfo: { ...member.deviceInfo },
            ipAssignments: [...member.ipAssignments],
            // An older backend sends neither field; the decoder reads them as null.
            ...(legacy ? { pathType: null, onlineSinceMs: null } : {}),
          }),
    };
  }

  async approve(nodeId: string, patch: MemberPatch = {}): Promise<void> {
    this.maybeFail();
    const member = this.requireMember(nodeId);
    const changed = member.authorized ? [] : ["authorized"];
    changed.push(...this.applyPatch(member, patch));
    member.authorized = true;
    this.record("member.approved", nodeId, changed);
  }

  async reject(nodeId: string): Promise<void> {
    this.maybeFail();
    const member = this.requireMember(nodeId);
    if (member.authorized) throw this.error(409, "state_conflict");
    if (member.protected) throw this.error(403, "protected_member");
    this.data = this.data.filter((item) => item.nodeId !== nodeId);
    this.record("member.rejected", nodeId, ["authorized", "deleted"]);
  }

  async deauthorize(nodeId: string): Promise<void> {
    this.maybeFail();
    const member = this.requireMember(nodeId);
    if (member.protected) throw this.error(403, "protected_member");
    this.record("member.deauthorized", nodeId, member.authorized ? ["authorized"] : []);
    member.authorized = false;
  }

  async update(nodeId: string, patch: MemberPatch): Promise<void> {
    this.maybeFail();
    const member = this.requireMember(nodeId);
    if (member.protected && "ip" in patch) throw this.error(403, "protected_member");
    this.record("member.updated", nodeId, this.applyPatch(member, patch));
  }

  async delete(nodeId: string): Promise<void> {
    this.maybeFail();
    const member = this.requireMember(nodeId);
    if (member.protected) throw this.error(403, "protected_member");
    this.data = this.data.filter((item) => item.nodeId !== nodeId);
    this.record("member.deleted", nodeId, ["deleted"]);
  }

  async changePassword(currentPassword: string, newPassword: string): Promise<Session> {
    if (currentPassword !== "quiet-mesh" || Array.from(newPassword).length < 12) {
      throw this.error(401, "invalid_credentials");
    }
    const seq = Math.max(0, ...this.audit.map((entry) => entry.seq)) + 1;
    this.audit.push({ seq, event: { id: `r:mock-${seq}`, source: "registry", timestampMs: Date.now(), type: "network.password_changed", actor: "owner" } });
    setMockNetworkAuthenticated(true);
    return this.session();
  }

  async rotateBearer(currentPassword: string, bffBearer: string): Promise<void> {
    if (currentPassword !== "quiet-mesh" || bffBearer.length === 0) {
      throw this.error(401, "invalid_credentials");
    }
  }

  async capabilities(): Promise<string[]> {
    this.maybeFail();
    return this.scenario === "legacy-backend" ? [] : ["audit", "memberTelemetry", "networkConfig", "notifications", "peers"];
  }

  async peers(): Promise<ConnectivitySnapshot> {
    this.maybeFail();
    if (this.scenario === "legacy-backend") throw this.error(404, "capability_unavailable");
    if (this.scenario === "telemetry-unavailable") {
      return { observedAtMs: Date.now(), peerTelemetry: { status: "unavailable" }, peers: [], roots: [] };
    }
    return fixturePeers(this.data);
  }

  /** Mirrors the BFF: member and Registry events merged newest first; a legacy backend leaves only Registry events. */
  async auditEvents(query: AuditQuery = {}): Promise<AuditPage> {
    this.maybeFail();
    const memberAudit = this.scenario === "legacy-backend" ? "unsupported" : "available";
    const limit = query.limit ?? 50;
    const position = /^([0-9]+)~([0-9]+)$/.exec(query.cursor ?? "");
    const nodeId = query.nodeId?.toLowerCase();
    const matching = this.audit
      .filter(({ seq, event }) => (memberAudit === "available" || event.source === "registry")
        && (!position || event.timestampMs < Number(position[1])
          || (event.timestampMs === Number(position[1]) && seq < Number(position[2])))
        && (!query.types?.length || (query.types as readonly string[]).includes(event.type))
        && (query.sinceMs === undefined || event.timestampMs >= query.sinceMs)
        && (query.untilMs === undefined || event.timestampMs < query.untilMs)
        && (nodeId === undefined || (event.source !== "registry" && event.nodeId === nodeId)))
      .sort((left, right) => right.event.timestampMs - left.event.timestampMs || right.seq - left.seq);
    const page = matching.slice(0, limit);
    const last = page.at(-1);
    return {
      events: page.map(({ event }) => copyEvent(event)),
      nextCursor: matching.length > limit && last ? `${last.event.timestampMs}~${last.seq}` : null,
      memberAudit,
    };
  }

  async networkConfig(): Promise<NetworkConfigSnapshot> {
    this.maybeFail();
    if (this.scenario === "legacy-backend") throw this.error(404, "capability_unavailable");
    return structuredClone(this.config);
  }

  async notificationChannels(): Promise<NotificationChannel[]> {
    this.maybeFail();
    if (this.scenario === "legacy-backend") throw this.error(404, "capability_unavailable");
    return structuredClone(this.channels);
  }

  /** Mirrors the backend: the URL, key and bot token are kept out of every read. */
  async createNotificationChannel(input: NotificationChannelInput): Promise<NotificationChannel> {
    this.maybeFail();
    const now = Date.now();
    const base = {
      id: Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join(""),
      name: input.name.trim(),
      enabled: input.enabled,
      locale: input.locale,
      createdMs: now,
      updatedMs: now,
      lastResult: null,
    };
    const channel: NotificationChannel = input.type === "telegram"
      ? { ...base, type: "telegram", telegram: { chatId: input.telegram.chatId, botTokenSet: Boolean(input.telegram.botToken) } }
      : {
        ...base,
        type: "webhook",
        webhook: { urlSummary: this.urlSummary(input.webhook.url), hmacKeySet: Boolean(input.webhook.hmacKey) },
      };
    this.channels.push(channel);
    this.recordChannel("channel.created", channel.id, []);
    return structuredClone(channel);
  }

  async updateNotificationChannel(channelId: string, patch: NotificationChannelPatch): Promise<NotificationChannel> {
    this.maybeFail();
    const channel = this.requireChannel(channelId);
    const changed: string[] = [];
    if (patch.name !== undefined && patch.name.trim() !== channel.name) { channel.name = patch.name.trim(); changed.push("name"); }
    if (patch.enabled !== undefined && patch.enabled !== channel.enabled) { channel.enabled = patch.enabled; changed.push("enabled"); }
    if (patch.locale !== undefined && patch.locale !== channel.locale) { channel.locale = patch.locale; changed.push("locale"); }
    if (channel.type === "webhook") {
      if (patch.webhook?.url !== undefined) { channel.webhook.urlSummary = this.urlSummary(patch.webhook.url); changed.push("url"); }
      if (patch.webhook?.hmacKey !== undefined) { channel.webhook.hmacKeySet = patch.webhook.hmacKey !== null; changed.push("hmacKey"); }
    } else {
      if (patch.telegram?.botToken !== undefined) changed.push("botToken");
      if (patch.telegram?.chatId !== undefined && patch.telegram.chatId !== channel.telegram.chatId) {
        channel.telegram.chatId = patch.telegram.chatId;
        changed.push("chatId");
      }
    }
    if (changed.length) {
      channel.updatedMs = Date.now();
      this.recordChannel("channel.updated", channelId, changed);
    }
    return structuredClone(channel);
  }

  async deleteNotificationChannel(channelId: string): Promise<void> {
    this.maybeFail();
    this.requireChannel(channelId);
    this.channels = this.channels.filter((channel) => channel.id !== channelId);
    this.recordChannel("channel.deleted", channelId, []);
  }

  async testNotificationChannel(channelId: string): Promise<NotificationTestResult> {
    this.maybeFail();
    const channel = this.requireChannel(channelId);
    channel.lastResult = { atMs: Date.now(), ok: true, reason: null };
    return { ok: true, reason: null };
  }

  private requireChannel(channelId: string): NotificationChannel {
    const channel = this.channels.find((item) => item.id === channelId);
    if (!channel) throw this.error(404, "channel_not_found");
    return channel;
  }

  private urlSummary(url: string): string {
    try {
      const parsed = new URL(url);
      return `${parsed.protocol}//${parsed.host}/…`;
    } catch {
      throw this.error(400, "invalid_webhook_url");
    }
  }

  private recordChannel(type: "channel.created" | "channel.updated" | "channel.deleted", channelId: string, changedFields: string[]): void {
    const seq = Math.max(0, ...this.audit.map((entry) => entry.seq)) + 1;
    const id = this.audit.filter((entry) => entry.event.source !== "registry").length + 1;
    this.audit.push({
      seq,
      event: {
        id: `m:${id}`, source: "channel", timestampMs: Date.now(), type, channelId, nodeId: null, reason: null,
        changedFields: [...changedFields].sort(), requestId: `mock-audit-${id}`, actor: "owner",
      },
    });
  }

  /** Mirrors the backend's revision check, DNS rule and field-name-only audit; other rules are the backend's. */
  async updateNetworkConfig(expectedRevision: string, changes: NetworkConfigChanges): Promise<NetworkConfigSnapshot> {
    this.maybeFail();
    if (this.scenario === "legacy-backend") throw this.error(404, "capability_unavailable");
    if (expectedRevision !== this.config.revision) throw this.error(409, "revision_conflict");
    const dns = changes.dns;
    if (dns && (dns.domain === "") !== (dns.servers.length === 0)) throw this.error(422, "dns_incomplete", { field: "dns" });
    const next = { ...this.config.config, ...structuredClone(changes) };
    if (dns && dns.domain === "") next.dns = null;
    const changed = (Object.keys(changes) as (keyof NetworkConfigChanges)[])
      .filter((field) => JSON.stringify(next[field]) !== JSON.stringify(this.config.config[field]));
    if (changed.length > 0) {
      const generation = Number(this.config.revision.split("-").at(-1)) + 1;
      this.config = { revision: `mock-config-revision-${generation}`, config: next };
      this.record("config.updated", null, changed);
    }
    return structuredClone(this.config);
  }

  /** Mirrors the backend: only a change that altered the member is recorded, by field name only. */
  private record(type: MemberAuditEventType, nodeId: string | null, changedFields: string[]): void {
    if (changedFields.length === 0) return;
    const seq = Math.max(0, ...this.audit.map((entry) => entry.seq)) + 1;
    // Member and channel events share the backend's id space.
    const id = this.audit.filter((entry) => entry.event.source !== "registry").length + 1;
    this.audit.push({
      seq,
      event: { id: `m:${id}`, source: "member", timestampMs: Date.now(), type, nodeId, changedFields: [...changedFields].sort(), requestId: `mock-audit-${id}`, actor: "owner" },
    });
  }

  private requireMember(nodeId: string): Member {
    const member = this.data.find((item) => item.nodeId === nodeId);
    if (!member) throw this.error(404, "member_not_found");
    return member;
  }

  /** Applies the patch and returns the names of the fields it actually changed. */
  private applyPatch(member: Member, patch: MemberPatch): string[] {
    const changed: string[] = [];
    if (patch.name !== undefined && patch.name.trim() !== member.name) {
      member.name = patch.name.trim();
      changed.push("name");
    }
    if (patch.ip !== undefined) {
      const wanted = patch.ip ? [patch.ip] : [];
      if (wanted.join() !== member.ipAssignments.join()) {
        member.ipAssignments = wanted;
        changed.push("ipAssignments");
      }
    }
    return changed;
  }

  private maybeFail(): void {
    const status = this.nextFailure;
    this.nextFailure = null;
    if (status) throw this.error(status, status === 401 ? "session_expired" : status === 409 ? "state_conflict" : "upstream_unavailable");
  }

  private error(status: number, code: string, details?: ApiErrorDetails): ApiError {
    return new ApiError({ status, code, message: code.replaceAll("_", " "), requestId: `mock-${status}`, details });
  }
}
