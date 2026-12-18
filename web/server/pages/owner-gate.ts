import { openRegistry } from "./network-registry";
import { normalizeNetworkId } from "./network-security";
import { savedNetworkBackend, type NetworkBackend } from "./network-upstream";
import { apiError } from "./responses";
import { validateOrigin } from "./security";
import { readNetworkSession } from "./session";
import type { Capability, NetworkRecord, PagesEnv } from "./types";

/**
 * The Network's Registry row when the request carries a live owner session for it: the
 * session names this Network, the Network is active, and the password has not changed
 * since the session began. Otherwise 401 network_session_expired.
 */
export async function requireNetwork(
  request: Request,
  env: PagesEnv,
  networkId: string,
): Promise<NetworkRecord | Response> {
  const session = await readNetworkSession(request, env);
  const record = await openRegistry(env).byId(networkId);
  if (
    !session || session.networkId !== networkId
    || !record || record.status !== "active"
    || session.passwordVersion !== record.passwordVersion
  ) {
    return apiError(request, 401, "network_session_expired", "网络会话无效或已过期");
  }
  return record;
}

export interface OwnerGateOptions {
  /** The methods the route answers; others get 405, and all but GET must be same-origin. */
  methods?: readonly string[];
  /** The capability every `backend.send` needs (404 capability_unavailable without it). */
  requires?: Capability;
  /** Load the backend config now, so a Network without a usable one is answered 503 here. */
  connect?: boolean;
}

export interface OwnerAccess {
  record: NetworkRecord;
  backend: NetworkBackend;
}

/**
 * Every owner-only route's preamble, in this order: a well-formed Network ID (else 404),
 * a live owner session for it (401), then, when asked, the allowed method (405), a
 * same-origin mutation, and a usable backend config (503).
 */
export async function ownerGate(
  request: Request,
  env: PagesEnv,
  rawNetworkId: string,
  options: OwnerGateOptions = {},
): Promise<OwnerAccess | Response> {
  const networkId = normalizeNetworkId(rawNetworkId);
  if (!networkId) return apiError(request, 404, "network_not_found", "网络不存在");
  const record = await requireNetwork(request, env, networkId);
  if (record instanceof Response) return record;
  if (options.methods) {
    if (!options.methods.includes(request.method)) {
      return apiError(request, 405, "method_not_allowed", "不支持的请求方法");
    }
    if (request.method !== "GET") {
      const originError = validateOrigin(request);
      if (originError) return originError;
    }
  }
  const backend = savedNetworkBackend(request, env, record, { requires: options.requires });
  if (options.connect) {
    const config = await backend.config();
    if (config instanceof Response) return config;
  }
  return { record, backend };
}
