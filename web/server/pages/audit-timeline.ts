// Audit timelines (ticket 05). A Network owner sees one timeline merged from two stores:
// member Audit events from the Network's backend and the owner-relevant Registry Audit
// events from D1 (or the Docker deployment's SQLite). The Admin sees Registry events only.
//
// The owner cursor holds a position in each stream, `<member>.<registry>`:
//   member   = `n` (not started) | `x` (exhausted or skipped) | backend event id
//   registry = `n` | `x` | `<createdAt>~<event id>`
// Both streams are keyset-paged, so events recorded between page requests are newer than
// every position and never shift or repeat later pages.
import type { RegistryAuditRow } from "./network-registry";
import { CHANNEL_ID, normalizeNodeId } from "./security";
import { AUDIT_ACTORS, type AuditActor } from "./types";

/** The backend's own Audit events: Member changes, and Network config changes (no Member). */
export const MEMBER_AUDIT_TYPES = [
  "member.approved",
  "member.rejected",
  "member.updated",
  "member.deauthorized",
  "member.deleted",
  "config.updated",
] as const;

const CONFIG_AUDIT_TYPE = "config.updated";

/** Notification channel events (ticket 11), recorded by the backend in its member Audit store. */
export const CHANNEL_AUDIT_TYPES = [
  "channel.created",
  "channel.updated",
  "channel.deleted",
  "channel.delivery_failed",
] as const;

/** Everything the backend's `/v1/audit` stream may carry. */
export const BACKEND_AUDIT_TYPES = [...MEMBER_AUDIT_TYPES, ...CHANNEL_AUDIT_TYPES] as const;

/** Registry events a Network owner sees in their timeline: password changes and Setup link use. */
export const OWNER_REGISTRY_AUDIT_TYPES = [
  "network.password_changed",
  "grant.claim.consumed",
  "grant.reset.consumed",
  "grant.rebind.consumed",
] as const;

/** Every Registry event the Admin's view lists. Rows with other actions are never returned. */
export const ADMIN_REGISTRY_AUDIT_TYPES = [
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

const MAX_INTEGER = 2 ** 53;
export const AUDIT_PAGE_DEFAULT = 50;
export const AUDIT_PAGE_MAX = 200;
const REGISTRY_ID = "[A-Za-z0-9-]{1,64}";
const OWNER_CURSOR = new RegExp(`^(n|x|[1-9][0-9]{0,15})\\.(n|x|([0-9]{1,16})~(${REGISTRY_ID}))$`, "u");
const ADMIN_CURSOR = new RegExp(`^([0-9]{1,16})~(${REGISTRY_ID})$`, "u");

type MemberPosition = { state: "start" } | { state: "done" } | { state: "after"; id: number };
type RegistryPosition = { state: "start" } | { state: "done" } | { state: "after"; createdAt: number; id: string };

export interface OwnerAuditQuery {
  /** null: every member type (no `type` sent to the backend). */
  memberTypes: string[] | null;
  registryTypes: string[];
  since?: number;
  until?: number;
  nodeId?: string;
  limit: number;
  member: MemberPosition;
  registry: RegistryPosition;
}

export interface AdminAuditQuery {
  types: string[];
  since?: number;
  until?: number;
  limit: number;
  before?: { createdAt: number; id: string };
}

/** Reads whitelisted keys, each at most once; null when anything else is present. */
function readParams(request: Request, allowed: readonly string[]): Map<string, string> | null {
  const values = new Map<string, string>();
  for (const [key, value] of new URL(request.url).searchParams) {
    if (!allowed.includes(key) || values.has(key)) return null;
    values.set(key, value);
  }
  return values;
}

function integer(raw: string | undefined, minimum: number, maximum: number): number | undefined | null {
  if (raw === undefined) return undefined;
  if (!/^[0-9]{1,16}$/u.test(raw)) return null;
  const value = Number(raw);
  return value >= minimum && value <= maximum ? value : null;
}

function readCommon(values: Map<string, string>): { since?: number; until?: number; limit: number } | null {
  const since = integer(values.get("since"), 0, MAX_INTEGER);
  const until = integer(values.get("until"), 0, MAX_INTEGER);
  const limit = integer(values.get("limit"), 1, AUDIT_PAGE_MAX);
  if (since === null || until === null || limit === null) return null;
  return {
    ...(since === undefined ? {} : { since }),
    ...(until === undefined ? {} : { until }),
    limit: limit ?? AUDIT_PAGE_DEFAULT,
  };
}

function readTypes(raw: string | undefined, known: readonly string[]): string[] | undefined | null {
  if (raw === undefined) return undefined;
  const types = raw.split(",");
  return types.every((type) => known.includes(type)) ? [...new Set(types)] : null;
}

/** The owner's timeline query; null for any parameter outside the whitelist or out of range. */
export function parseOwnerAuditQuery(request: Request): OwnerAuditQuery | null {
  const values = readParams(request, ["type", "since", "until", "nodeId", "cursor", "limit"]);
  if (!values) return null;
  const common = readCommon(values);
  if (!common) return null;
  const types = readTypes(values.get("type"), [...BACKEND_AUDIT_TYPES, ...OWNER_REGISTRY_AUDIT_TYPES]);
  if (types === null) return null;
  const rawNodeId = values.get("nodeId");
  const nodeId = rawNodeId === undefined ? undefined : normalizeNodeId(rawNodeId);
  if (nodeId === null) return null;

  let member: MemberPosition = { state: "start" };
  let registry: RegistryPosition = { state: "start" };
  const rawCursor = values.get("cursor");
  if (rawCursor !== undefined) {
    const match = OWNER_CURSOR.exec(rawCursor);
    if (!match) return null;
    const [, memberPart, registryPart, createdAt, registryId] = match;
    if (memberPart === "x") member = { state: "done" };
    else if (memberPart !== "n") {
      const id = Number(memberPart);
      if (id > MAX_INTEGER) return null;
      member = { state: "after", id };
    }
    if (registryPart === "x") registry = { state: "done" };
    else if (registryPart !== "n") {
      const at = Number(createdAt);
      if (at > MAX_INTEGER) return null;
      registry = { state: "after", createdAt: at, id: registryId! };
    }
  }

  return {
    ...common,
    memberTypes: types === undefined ? null : types.filter((type) => (BACKEND_AUDIT_TYPES as readonly string[]).includes(type)),
    // A Member filter narrows the timeline to that Member, which no Registry event concerns.
    registryTypes: nodeId !== undefined ? [] : types === undefined
      ? [...OWNER_REGISTRY_AUDIT_TYPES]
      : types.filter((type) => (OWNER_REGISTRY_AUDIT_TYPES as readonly string[]).includes(type)),
    ...(nodeId === undefined ? {} : { nodeId }),
    member,
    registry,
  };
}

export function wantsMemberEvents(query: OwnerAuditQuery): boolean {
  return query.member.state !== "done" && (query.memberTypes === null || query.memberTypes.length > 0);
}

export function wantsRegistryEvents(query: OwnerAuditQuery): boolean {
  return query.registry.state !== "done" && query.registryTypes.length > 0;
}

/** The backend `/v1/audit` query for the member stream's next page. */
export function backendAuditPath(query: OwnerAuditQuery): string {
  const params = new URLSearchParams();
  if (query.memberTypes !== null) params.set("type", query.memberTypes.join(","));
  if (query.since !== undefined) params.set("since", String(query.since));
  if (query.until !== undefined) params.set("until", String(query.until));
  if (query.nodeId !== undefined) params.set("nodeId", query.nodeId);
  if (query.member.state === "after") params.set("cursor", String(query.member.id));
  params.set("limit", String(query.limit));
  return `/v1/audit?${params.toString()}`;
}

export interface MemberAuditEvent {
  id: number;
  timestampMs: number;
  type: string;
  /** Null for a Network config change, and for a channel event that concerns no member. */
  nodeId: string | null;
  changedFields: string[];
  requestId: string | null;
  /** Who made the change; null when the backend recorded none (older events, older backends). */
  actor: AuditActor | null;
  /** Channel events only: the channel, and why a delivery failed. Never a URL or key. */
  channelId?: string;
  reason?: string | null;
}

export interface MemberAuditPage {
  events: MemberAuditEvent[];
  nextCursor: number | null;
}

const CHANGED_FIELD = /^[a-z][A-Za-z]{0,31}$/u;
const REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/u;
const REASON = /^[a-z][a-z0-9_]{0,63}$/u;

function safeInteger(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

/**
 * Keeps only the documented fields of a backend audit page; null when the page is malformed,
 * so a broken backend degrades like an unreachable one instead of leaking unexpected data.
 */
export function parseMemberAuditPage(value: unknown): MemberAuditPage | null {
  if (!value || typeof value !== "object") return null;
  const body = value as Record<string, unknown>;
  if (!Array.isArray(body.events)) return null;
  const events: MemberAuditEvent[] = [];
  for (const item of body.events as unknown[]) {
    if (!item || typeof item !== "object") return null;
    const event = item as Record<string, unknown>;
    const channelEvent = typeof event.type === "string" && (CHANNEL_AUDIT_TYPES as readonly string[]).includes(event.type);
    if (
      !safeInteger(event.id, 1)
      || !safeInteger(event.timestampMs, 0)
      || typeof event.type !== "string" || !(BACKEND_AUDIT_TYPES as readonly string[]).includes(event.type)
      || (event.type === CONFIG_AUDIT_TYPE
        ? event.nodeId !== null
        : !(
          (typeof event.nodeId === "string" && /^[0-9a-f]{10}$/u.test(event.nodeId))
          || (channelEvent && event.nodeId === null)
        ))
      || !Array.isArray(event.changedFields)
      || !event.changedFields.every((field) => typeof field === "string" && CHANGED_FIELD.test(field))
      || (channelEvent && !(typeof event.channelId === "string" && CHANNEL_ID.test(event.channelId)))
    ) return null;
    const requestId = typeof event.requestId === "string" && REQUEST_ID.test(event.requestId) ? event.requestId : null;
    events.push({
      id: event.id,
      timestampMs: event.timestampMs,
      type: event.type,
      nodeId: event.nodeId as string | null,
      changedFields: [...event.changedFields] as string[],
      requestId,
      actor: (AUDIT_ACTORS as readonly unknown[]).includes(event.actor) ? event.actor as AuditActor : null,
      ...(channelEvent
        ? {
          channelId: event.channelId as string,
          reason: typeof event.reason === "string" && REASON.test(event.reason) ? event.reason : null,
        }
        : {}),
    });
  }
  const cursor = body.nextCursor;
  if (cursor !== null && !(typeof cursor === "string" && /^[1-9][0-9]{0,15}$/u.test(cursor))) return null;
  return { events, nextCursor: cursor === null ? null : Number(cursor) };
}

export type TimelineEvent =
  | ({ id: string; source: "member" | "channel" } & Omit<MemberAuditEvent, "id">)
  | { id: string; source: "registry"; type: string; timestampMs: number; actor: AuditActor | null };

function encodeMember(position: MemberPosition): string {
  return position.state === "start" ? "n" : position.state === "done" ? "x" : String(position.id);
}

function encodeRegistry(position: RegistryPosition): string {
  return position.state === "start" ? "n" : position.state === "done" ? "x" : `${position.createdAt}~${position.id}`;
}

/**
 * Merges one page, newest first, from the member stream (`member`: one backend page of up to
 * `limit` events, or null when it is not read) and the Registry stream (`registry`: up to
 * `limit + 1` rows, or null). A stream that is not read is finished for this pagination.
 */
export function mergeOwnerTimeline(
  query: OwnerAuditQuery,
  member: MemberAuditPage | null,
  registry: RegistryAuditRow[] | null,
): { events: TimelineEvent[]; nextCursor: string | null } {
  const memberEvents = member?.events ?? [];
  const registryRows = registry ?? [];
  const events: TimelineEvent[] = [];
  let memberUsed = 0;
  let registryUsed = 0;
  while (events.length < query.limit && (memberUsed < memberEvents.length || registryUsed < registryRows.length)) {
    const nextMember = memberEvents[memberUsed];
    const nextRegistry = registryRows[registryUsed];
    if (nextMember && (!nextRegistry || nextMember.timestampMs >= nextRegistry.createdAt)) {
      const { id, ...rest } = nextMember;
      // Channel events share the backend stream (and its `m:` ids and cursor) but are told apart.
      const source = rest.channelId === undefined ? "member" : "channel";
      events.push({ id: `m:${id}`, source, ...rest });
      memberUsed += 1;
    } else {
      events.push({
        id: `r:${nextRegistry!.id}`,
        source: "registry",
        type: nextRegistry!.action,
        timestampMs: nextRegistry!.createdAt,
        actor: nextRegistry!.actor,
      });
      registryUsed += 1;
    }
  }

  let memberPosition: MemberPosition;
  if (!member) memberPosition = { state: "done" };
  else if (memberUsed === 0) memberPosition = memberEvents.length === 0 ? { state: "done" } : query.member;
  else if (memberUsed === memberEvents.length && member.nextCursor === null) memberPosition = { state: "done" };
  else memberPosition = { state: "after", id: memberEvents[memberUsed - 1]!.id };

  let registryPosition: RegistryPosition;
  if (!registry || registryUsed === registryRows.length) registryPosition = { state: "done" };
  else if (registryUsed === 0) registryPosition = query.registry;
  else {
    const last = registryRows[registryUsed - 1]!;
    registryPosition = { state: "after", createdAt: last.createdAt, id: last.id };
  }

  const finished = memberPosition.state === "done" && registryPosition.state === "done";
  return {
    events,
    nextCursor: finished ? null : `${encodeMember(memberPosition)}.${encodeRegistry(registryPosition)}`,
  };
}

/** The Admin's Registry audit query; null for any parameter outside the whitelist or out of range. */
export function parseAdminAuditQuery(request: Request): AdminAuditQuery | null {
  const values = readParams(request, ["type", "since", "until", "cursor", "limit"]);
  if (!values) return null;
  const common = readCommon(values);
  if (!common) return null;
  const types = readTypes(values.get("type"), ADMIN_REGISTRY_AUDIT_TYPES);
  if (types === null) return null;
  const rawCursor = values.get("cursor");
  let before: AdminAuditQuery["before"];
  if (rawCursor !== undefined) {
    const match = ADMIN_CURSOR.exec(rawCursor);
    if (!match || Number(match[1]) > MAX_INTEGER) return null;
    before = { createdAt: Number(match[1]), id: match[2]! };
  }
  return { ...common, types: types ?? [...ADMIN_REGISTRY_AUDIT_TYPES], ...(before ? { before } : {}) };
}

/** One Admin page from up to `limit + 1` rows. Only the masked Network ID leaves the Registry. */
export function adminAuditPage(query: AdminAuditQuery, rows: RegistryAuditRow[]) {
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  return {
    events: page.map((row) => ({
      id: row.id,
      type: row.action,
      timestampMs: row.createdAt,
      maskedNetworkId: row.maskedNetworkId,
      privateLabel: row.privateLabel,
      actor: row.actor,
    })),
    nextCursor: rows.length > query.limit && last ? `${last.createdAt}~${last.id}` : null,
  };
}
