import { decryptNetworkConfig, validateUpstreamOrigin } from "./network-security";
import { apiError, requestId } from "./responses";
import type { AuditActor, Capability, NetworkConfig, NetworkPolicy, NetworkRecord, PagesEnv } from "./types";

type UpstreamMethod = "GET" | "POST" | "PATCH" | "DELETE";

export interface ScopedProxyOptions {
  method: UpstreamMethod;
  path: string;
  body?: unknown;
  /** Who acts, sent as `X-Actor` so the backend can record it on the Audit event. */
  actor?: AuditActor;
  /** Aborts the upstream call; an aborted call is treated as unreachable. */
  signal?: AbortSignal;
}

function validIpv4(value: string): boolean {
  const parts = value.split(".");
  return parts.length === 4 && parts.every((part) => /^\d{1,3}$/u.test(part) && Number(part) <= 255);
}

function ipv4Number(value: string): number | null {
  if (!validIpv4(value)) return null;
  return value.split(".").reduce((total, part) => total * 256 + Number(part), 0);
}

function validPolicyRange(cidr: string, first: string, last: string): boolean {
  const [address, prefixText] = cidr.split("/");
  const base = address ? ipv4Number(address) : null;
  const firstNumber = ipv4Number(first);
  const lastNumber = ipv4Number(last);
  const prefix = Number(prefixText);
  if (
    base === null
    || firstNumber === null
    || lastNumber === null
    || !Number.isInteger(prefix)
    || prefix < 0
    || prefix > 30
  ) return false;
  const blockSize = 2 ** (32 - prefix);
  const network = Math.floor(base / blockSize) * blockSize;
  return base === network
    && firstNumber === network + 1
    && lastNumber === network + blockSize - 2;
}

const CAPABILITY_PATTERN = /^[a-z][A-Za-z0-9]{0,31}$/u;
const MAX_CAPABILITIES = 32;

/** Keep well-formed capability names; a missing or malformed field means "none declared". */
function parseCapabilities(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names = value.filter((item): item is string => typeof item === "string" && CAPABILITY_PATTERN.test(item));
  return [...new Set(names)].slice(0, MAX_CAPABILITIES);
}

function parsePolicy(value: unknown, expectedNetworkId: string): NetworkPolicy | null {
  if (!value || typeof value !== "object") return null;
  const input = value as Record<string, unknown>;
  const range = input.usableIpRange;
  if (
    input.apiVersion !== 1
    || input.networkId !== expectedNetworkId
    || input.controllerNodeId !== expectedNetworkId.slice(0, 10)
    || typeof input.managedSubnet !== "string"
    || !/^\d{1,3}(?:\.\d{1,3}){3}\/(?:[1-9]|[12]\d|3[0-2])$/u.test(input.managedSubnet)
    || !range || typeof range !== "object"
  ) return null;
  const first = (range as Record<string, unknown>).first;
  const last = (range as Record<string, unknown>).last;
  if (
    typeof first !== "string" || typeof last !== "string"
    || !validPolicyRange(input.managedSubnet, first, last)
  ) return null;
  return {
    apiVersion: 1,
    networkId: expectedNetworkId,
    controllerNodeId: input.controllerNodeId,
    managedSubnet: input.managedSubnet,
    usableIpRange: { first, last },
    capabilities: parseCapabilities(input.capabilities),
    requestId: typeof input.requestId === "string" ? input.requestId : undefined,
  };
}

/**
 * The one way the BFF calls a backend: bearer, caller and request ID headers, the Network
 * scope (none for backend-wide calls such as `GET /v1/networks`), no redirect following. An
 * unreachable backend answers 502 upstream_unavailable.
 */
async function upstreamFetch(
  request: Request,
  networkId: string | null,
  config: NetworkConfig,
  options: ScopedProxyOptions,
): Promise<Response> {
  const id = requestId(request);
  const headers = new Headers({
    Authorization: `Bearer ${config.bffBearer}`,
    "User-Agent": "zt-pages-backend/1.0",
    "X-Caller": "pages-backend",
    "X-Request-ID": id,
    Accept: "application/json",
  });
  if (networkId !== null) headers.set("X-ZT-Network-ID", networkId);
  if (options.actor) headers.set("X-Actor", options.actor);
  let body: string | undefined;
  if (options.body !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(options.body);
  }
  try {
    return await fetch(`${config.upstreamOrigin}${options.path}`, {
      method: options.method,
      headers,
      body,
      redirect: "manual",
      signal: options.signal,
    });
  } catch {
    return apiError(request, 502, "upstream_unavailable", "无法连接后端服务", id);
  }
}

function isJson(response: Response): boolean {
  return (response.headers.get("Content-Type") ?? "").toLowerCase().startsWith("application/json");
}

/**
 * Why a successful backend answer cannot be trusted as this Network's: it names another
 * Network (or none), or it is not JSON. Null when it can be.
 */
function unscopedAnswer(request: Request, response: Response, networkId: string): Response | null {
  if (response.headers.get("X-ZT-Network-ID") !== networkId) {
    return apiError(request, 502, "network_identity_mismatch", "后端网络身份不匹配");
  }
  if (!isJson(response)) return apiError(request, 502, "invalid_upstream_response", "后端返回格式无效");
  return null;
}

function safeResponseRequestId(value: string | null, fallback: string): string {
  return value && /^[A-Za-z0-9._-]{1,64}$/u.test(value) ? value : fallback;
}

const ERROR_FIELD_PATTERN = /^[A-Za-z0-9]{1,32}$/u;
const NODE_ID_PATTERN = /^[0-9a-f]{10}$/u;
const ADDRESS_PATTERN = /^[0-9A-Fa-f:.]{2,45}$/u;
const MAX_ERROR_MEMBERS = 256;
const MAX_ERROR_MEMBER_IPS = 16;

/**
 * The documented machine-readable extras of a backend error (the offending field, a list
 * index, the affected Members), rebuilt from validated values; anything else is dropped.
 */
function errorDetails(error: Record<string, unknown>): Record<string, unknown> {
  const details: Record<string, unknown> = {};
  if (typeof error.field === "string" && ERROR_FIELD_PATTERN.test(error.field)) details.field = error.field;
  if (Number.isInteger(error.index) && Number(error.index) >= 0 && Number(error.index) <= 1_000) {
    details.index = error.index;
  }
  const members = error.members;
  if (Array.isArray(members) && members.length <= MAX_ERROR_MEMBERS) {
    const parsed = members.map((item: unknown) => {
      if (!item || typeof item !== "object") return null;
      const { nodeId, ips } = item as Record<string, unknown>;
      if (
        typeof nodeId !== "string" || !NODE_ID_PATTERN.test(nodeId)
        || !Array.isArray(ips) || ips.length > MAX_ERROR_MEMBER_IPS
        || !ips.every((ip) => typeof ip === "string" && ADDRESS_PATTERN.test(ip))
      ) return null;
      return { nodeId, ips: [...ips] as string[] };
    });
    if (parsed.every((item) => item !== null)) details.members = parsed;
  }
  return details;
}

async function readUpstreamError(
  response: Response,
  fallbackRequestId: string,
): Promise<{ code: string; message: string; requestId: string; details: Record<string, unknown> }> {
  let code = "upstream_error";
  let message = "后端请求失败";
  let details: Record<string, unknown> = {};
  if (isJson(response)) {
    try {
      const body = await response.json() as {
        error?: { code?: unknown; message?: unknown };
        requestId?: unknown;
      };
      if (typeof body.error?.code === "string" && /^[a-z0-9_]{1,64}$/u.test(body.error.code)) {
        code = body.error.code;
      }
      if (
        typeof body.error?.message === "string"
        && body.error.message.length <= 256
        && !/[\u0000-\u001f\u007f]/u.test(body.error.message)
      ) {
        message = body.error.message;
      }
      if (body.error && typeof body.error === "object") details = errorDetails(body.error as Record<string, unknown>);
    } catch {
      // Replace malformed upstream content with a bounded safe summary.
    }
  }
  return {
    code,
    message,
    requestId: safeResponseRequestId(response.headers.get("X-Request-ID"), fallbackRequestId),
    details,
  };
}

/** Whether the backend declared one of the features the BFF gates on. */
export function declares(policy: NetworkPolicy, capability: Capability): boolean {
  return policy.capabilities.includes(capability);
}

async function discoverNetwork(
  request: Request,
  networkId: string,
  config: NetworkConfig,
  signal?: AbortSignal,
): Promise<NetworkPolicy | Response> {
  const response = await upstreamFetch(request, networkId, config, { method: "GET", path: "/v1/network", signal });
  if (response.status >= 300 && response.status < 400) {
    return apiError(request, 502, "upstream_redirect_rejected", "后端身份验证失败");
  }
  if (!response.ok) {
    const fallbackId = requestId(request);
    const upstream = await readUpstreamError(response, fallbackId);
    if (response.status === 401 || upstream.code === "unauthorized") {
      return apiError(request, 502, "upstream_auth_failed", "后端凭据验证失败", upstream.requestId);
    }
    return apiError(request, 502, "upstream_verification_failed", "无法验证后端网络身份", upstream.requestId);
  }
  const unscoped = unscopedAnswer(request, response, networkId);
  if (unscoped) return unscoped;
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return apiError(request, 502, "invalid_upstream_response", "后端返回格式无效");
  }
  return parsePolicy(body, networkId)
    ?? apiError(request, 502, "network_identity_mismatch", "后端网络身份不匹配");
}

/** Lists the Network IDs a multi-Network backend serves (`GET /v1/networks`), or null. */
export async function listBackendNetworks(request: Request, config: NetworkConfig): Promise<string[] | null> {
  const response = await upstreamFetch(request, null, config, { method: "GET", path: "/v1/networks" });
  if (!response.ok || !isJson(response)) return null;
  try {
    const body = await response.json() as { apiVersion?: unknown; networks?: unknown };
    if (body.apiVersion !== 1 || !Array.isArray(body.networks)) return null;
    const ids: unknown[] = body.networks.map((item: unknown) => (
      item && typeof item === "object" ? (item as Record<string, unknown>).networkId : null
    ));
    return ids.every((id): id is string => typeof id === "string" && /^[0-9a-f]{16}$/u.test(id))
      ? [...new Set(ids as string[])].sort()
      : null;
  } catch {
    return null;
  }
}

async function proxyNetworkUpstream(
  request: Request,
  networkId: string,
  config: NetworkConfig,
  options: ScopedProxyOptions,
): Promise<Response> {
  const response = await upstreamFetch(request, networkId, config, options);
  if (response.status >= 300 && response.status < 400) {
    return apiError(request, 502, "upstream_redirect_rejected", "后端重定向已拒绝");
  }
  if (!response.ok) {
    const fallbackId = requestId(request);
    const upstream = await readUpstreamError(response, fallbackId);
    if (
      response.status === 401
      || upstream.code === "unauthorized"
      || upstream.code === "network_id_mismatch"
      || upstream.code === "network_id_required"
    ) {
      return apiError(request, 502, "upstream_auth_failed", "后端身份或凭据验证失败", upstream.requestId);
    }
    const safeStatus = [
      400, 403, 404, 409, 411, 413, 415, 422, 429,
      500, 502, 503, 504,
    ].includes(response.status) ? response.status : 502;
    return apiError(request, safeStatus, upstream.code, upstream.message, upstream.requestId, upstream.details);
  }
  const unscoped = unscopedAnswer(request, response, networkId);
  if (unscoped) return unscoped;
  return new Response(response.body, {
    status: response.status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": response.headers.get("Content-Type")!,
      "X-Request-ID": response.headers.get("X-Request-ID") ?? requestId(request),
      "X-ZT-Network-ID": networkId,
    },
  });
}

/**
 * What became of a request to purge the Network's Notification channels (Registry delete or
 * claim): `purged` (with how many), `not_needed` (the backend has no `notifications`
 * capability, so it holds no channels), or `failed` (unreachable, refused, timed out or
 * answered unexpectedly: channels may remain and keep alerting).
 */
export type NotificationPurge =
  | { status: "purged"; channels: number }
  | { status: "not_needed" }
  | { status: "failed" };

/**
 * Why the channels go, recorded by the backend on each `channel.deleted`: the Registry
 * deleted the Network, or the Network was claimed and starts from a clean slate.
 */
export type NotificationPurgeReason = "network_removed" | "network_claimed";

/** Upper bound for the whole purge attempt, so an unreachable backend cannot stall a delete or claim. */
export const NOTIFICATION_PURGE_TIMEOUT_MS = 5_000;

/** The answer when a route needs a capability the Network's backend does not declare. */
const MISSING_CAPABILITY: Partial<Record<Capability, string>> = {
  networkConfig: "后端未提供网络配置功能",
  notifications: "后端未提供通知功能",
  peers: "后端未提供连接信息功能",
};

/**
 * One Network's backend, for the length of one BFF request. Its upstream config and what it
 * reports in `GET /v1/network` are each loaded at most once, on first use; a config that
 * cannot be loaded is the answer to every use (a 503 Response, or a failed purge).
 */
export interface NetworkBackend {
  readonly networkId: string;
  /** The upstream config: origin and bearer. */
  config(): Promise<NetworkConfig | Response>;
  /** What the backend reports for the Network: identity, address range, capabilities. */
  policy(): Promise<NetworkPolicy | Response>;
  /**
   * One Network-scoped call, its answer checked and passed on. When the backend was opened
   * with `requires`, a backend that does not declare it is answered 404
   * capability_unavailable without the call being made.
   */
  send(options: ScopedProxyOptions): Promise<Response>;
  /**
   * Best effort, never throws, bounded by NOTIFICATION_PURGE_TIMEOUT_MS: remove all of the
   * Network's Notification channels (`DELETE /v1/notifications/channels`) when the backend
   * declares `notifications`. `actor` is recorded on each channel's `channel.deleted` event.
   */
  purgeChannels(reason: NotificationPurgeReason, actor: AuditActor): Promise<NotificationPurge>;
}

export interface NetworkBackendOptions {
  /** The capability every `send` needs. */
  requires?: Capability;
}

function openBackend(
  request: Request,
  networkId: string,
  loadConfig: () => Promise<NetworkConfig | Response>,
  options: NetworkBackendOptions,
): NetworkBackend {
  let config: Promise<NetworkConfig | Response> | undefined;
  let policy: Promise<NetworkPolicy | Response> | undefined;
  const configOnce = () => (config ??= loadConfig());
  const policyOnce = (signal?: AbortSignal) => (policy ??= configOnce().then((loaded) => (
    loaded instanceof Response ? loaded : discoverNetwork(request, networkId, loaded, signal)
  )));

  return {
    networkId,
    config: configOnce,
    policy: () => policyOnce(),

    async send(proxy) {
      if (options.requires) {
        const found = await policyOnce();
        if (found instanceof Response) return found;
        if (!declares(found, options.requires)) {
          return apiError(request, 404, "capability_unavailable", MISSING_CAPABILITY[options.requires] ?? "后端未提供该功能");
        }
      }
      const loaded = await configOnce();
      if (loaded instanceof Response) return loaded;
      return proxyNetworkUpstream(request, networkId, loaded, proxy);
    },

    async purgeChannels(reason, actor) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), NOTIFICATION_PURGE_TIMEOUT_MS);
      try {
        const loaded = await configOnce();
        if (loaded instanceof Response) return { status: "failed" };
        const found = await policyOnce(controller.signal);
        if (found instanceof Response) return { status: "failed" };
        if (!declares(found, "notifications")) return { status: "not_needed" };
        const response = await upstreamFetch(request, networkId, loaded, {
          method: "DELETE",
          path: "/v1/notifications/channels",
          body: { reason },
          signal: controller.signal,
          actor,
        });
        if (response.status !== 200 || unscopedAnswer(request, response, networkId)) return { status: "failed" };
        const body = await response.json() as { purged?: unknown };
        return Number.isInteger(body.purged) && Number(body.purged) >= 0
          ? { status: "purged", channels: Number(body.purged) }
          : { status: "failed" };
      } catch {
        return { status: "failed" };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** A backend reached with a config in hand: one being claimed or rebound, or a new bearer. */
export function networkBackend(
  request: Request,
  networkId: string,
  config: NetworkConfig,
  options: NetworkBackendOptions = {},
): NetworkBackend {
  return openBackend(request, networkId, async () => config, options);
}

/**
 * A Network's own backend: Docker's local backend, else the config saved in its Registry
 * row, decrypted and checked against the allowed backend hosts.
 */
export function savedNetworkBackend(
  request: Request,
  env: PagesEnv,
  record: NetworkRecord,
  options: NetworkBackendOptions = {},
): NetworkBackend {
  return openBackend(request, record.networkId, () => savedConfig(request, env, record), options);
}

async function savedConfig(request: Request, env: PagesEnv, record: NetworkRecord): Promise<NetworkConfig | Response> {
  if (env.LOCAL_BACKEND) return env.LOCAL_BACKEND;
  if (record.configKeyVersion === null || !record.configNonce || !record.configCiphertext) {
    return apiError(request, 503, "network_not_configured", "网络后端尚未配置");
  }
  try {
    const config = await decryptNetworkConfig(
      env,
      record.networkId,
      record.configKeyVersion,
      record.configNonce,
      record.configCiphertext,
    );
    const upstreamOrigin = validateUpstreamOrigin(config.upstreamOrigin, env.UPSTREAM_HOST_SUFFIXES);
    return upstreamOrigin
      ? { ...config, upstreamOrigin }
      : apiError(request, 503, "network_config_unavailable", "网络配置不在允许的后端域名范围内");
  } catch {
    return apiError(request, 503, "network_config_unavailable", "网络配置无法解密");
  }
}

