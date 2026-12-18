import {
  ApiError,
  ADMIN_AUDIT_EVENT_TYPES,
  AUDIT_ACTORS,
  CHANNEL_AUDIT_EVENT_TYPES,
  MEMBER_AUDIT_EVENT_TYPES,
  OWNER_REGISTRY_EVENT_TYPES,
  type ActiveGrant,
  type ApiErrorDetails,
  type ClaimedSession,
  type AdminAuditEvent,
  type AdminAuditPage,
  type AuditActor,
  type AuditEvent,
  type AuditPage,
  type MemberAuditState,
  type NotificationChannel,
  type NotificationLocale,
  type NotificationTestResult,
  type AdminNetwork,
  type AdminNetworkDirectory,
  type ConnectivityPeer,
  type ConnectivityRoot,
  type ConnectivitySnapshot,
  type DeploymentInfo,
  type DeviceInfo,
  type Member,
  type PathType,
  type MemberSnapshot,
  type NetworkConfig,
  type NetworkConfigSnapshot,
  type NetworkContext,
  type NetworkDns,
  type PublicNetworkDirectory,
  type IssuedGrant,
  type NetworkDeletion,
  type Session,
  type SetupInspection,
  type SetupPurpose,
} from "@/domain/types";
import { CHANNEL_ID_PATTERN } from "@/domain/validation";

type JsonObject = Record<string, unknown>;

function object(value: unknown, label: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw malformed(label);
  return value as JsonObject;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string") throw malformed(label);
  return value;
}

function requiredBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw malformed(label);
  return value;
}

function requiredInteger(value: unknown, label: string): number {
  const number = requiredNumber(value, label);
  if (!Number.isSafeInteger(number) || number < 0) throw malformed(label);
  return number;
}

function requiredNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw malformed(label);
  return value;
}

function nullableString(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null;
  return requiredString(value, label);
}

function requiredNullableString(value: unknown, label: string, maxLength: number): string | null {
  if (value === null) return null;
  const text = requiredString(value, label);
  if (text.length === 0 || text.length > maxLength || /[\u0000-\u001f\u007f]/.test(text)) throw malformed(label);
  return text;
}

function nullableNumber(value: unknown, label: string): number | null {
  if (value === undefined || value === null) return null;
  return requiredNumber(value, label);
}

function malformed(field: string): ApiError {
  return new ApiError({ status: 502, code: "malformed_response", message: `Malformed API response: ${field}`, requestId: "" });
}

export function decodeSession(value: unknown): Session {
  return decodeNetworkSession(value);
}

function setupPurpose(value: unknown, label: string): SetupPurpose {
  if (value !== "claim" && value !== "reset" && value !== "rebind") throw malformed(label);
  return value;
}

function maskedNetworkId(value: unknown, label: string): string {
  const text = requiredString(value, label);
  if (!/^\*{12}[0-9a-f]{4}$/.test(text)) throw malformed(label);
  return text;
}

function publicRef(value: unknown, label: string): string {
  const text = requiredString(value, label);
  if (!/^[A-Za-z0-9_-]{22}$/.test(text)) throw malformed(label);
  return text;
}

function networkId(value: unknown, label: string): string {
  const text = requiredString(value, label);
  if (!/^[0-9a-f]{16}$/.test(text)) throw malformed(label);
  return text;
}

function decodeNetworkContext(value: unknown): NetworkContext {
  const context = object(value, "context");
  const id = networkId(context.networkId, "context.networkId");
  const controllerNodeId = requiredString(context.controllerNodeId, "context.controllerNodeId");
  if (controllerNodeId !== id.slice(0, 10)) throw malformed("context.controllerNodeId");
  const managedSubnet = requiredString(context.managedSubnet, "context.managedSubnet");
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}\/(?:[0-9]|[12]\d|3[0-2])$/.test(managedSubnet)) {
    throw malformed("context.managedSubnet");
  }
  const range = object(context.usableIpRange, "context.usableIpRange");
  const first = requiredString(range.first, "context.usableIpRange.first");
  const last = requiredString(range.last, "context.usableIpRange.last");
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(first) || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(last)) {
    throw malformed("context.usableIpRange");
  }
  return {
    networkId: id,
    controllerNodeId,
    managedSubnet,
    usableIpRange: { first, last },
  };
}

export function decodeNetworkSession(value: unknown): Session {
  const data = object(value, "session");
  const authenticated = requiredBoolean(data.authenticated, "authenticated");
  const context = data.context === null ? null : decodeNetworkContext(data.context);
  if (authenticated !== (context !== null)) throw malformed("authenticated/context");
  return {
    authenticated,
    expiresAtMs: nullableNumber(data.expiresAtMs, "expiresAtMs"),
    context,
  };
}

/** A claim's owner session; its `warning` says the backend could not purge leftover channels. */
export function decodeClaimedSession(value: unknown): ClaimedSession {
  return {
    ...decodeNetworkSession(value),
    notificationsMayRemain: object(value, "session").warning === "notification_channels_may_remain",
  };
}

export function decodeAdminSession(value: unknown): Session {
  const data = object(value, "admin session");
  const authenticated = requiredBoolean(data.authenticated, "authenticated");
  if (data.context !== undefined && data.context !== null) throw malformed("context");
  return {
    authenticated,
    expiresAtMs: nullableNumber(data.expiresAtMs, "expiresAtMs"),
    context: null,
  };
}

export function decodeDeploymentInfo(value: unknown): DeploymentInfo {
  const data = object(value, "deployment");
  if (data.deployment !== "docker" && data.deployment !== "cloudflare") throw malformed("deployment");
  return {
    deployment: data.deployment,
    publicDirectory: requiredBoolean(data.publicDirectory, "publicDirectory"),
    insecureHttp: requiredBoolean(data.insecureHttp, "insecureHttp"),
  };
}

export function decodePublicNetworks(value: unknown): PublicNetworkDirectory {
  const data = object(value, "public directory");
  if (!Array.isArray(data.networks)) throw malformed("networks");
  return {
    networks: data.networks.map((entry, index) => {
      const network = object(entry, `networks[${index}]`);
      return {
        publicRef: publicRef(network.publicRef, `networks[${index}].publicRef`),
        maskedNetworkId: maskedNetworkId(network.maskedNetworkId, `networks[${index}].maskedNetworkId`),
      };
    }),
  };
}

function decodeActiveGrant(value: unknown, label: string): ActiveGrant | null {
  if (value === null) return null;
  const grant = object(value, label);
  return {
    id: requiredString(grant.id, `${label}.id`),
    purpose: setupPurpose(grant.purpose, `${label}.purpose`),
    expiresAt: requiredInteger(grant.expiresAt, `${label}.expiresAt`),
  };
}

export function decodeAdminNetwork(value: unknown): AdminNetwork {
  const data = object(value, "admin network");
  const status = data.status;
  if (status !== "pending_claim" && status !== "active" && status !== "disabled") throw malformed("status");
  const privateLabel = data.privateLabel === null ? null : requiredString(data.privateLabel, "privateLabel");
  if (privateLabel !== null && (privateLabel.length === 0 || privateLabel.length > 64)) throw malformed("privateLabel");
  return {
    networkId: networkId(data.networkId, "networkId"),
    publicRef: publicRef(data.publicRef, "publicRef"),
    maskedNetworkId: maskedNetworkId(data.maskedNetworkId, "maskedNetworkId"),
    status,
    privateLabel,
    configured: requiredBoolean(data.configured, "configured"),
    verified: requiredBoolean(data.verified, "verified"),
    revision: requiredInteger(data.revision, "revision"),
    createdAt: requiredInteger(data.createdAt, "createdAt"),
    updatedAt: requiredInteger(data.updatedAt, "updatedAt"),
    activeGrant: decodeActiveGrant(data.activeGrant, "activeGrant"),
  };
}

export function decodeAdminNetworks(value: unknown): AdminNetworkDirectory {
  const data = object(value, "admin directory");
  if (!Array.isArray(data.networks)) throw malformed("networks");
  if (data.discovered !== undefined && !Array.isArray(data.discovered)) throw malformed("discovered");
  const discovered = (data.discovered ?? []) as unknown[];
  return {
    networks: data.networks.map(decodeAdminNetwork),
    discovered: discovered.map((entry, index) => {
      const network = object(entry, `discovered[${index}]`);
      return {
        networkId: networkId(network.networkId, `discovered[${index}].networkId`),
        maskedNetworkId: maskedNetworkId(network.maskedNetworkId, `discovered[${index}].maskedNetworkId`),
      };
    }),
    discoveryUnavailable: data.discoveryUnavailable === undefined
      ? false
      : requiredBoolean(data.discoveryUnavailable, "discoveryUnavailable"),
  };
}

export function decodeSetupInspection(value: unknown): SetupInspection {
  const data = object(value, "setup inspection");
  return {
    purpose: setupPurpose(data.purpose, "purpose"),
    maskedNetworkId: maskedNetworkId(data.maskedNetworkId, "maskedNetworkId"),
    expiresAt: requiredInteger(data.expiresAt, "expiresAt"),
    preloaded: requiredBoolean(data.preloaded, "preloaded"),
  };
}

export function decodeIssuedGrant(value: unknown): IssuedGrant {
  const envelope = object(value, "issued grant response");
  const data = object(envelope.grant, "issued grant");
  const setupUrl = requiredString(data.setupUrl, "setupUrl");
  if (!setupUrl.includes("/setup/#token=")) throw malformed("setupUrl");
  return {
    id: requiredString(data.id, "id"),
    purpose: setupPurpose(data.purpose, "purpose"),
    expiresAt: requiredInteger(data.expiresAt, "expiresAt"),
    setupUrl,
  };
}

/** Anything but a confirmed purge or a backend without channels counts as "may remain". */
export function decodeNetworkDeletion(value: unknown): NetworkDeletion {
  const data = object(value, "network deletion");
  if (data.deleted !== true) throw malformed("deleted");
  return {
    notificationsMayRemain: data.notificationPurge !== "purged" && data.notificationPurge !== "not_needed",
  };
}

export function decodeMember(value: unknown): Member {
  const data = object(value, "member");
  const rawDeviceInfo = object(data.deviceInfo, "deviceInfo");
  const deviceInfo: DeviceInfo = {
    virtualMac: requiredNullableString(rawDeviceInfo.virtualMac, "deviceInfo.virtualMac", 32),
    physicalIp: requiredNullableString(rawDeviceInfo.physicalIp, "deviceInfo.physicalIp", 64),
    os: requiredNullableString(rawDeviceInfo.os, "deviceInfo.os", 64),
    architecture: requiredNullableString(rawDeviceInfo.architecture, "deviceInfo.architecture", 64),
  };
  const nodeId = requiredString(data.nodeId, "nodeId");
  if (!/^[0-9a-f]{10}$/.test(nodeId)) throw malformed("nodeId");
  if (!Array.isArray(data.ipAssignments) || !data.ipAssignments.every((ip) => typeof ip === "string")) {
    throw malformed("ipAssignments");
  }
  if (data.online !== undefined && data.online !== null && typeof data.online !== "boolean") {
    throw malformed("online");
  }
  const controller = requiredBoolean(data.controller, "controller");
  const protectedMember = requiredBoolean(data.protected, "protected");
  if (controller !== protectedMember) throw malformed("controller/protected");
  return {
    nodeId,
    authorized: requiredBoolean(data.authorized, "authorized"),
    controller,
    protected: protectedMember,
    name: requiredString(data.name, "name"),
    ipAssignments: [...data.ipAssignments] as string[],
    clientVersion: nullableString(data.clientVersion, "clientVersion"),
    creationTime: nullableNumber(data.creationTime, "creationTime"),
    deviceInfo,
    online: data.online === true ? true : data.online === false ? false : null,
    lastSeenMs: nullableNumber(data.lastSeenMs, "lastSeenMs"),
    lastSeenAgoMs: nullableNumber(data.lastSeenAgoMs, "lastSeenAgoMs"),
    latency: nullableNumber(data.latency, "latency"),
    pathType: pathType(data.pathType),
    onlineSinceMs: data.online === true ? nullableNumber(data.onlineSinceMs, "onlineSinceMs") : null,
  };
}

function pathType(value: unknown): PathType | null {
  if (value === undefined || value === null) return null;
  if (value !== "direct" && value !== "relayed") throw malformed("pathType");
  return value;
}

export function decodeMemberSnapshot(value: unknown): MemberSnapshot {
  const data = object(value, "snapshot");
  const telemetry = object(data.peerTelemetry, "peerTelemetry");
  if (telemetry.status !== "ok" && telemetry.status !== "unavailable") throw malformed("peerTelemetry.status");
  if (!Array.isArray(data.members)) throw malformed("members");
  return {
    observedAtMs: requiredNumber(data.observedAtMs, "observedAtMs"),
    onlineWindowMs: requiredNumber(data.onlineWindowMs, "onlineWindowMs"),
    peerTelemetry: { status: telemetry.status },
    members: data.members.map(decodeMember),
  };
}

export function decodeApiError(status: number, value: unknown): ApiError {
  try {
    const data = object(value, "error response");
    const nested = object(data.error, "error");
    return new ApiError({
      status,
      code: requiredString(nested.code, "error.code"),
      message: requiredString(nested.message, "error.message"),
      requestId: requiredString(data.requestId, "requestId"),
      details: decodeErrorDetails(nested),
    });
  } catch {
    return new ApiError({ status, code: "unexpected_response", message: "The service returned an unexpected response.", requestId: "" });
  }
}

const ERROR_FIELD_PATTERN = /^[A-Za-z0-9]{1,32}$/;
const ERROR_IP_PATTERN = /^[0-9A-Fa-f:.]{2,45}$/;

/** Each detail is kept only when well formed; a bad one is dropped, never the error. */
function decodeErrorDetails(error: JsonObject): ApiErrorDetails {
  const details: ApiErrorDetails = {};
  if (typeof error.field === "string" && ERROR_FIELD_PATTERN.test(error.field)) details.field = error.field;
  if (Number.isSafeInteger(error.index) && (error.index as number) >= 0 && (error.index as number) <= 1000) {
    details.index = error.index as number;
  }
  const members = error.members;
  if (
    Array.isArray(members) && members.length <= 256
    && members.every((entry) => typeof entry === "object" && entry !== null
      && typeof entry.nodeId === "string" && /^[0-9a-f]{10}$/.test(entry.nodeId)
      && Array.isArray(entry.ips) && entry.ips.length <= 16
      && entry.ips.every((ip: unknown) => typeof ip === "string" && ERROR_IP_PATTERN.test(ip)))
  ) {
    details.members = members.map((entry) => ({ nodeId: entry.nodeId as string, ips: [...entry.ips] as string[] }));
  }
  return details;
}

const CAPABILITY_PATTERN = /^[a-z][A-Za-z0-9]{0,31}$/;
const CHANGED_FIELD_PATTERN = /^[a-z][A-Za-z]{0,31}$/;
/** Cursors are opaque to the browser; this only bounds what is passed back. */
const CURSOR_PATTERN = /^[A-Za-z0-9.~-]{1,128}$/;
const MEMBER_EVENT_ID_PATTERN = /^m:[1-9][0-9]{0,15}$/;
const REGISTRY_EVENT_ID_PATTERN = /^r:[A-Za-z0-9-]{1,64}$/;
const MEMBER_AUDIT_STATES: readonly MemberAuditState[] = ["available", "unavailable", "unsupported"];

const REASON_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

function channelId(value: unknown, label: string): string {
  if (typeof value !== "string" || !CHANNEL_ID_PATTERN.test(value)) throw malformed(label);
  return value;
}

function reason(value: unknown, label: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !REASON_PATTERN.test(value)) throw malformed(label);
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (!(allowed as readonly unknown[]).includes(value)) throw malformed(label);
  return value as T;
}

/** An actor this console does not know reads as unrecorded instead of failing the page. */
function auditActor(value: unknown): AuditActor | null {
  return (AUDIT_ACTORS as readonly unknown[]).includes(value) ? value as AuditActor : null;
}

function cursor(value: unknown): string | null {
  if (value !== null && !(typeof value === "string" && CURSOR_PATTERN.test(value))) throw malformed("nextCursor");
  return value;
}

/** Keeps only the documented fields, so a value a backend wrongly adds never reaches the UI. */
export function decodeAuditEvent(value: unknown): AuditEvent {
  const data = object(value, "event");
  const id = requiredString(data.id, "id");
  const timestampMs = requiredInteger(data.timestampMs, "timestampMs");
  if (data.source === "registry") {
    if (!REGISTRY_EVENT_ID_PATTERN.test(id)) throw malformed("id");
    return {
      id,
      source: "registry",
      timestampMs,
      type: oneOf(data.type, OWNER_REGISTRY_EVENT_TYPES, "type"),
      actor: auditActor(data.actor),
    };
  }
  if (data.source !== "member" && data.source !== "channel") throw malformed("source");
  // Channel events come from the same backend Audit store, so they share the member id space.
  if (!MEMBER_EVENT_ID_PATTERN.test(id)) throw malformed("id");
  const channelEvent = data.source === "channel";
  const type = channelEvent ? null : oneOf(data.type, MEMBER_AUDIT_EVENT_TYPES, "type");
  // A config change concerns the whole Network, and most channel events no Member;
  // every Member change names its Member.
  const nodeId = channelEvent || type === "config.updated" ? data.nodeId ?? null : requiredString(data.nodeId, "nodeId");
  if (nodeId !== null && !(typeof nodeId === "string" && /^[0-9a-f]{10}$/.test(nodeId) && type !== "config.updated")) {
    throw malformed("nodeId");
  }
  if (
    !Array.isArray(data.changedFields)
    || !data.changedFields.every((field) => typeof field === "string" && CHANGED_FIELD_PATTERN.test(field))
  ) throw malformed("changedFields");
  const changedFields = [...data.changedFields] as string[];
  const requestId = requiredNullableString(data.requestId ?? null, "requestId", 64);
  if (channelEvent) {
    return {
      id,
      source: "channel",
      timestampMs,
      type: oneOf(data.type, CHANNEL_AUDIT_EVENT_TYPES, "type"),
      channelId: channelId(data.channelId, "channelId"),
      nodeId,
      changedFields,
      reason: reason(data.reason, "reason"),
      requestId,
      actor: auditActor(data.actor),
    };
  }
  if (type === null) throw malformed("type");
  return {
    id,
    source: "member",
    timestampMs,
    type,
    nodeId,
    changedFields,
    requestId,
    actor: auditActor(data.actor),
  };
}

/**
 * Keeps only the documented, redacted fields: a webhook URL or key, or a Telegram bot
 * token, never reaches the UI.
 */
function decodeChannel(value: unknown): NotificationChannel {
  const data = object(value, "channel");
  if (data.type !== "webhook" && data.type !== "telegram") throw malformed("type");
  if (data.locale !== "en" && data.locale !== "zh") throw malformed("locale");
  const name = requiredString(data.name, "name");
  if (name.length === 0 || name.length > 64) throw malformed("name");
  let lastResult: NotificationChannel["lastResult"] = null;
  if (data.lastResult !== null) {
    try {
      const result = object(data.lastResult, "lastResult");
      lastResult = {
        atMs: requiredInteger(result.atMs, "lastResult"),
        ok: requiredBoolean(result.ok, "lastResult"),
        reason: reason(result.reason, "lastResult"),
      };
    } catch {
      throw malformed("lastResult");
    }
  }
  const base = {
    id: channelId(data.id, "id"),
    name,
    enabled: requiredBoolean(data.enabled, "enabled"),
    locale: data.locale as NotificationLocale,
    createdMs: requiredInteger(data.createdMs, "createdMs"),
    updatedMs: requiredInteger(data.updatedMs, "updatedMs"),
    lastResult,
  };
  if (data.type === "telegram") {
    const telegram = object(data.telegram, "telegram");
    const chatId = requiredString(telegram.chatId, "telegram.chatId");
    if (chatId.length === 0 || chatId.length > 40) throw malformed("telegram.chatId");
    return {
      ...base,
      type: "telegram",
      telegram: { chatId, botTokenSet: requiredBoolean(telegram.botTokenSet, "telegram.botTokenSet") },
    };
  }
  const webhook = object(data.webhook, "webhook");
  const urlSummary = requiredString(webhook.urlSummary, "webhook.urlSummary");
  if (urlSummary.length > 300) throw malformed("webhook.urlSummary");
  return {
    ...base,
    type: "webhook",
    webhook: { urlSummary, hmacKeySet: requiredBoolean(webhook.hmacKeySet, "webhook.hmacKeySet") },
  };
}

export function decodeNotificationChannels(value: unknown): NotificationChannel[] {
  const data = object(value, "channels");
  if (!Array.isArray(data.channels)) throw malformed("channels");
  return data.channels.map(decodeChannel);
}

export function decodeNotificationChannel(value: unknown): NotificationChannel {
  return decodeChannel(object(value, "response").channel);
}

export function decodeNotificationTestResult(value: unknown): NotificationTestResult {
  const result = object(object(value, "response").result, "result");
  return { ok: requiredBoolean(result.ok, "result.ok"), reason: reason(result.reason, "result.reason") };
}

export function decodeAuditPage(value: unknown): AuditPage {
  const data = object(value, "audit");
  if (!Array.isArray(data.events)) throw malformed("events");
  return {
    events: data.events.map(decodeAuditEvent),
    nextCursor: cursor(data.nextCursor),
    memberAudit: oneOf(data.memberAudit, MEMBER_AUDIT_STATES, "memberAudit"),
  };
}

export function decodeAdminAuditPage(value: unknown): AdminAuditPage {
  const data = object(value, "audit");
  if (!Array.isArray(data.events)) throw malformed("events");
  const events = data.events.map((item): AdminAuditEvent => {
    const event = object(item, "event");
    const id = requiredString(event.id, "id");
    if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw malformed("id");
    return {
      id,
      type: oneOf(event.type, ADMIN_AUDIT_EVENT_TYPES, "type"),
      timestampMs: requiredInteger(event.timestampMs, "timestampMs"),
      maskedNetworkId: event.maskedNetworkId === null ? null : maskedNetworkId(event.maskedNetworkId, "maskedNetworkId"),
      privateLabel: requiredNullableString(event.privateLabel ?? null, "privateLabel", 64),
      actor: auditActor(event.actor),
    };
  });
  return { events, nextCursor: cursor(data.nextCursor) };
}

export function decodeCapabilities(value: unknown): string[] {
  const data = object(value, "capabilities");
  if (
    !Array.isArray(data.capabilities)
    || !data.capabilities.every((name) => typeof name === "string" && CAPABILITY_PATTERN.test(name))
  ) throw malformed("capabilities");
  return [...data.capabilities] as string[];
}

const REVISION_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const IP_PATTERN = /^[0-9A-Fa-f:.]{2,45}$/;
const CIDR_PATTERN = /^[0-9A-Fa-f:.]{2,45}\/[0-9]{1,3}$/;

function patterned(value: unknown, pattern: RegExp, label: string): string {
  if (typeof value !== "string" || !pattern.test(value)) throw malformed(label);
  return value;
}

function jsonList(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw malformed(label);
  return structuredClone(value);
}

function list<T>(value: unknown, label: string, item: (entry: unknown) => T): T[] {
  if (!Array.isArray(value)) throw malformed(label);
  return value.map(item);
}

function decodeDns(value: unknown): NetworkDns | null {
  if (value === null) return null;
  const data = object(value, "dns");
  if (typeof data.domain !== "string" || data.domain.length > 253 || /[\u0000-\u001f\u007f]/.test(data.domain)) {
    throw malformed("dns");
  }
  return { domain: data.domain, servers: list(data.servers, "dns", (server) => patterned(server, IP_PATTERN, "dns")) };
}

function decodeNetworkConfig(value: unknown): NetworkConfig {
  const data = object(value, "config");
  const v4 = object(data.v4AssignMode, "v4AssignMode");
  const v6 = object(data.v6AssignMode, "v6AssignMode");
  return {
    name: requiredString(data.name, "name"),
    private: requiredBoolean(data.private, "private"),
    enableBroadcast: requiredBoolean(data.enableBroadcast, "enableBroadcast"),
    mtu: requiredInteger(data.mtu, "mtu"),
    multicastLimit: requiredInteger(data.multicastLimit, "multicastLimit"),
    v4AssignMode: { zt: requiredBoolean(v4.zt, "v4AssignMode") },
    v6AssignMode: {
      zt: requiredBoolean(v6.zt, "v6AssignMode"),
      "6plane": requiredBoolean(v6["6plane"], "v6AssignMode"),
      rfc4193: requiredBoolean(v6.rfc4193, "v6AssignMode"),
    },
    routes: list(data.routes, "routes", (entry) => {
      const route = object(entry, "routes");
      if (route.via !== null && typeof route.via !== "string") throw malformed("routes");
      return {
        target: patterned(route.target, CIDR_PATTERN, "routes"),
        via: route.via === null ? null : patterned(route.via, IP_PATTERN, "routes"),
      };
    }),
    ipAssignmentPools: list(data.ipAssignmentPools, "ipAssignmentPools", (entry) => {
      const pool = object(entry, "ipAssignmentPools");
      return {
        ipRangeStart: patterned(pool.ipRangeStart, IP_PATTERN, "ipAssignmentPools"),
        ipRangeEnd: patterned(pool.ipRangeEnd, IP_PATTERN, "ipAssignmentPools"),
      };
    }),
    dns: decodeDns(data.dns),
    rules: jsonList(data.rules, "rules"),
    capabilities: jsonList(data.capabilities, "capabilities"),
    tags: jsonList(data.tags, "tags"),
  };
}

export function decodeNetworkConfigSnapshot(value: unknown): NetworkConfigSnapshot {
  const data = object(value, "networkConfig");
  return {
    revision: patterned(data.revision, REVISION_PATTERN, "revision"),
    config: decodeNetworkConfig(data.config),
  };
}

const NODE_PATTERN = /^[0-9a-f]{10}$/;
const VERSION_PATTERN = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const ENDPOINT_PATTERN = /^[0-9A-Fa-f:.]{2,45}\/[0-9]{1,5}$/;

function nullablePatterned(value: unknown, pattern: RegExp, label: string): string | null {
  return value === null ? null : patterned(value, pattern, label);
}

function nullableLatency(value: unknown, label: string): number | null {
  return value === null ? null : requiredInteger(value, label);
}

/** Copies only the documented fields, so nothing else a backend sends (such as an address) reaches the UI. */
function decodeConnectivityPeer(value: unknown): ConnectivityPeer {
  const data = object(value, "peers");
  const kind = pathType(data.pathType);
  if (kind === null) throw malformed("pathType");
  return {
    nodeId: patterned(data.nodeId, NODE_PATTERN, "peers.nodeId"),
    name: requiredString(data.name, "peers.name"),
    pathType: kind,
    latency: nullableLatency(data.latency, "peers.latency"),
    version: nullablePatterned(data.version, VERSION_PATTERN, "peers.version"),
    online: requiredBoolean(data.online, "peers.online"),
  };
}

function decodeConnectivityRoot(value: unknown): ConnectivityRoot {
  const data = object(value, "roots");
  if (data.role !== "planet" && data.role !== "moon") throw malformed("roots.role");
  return {
    nodeId: patterned(data.nodeId, NODE_PATTERN, "roots.nodeId"),
    role: data.role,
    endpoints: list(data.endpoints, "roots.endpoints", (endpoint) => patterned(endpoint, ENDPOINT_PATTERN, "roots.endpoints")),
    latency: nullableLatency(data.latency, "roots.latency"),
    version: nullablePatterned(data.version, VERSION_PATTERN, "roots.version"),
    reachable: requiredBoolean(data.reachable, "roots.reachable"),
  };
}

export function decodeConnectivitySnapshot(value: unknown): ConnectivitySnapshot {
  const data = object(value, "peers");
  const telemetry = object(data.peerTelemetry, "peerTelemetry");
  if (telemetry.status !== "ok" && telemetry.status !== "unavailable") throw malformed("peerTelemetry.status");
  return {
    observedAtMs: requiredInteger(data.observedAtMs, "observedAtMs"),
    peerTelemetry: { status: telemetry.status },
    peers: list(data.peers, "peers", decodeConnectivityPeer),
    roots: list(data.roots, "roots", decodeConnectivityRoot),
  };
}
