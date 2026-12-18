export type OnlineState = true | false | null;

export type PeerTelemetry = { status: "ok" | "unavailable" };

/** Direct / Relayed: whether the Controller reaches a Peer straight or through a Root. */
export type PathType = "direct" | "relayed";

export type IpRange = {
  first: string;
  last: string;
};

export type NetworkContext = {
  networkId: string;
  controllerNodeId: string;
  managedSubnet: string;
  usableIpRange: IpRange;
};

export type Session = {
  authenticated: boolean;
  expiresAtMs: number | null;
  context: NetworkContext | null;
};

export type DeviceInfo = {
  virtualMac: string | null;
  physicalIp: string | null;
  os: string | null;
  architecture: string | null;
};

export type Member = {
  nodeId: string;
  authorized: boolean;
  controller: boolean;
  protected: boolean;
  name: string;
  ipAssignments: string[];
  clientVersion: string | null;
  creationTime: number | null;
  deviceInfo: DeviceInfo;
  online: OnlineState;
  lastSeenMs: number | null;
  lastSeenAgoMs: number | null;
  latency: number | null;
  /** Null when unknown; only from a backend offering `memberTelemetry`. */
  pathType: PathType | null;
  /** When the current unbroken online period began, as the backend observed it; null unless online. */
  onlineSinceMs: number | null;
};

export type MemberSnapshot = {
  observedAtMs: number;
  onlineWindowMs: number;
  peerTelemetry: PeerTelemetry;
  members: Member[];
};

export type MemberPatch = { name?: string; ip?: string | null };

export const MEMBER_AUDIT_EVENT_TYPES = [
  "member.approved",
  "member.rejected",
  "member.updated",
  "member.deauthorized",
  "member.deleted",
  "config.updated",
] as const;

/** Registry events a Network owner sees in their own timeline. */
export const OWNER_REGISTRY_EVENT_TYPES = [
  "network.password_changed",
  "grant.claim.consumed",
  "grant.reset.consumed",
  "grant.rebind.consumed",
] as const;

/** Notification channel changes and failed deliveries, recorded by the backend beside member changes. */
export const CHANNEL_AUDIT_EVENT_TYPES = [
  "channel.created",
  "channel.updated",
  "channel.deleted",
  "channel.delivery_failed",
] as const;

export const AUDIT_EVENT_TYPES = [
  ...MEMBER_AUDIT_EVENT_TYPES,
  ...OWNER_REGISTRY_EVENT_TYPES,
  ...CHANNEL_AUDIT_EVENT_TYPES,
] as const;

export type MemberAuditEventType = (typeof MEMBER_AUDIT_EVENT_TYPES)[number];
export type OwnerRegistryEventType = (typeof OWNER_REGISTRY_EVENT_TYPES)[number];
export type ChannelAuditEventType = (typeof CHANNEL_AUDIT_EVENT_TYPES)[number];
export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[number];

/**
 * Who made a change: a role, not a person. A Network has one shared owner password and a
 * deployment one Admin; `system` is the backend's own poller. Backend events recorded before
 * actors were, and any event naming an actor this console does not know, carry `null`.
 */
export const AUDIT_ACTORS = ["owner", "admin", "system"] as const;
export type AuditActor = (typeof AUDIT_ACTORS)[number];

/**
 * One persisted Member or Network config change, from the backend. Carries changed field
 * names only, never values.
 */
export type MemberAuditEvent = {
  id: string;
  source: "member";
  timestampMs: number;
  type: MemberAuditEventType;
  /** `null` exactly for `config.updated`: a Network config change concerns no single Member. */
  nodeId: string | null;
  changedFields: string[];
  requestId: string | null;
  actor: AuditActor | null;
};

/**
 * One Notification channel change or failed delivery, from the backend. Names the channel,
 * never its URL or key. A failed delivery also carries its reason and the Pending member
 * that was not announced; other channel events have no Node ID.
 */
export type ChannelAuditEvent = {
  id: string;
  source: "channel";
  timestampMs: number;
  type: ChannelAuditEventType;
  channelId: string;
  nodeId: string | null;
  changedFields: string[];
  reason: string | null;
  requestId: string | null;
  actor: AuditActor | null;
};

/** One owner-relevant Registry change (password change, Setup link use). */
export type RegistryAuditEvent = {
  id: string;
  source: "registry";
  timestampMs: number;
  type: OwnerRegistryEventType;
  actor: AuditActor | null;
};

export type AuditEvent = MemberAuditEvent | ChannelAuditEvent | RegistryAuditEvent;

/** Why member events may be missing from an owner timeline page; Registry events are always there. */
export type MemberAuditState = "available" | "unavailable" | "unsupported";

export type AuditPage = {
  events: AuditEvent[];
  /** Opaque; pass back unchanged to read the next page. */
  nextCursor: string | null;
  memberAudit: MemberAuditState;
};

/** Registry lifecycle events the Admin's audit view lists, across every Network. */
export const ADMIN_AUDIT_EVENT_TYPES = [
  "network.created",
  "network.active",
  "network.disabled",
  "network.label_updated",
  "network.deleted",
  "grant.claim.issued",
  "grant.reset.issued",
  "grant.rebind.issued",
  "grant.revoked",
  "grant.claim.consumed",
  "grant.reset.consumed",
  "grant.rebind.consumed",
  "network.password_changed",
  "network.bearer_rotated",
] as const;

export type AdminAuditEventType = (typeof ADMIN_AUDIT_EVENT_TYPES)[number];

export type AdminAuditEvent = {
  id: string;
  type: AdminAuditEventType;
  timestampMs: number;
  /** Only the last four Network ID characters are ever recorded; null for an unscoped event. */
  maskedNetworkId: string | null;
  /** The Network's current private label; null once it is deleted or unlabeled. */
  privateLabel: string | null;
  actor: AuditActor | null;
};

export type AdminAuditPage = {
  events: AdminAuditEvent[];
  nextCursor: string | null;
};

export type AdminAuditQuery = {
  types?: AdminAuditEventType[];
  sinceMs?: number;
  untilMs?: number;
  cursor?: string;
  limit?: number;
};

export type AuditQuery = {
  types?: AuditEventType[];
  sinceMs?: number;
  untilMs?: number;
  nodeId?: string;
  cursor?: string;
  limit?: number;
};

export type NotificationLocale = "en" | "zh";

export type NotificationChannelType = "webhook" | "telegram";

type NotificationChannelBase = {
  id: string;
  name: string;
  enabled: boolean;
  locale: NotificationLocale;
  createdMs: number;
  updatedMs: number;
  lastResult: { atMs: number; ok: boolean; reason: string | null } | null;
};

/**
 * A Notification channel as the backend shows it. Secrets are write-only: a webhook's URL
 * and key, and a Telegram bot token, never come back.
 */
export type NotificationChannel =
  | NotificationChannelBase & { type: "webhook"; webhook: { urlSummary: string; hmacKeySet: boolean } }
  | NotificationChannelBase & { type: "telegram"; telegram: { chatId: string; botTokenSet: boolean } };

type NotificationChannelInputBase = { name: string; enabled: boolean; locale: NotificationLocale };

export type NotificationChannelInput =
  | NotificationChannelInputBase & { type: "webhook"; webhook: { url: string; hmacKey?: string } }
  | NotificationChannelInputBase & { type: "telegram"; telegram: { botToken: string; chatId: string } };

/**
 * Only the supplied fields change, and only the channel's own type settings apply;
 * `hmacKey: null` removes the signing key.
 */
export type NotificationChannelPatch = {
  name?: string;
  enabled?: boolean;
  locale?: NotificationLocale;
  webhook?: { url?: string; hmacKey?: string | null };
  telegram?: { botToken?: string; chatId?: string };
};

export type NotificationTestResult = { ok: boolean; reason: string | null };

export type NetworkRoute = { target: string; via: string | null };

export type IpAssignmentPool = { ipRangeStart: string; ipRangeEnd: string };

export type NetworkDns = { domain: string; servers: string[] };

/** The Controller-side settings of a Network, as the backend exposes them. */
export type NetworkConfig = {
  name: string;
  /** Shown only; the console never offers the private/public switch. */
  private: boolean;
  enableBroadcast: boolean;
  mtu: number;
  multicastLimit: number;
  v4AssignMode: { zt: boolean };
  v6AssignMode: { zt: boolean; "6plane": boolean; rfc4193: boolean };
  routes: NetworkRoute[];
  ipAssignmentPools: IpAssignmentPool[];
  /** `null` when the Controller has no DNS set. */
  dns: NetworkDns | null;
  /** Read-only Controller JSON. */
  rules: unknown[];
  capabilities: unknown[];
  tags: unknown[];
};

export type NetworkConfigSnapshot = {
  /** Opaque; changes whenever any field of `config` changes. Compare for equality only. */
  revision: string;
  config: NetworkConfig;
};

/** The Network config fields the console may change; everything else is read-only. */
export type NetworkConfigChanges = Partial<Pick<NetworkConfig,
  | "name" | "enableBroadcast" | "mtu" | "multicastLimit" | "v4AssignMode" | "v6AssignMode"
  | "routes" | "ipAssignmentPools" | "dns"
>>;

export type EditableConfigField = keyof NetworkConfigChanges;
/** A Peer that is a Member of this Network. Never carries a Physical IP. */
export type ConnectivityPeer = {
  nodeId: string;
  name: string;
  pathType: PathType;
  /** Null when unknown; ZeroTier measures it only on a direct path. */
  latency: number | null;
  version: string | null;
  /** Direct with a recent receive, or relayed (ZeroTier drops silent Peers from its table). */
  online: boolean;
};

export type RootRole = "planet" | "moon";

/** A Root the Controller relies on; its endpoints are public infrastructure addresses. */
export type ConnectivityRoot = {
  nodeId: string;
  role: RootRole;
  endpoints: string[];
  latency: number | null;
  version: string | null;
  reachable: boolean;
};

export type ConnectivitySnapshot = {
  observedAtMs: number;
  peerTelemetry: PeerTelemetry;
  peers: ConnectivityPeer[];
  roots: ConnectivityRoot[];
};

export type PublicNetwork = {
  publicRef: string;
  maskedNetworkId: string;
};

export type PublicNetworkDirectory = {
  networks: PublicNetwork[];
};

/** Deployment-wide access settings, readable before sign-in. */
export type DeploymentInfo = {
  deployment: "docker" | "cloudflare";
  publicDirectory: boolean;
  insecureHttp: boolean;
};

export type NetworkStatus = "pending_claim" | "active" | "disabled";
export type SetupPurpose = "claim" | "reset" | "rebind";

export type ActiveGrant = {
  id: string;
  purpose: SetupPurpose;
  expiresAt: number;
};

export type AdminNetwork = {
  networkId: string;
  publicRef: string;
  maskedNetworkId: string;
  status: NetworkStatus;
  privateLabel: string | null;
  configured: boolean;
  verified: boolean;
  revision: number;
  createdAt: number;
  updatedAt: number;
  activeGrant: ActiveGrant | null;
};

/** A Network on the Docker deployment's Controller that is not in the Registry yet. */
export type DiscoveredNetwork = {
  networkId: string;
  maskedNetworkId: string;
};

export type AdminNetworkDirectory = {
  networks: AdminNetwork[];
  /** Docker deployment only; always empty on Cloudflare Pages. */
  discovered: DiscoveredNetwork[];
  discoveryUnavailable: boolean;
};

export type SetupInspection = {
  purpose: SetupPurpose;
  maskedNetworkId: string;
  expiresAt: number;
  preloaded: boolean;
};

export type IssuedGrant = ActiveGrant & {
  setupUrl: string;
};

/** A Registry delete: true when the backend could not purge the Network's Notification channels. */
export type NetworkDeletion = { notificationsMayRemain: boolean };

/** A claim's owner session: true when the backend could not purge channels an earlier claim left. */
export type ClaimedSession = Session & { notificationsMayRemain: boolean };

/** A Member a rejected config change would leave outside every route. */
export type AffectedMember = { nodeId: string; ips: string[] };

/** Where a rejected request went wrong, when the service says so. */
export type ApiErrorDetails = {
  field?: string;
  index?: number;
  members?: AffectedMember[];
};

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string;
  readonly details: ApiErrorDetails;

  constructor(input: { status: number; code: string; message: string; requestId: string; details?: ApiErrorDetails }) {
    super(input.message);
    this.name = "ApiError";
    this.status = input.status;
    this.code = input.code;
    this.requestId = input.requestId;
    this.details = input.details ?? {};
  }
}

export function isApiError(value: unknown): value is ApiError {
  return value instanceof ApiError;
}

/** The optional backend features the console gates views on (api/api-contract.md). */
export type Capability = "audit" | "memberTelemetry" | "networkConfig" | "notifications" | "peers";

export interface FrontendApi {
  session(): Promise<Session>;
  login(password: string): Promise<Session>;
  logout(): Promise<void>;
  members(): Promise<MemberSnapshot>;
  approve(nodeId: string, patch?: MemberPatch): Promise<void>;
  reject(nodeId: string): Promise<void>;
  deauthorize(nodeId: string): Promise<void>;
  update(nodeId: string, patch: MemberPatch): Promise<void>;
  delete(nodeId: string): Promise<void>;
  changePassword(currentPassword: string, newPassword: string): Promise<Session>;
  rotateBearer(currentPassword: string, bffBearer: string): Promise<void>;
  /** Optional features the Network's backend declares; empty for an older backend. */
  capabilities(): Promise<string[]>;
  auditEvents(query?: AuditQuery): Promise<AuditPage>;
  networkConfig(): Promise<NetworkConfigSnapshot>;
  /** Fails with 409 `revision_conflict` when the config changed since `expectedRevision`. */
  updateNetworkConfig(expectedRevision: string, changes: NetworkConfigChanges): Promise<NetworkConfigSnapshot>;
  /** Member Peers and the Controller's Roots; only with the `peers` capability. */
  peers(): Promise<ConnectivitySnapshot>;
  notificationChannels(): Promise<NotificationChannel[]>;
  createNotificationChannel(input: NotificationChannelInput): Promise<NotificationChannel>;
  updateNotificationChannel(channelId: string, patch: NotificationChannelPatch): Promise<NotificationChannel>;
  deleteNotificationChannel(channelId: string): Promise<void>;
  /** Sends one test message now and reports whether the receiver accepted it. */
  testNotificationChannel(channelId: string): Promise<NotificationTestResult>;
}

export interface PortalApi {
  deploymentInfo(): Promise<DeploymentInfo>;
  publicNetworks(): Promise<PublicNetworkDirectory>;
  /** Docker deployment first run: choose the Admin password with the one-time Admin Setup link. */
  adminSetup(input: { token: string; password: string }): Promise<Session>;
  adminSession(): Promise<Session>;
  adminLogin(password: string): Promise<Session>;
  adminLogout(): Promise<void>;
  adminNetworks(): Promise<AdminNetworkDirectory>;
  /** Registry Audit events across every Network; never member events. */
  adminAuditEvents(query?: AdminAuditQuery): Promise<AdminAuditPage>;
  createNetwork(input: { networkId: string; privateLabel: string | null }): Promise<void>;
  updateNetwork(networkId: string, input: { privateLabel: string | null; revision: number }): Promise<void>;
  setNetworkEnabled(networkId: string, enabled: boolean, revision: number): Promise<void>;
  issueGrant(networkId: string, input: { purpose: SetupPurpose; adminPassword: string; revision: number }): Promise<IssuedGrant>;
  revokeGrant(networkId: string, grantId: string, revision: number): Promise<void>;
  deleteNetwork(networkId: string, input: { adminPassword: string; confirmation: string; revision: number }): Promise<NetworkDeletion>;
  loginByPublicRef(publicRef: string, password: string): Promise<Session>;
  inspectSetup(token: string): Promise<SetupInspection>;
  claimSetup(input: { token: string; password: string; upstreamOrigin?: string; bffBearer?: string }): Promise<ClaimedSession>;
  resetSetup(input: { token: string; password: string }): Promise<Session>;
  rebindSetup(input: { token: string; currentPassword: string; upstreamOrigin: string; bffBearer: string }): Promise<Session>;
}
