import { adminPasswordVerifier, consumeAdminSetupLink } from "./admin-setup";
import { insecureHttpEnabled, isDockerDeployment, publicDirectoryEnabled } from "./deployment";
import {
  adminAuditPage,
  backendAuditPath,
  CHANNEL_AUDIT_TYPES,
  mergeOwnerTimeline,
  parseAdminAuditQuery,
  parseMemberAuditPage,
  parseOwnerAuditQuery,
  wantsMemberEvents,
  wantsRegistryEvents,
  type MemberAuditPage,
  type OwnerAuditQuery,
} from "./audit-timeline";
import { createPasswordVerifier, isValidPassword, verifyOwnerPassword, verifyPassword } from "./password";
import { openRegistry } from "./network-registry";
import {
  createOpaqueToken,
  decryptNetworkConfig,
  encryptNetworkConfig,
  maskNetworkId,
  normalizeNetworkId,
  normalizePublicRef,
  sha256Base64Url,
  validateUpstreamOrigin,
} from "./network-security";
import {
  declares,
  listBackendNetworks,
  networkBackend,
  savedNetworkBackend,
  type NetworkBackend,
  type NotificationPurge,
} from "./network-upstream";
import { ownerGate, requireNetwork } from "./owner-gate";
import { parseJsonObject, parseMemberMutationBody } from "./request-body";
import { apiError, json } from "./responses";
import {
  clearAdminSessionCookie,
  clearNetworkSessionCookie,
  createAdminSessionCookie,
  createNetworkSessionCookie,
  verifyAdminSession,
} from "./session";
import { CHANNEL_ID, normalizeNodeId } from "./security";
import type { GrantPurpose, NetworkConfig, NetworkRecord, PagesEnv } from "./types";

const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

function hasOnlyKeys(body: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(body).every((key) => allowed.includes(key));
}

function boundedString(value: unknown, maxCodePoints: number, minCodePoints = 1): value is string {
  if (typeof value !== "string") return false;
  const length = Array.from(value).length;
  return length >= minCodePoints && length <= maxCodePoints;
}

function validPrivateLabel(value: unknown): value is string | null {
  return value === null
    || typeof value === "string"
      && value.length > 0
      && new TextEncoder().encode(value).byteLength <= 64
      && !/[\u0000-\u001f\u007f]/u.test(value);
}

function validRevision(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) > 0;
}

function validBearer(value: unknown): value is string {
  return boundedString(value, 4_096) && !/[\r\n]/u.test(value);
}

function isUniqueConstraint(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /(?:UNIQUE constraint failed|SQLITE_CONSTRAINT_(?:UNIQUE|PRIMARYKEY))/iu.test(message);
}

function context(record: NetworkRecord) {
  if (!record.controllerNodeId || !record.managedSubnet || !record.usableIpFirst || !record.usableIpLast) return null;
  return {
    networkId: record.networkId,
    controllerNodeId: record.controllerNodeId,
    managedSubnet: record.managedSubnet,
    usableIpRange: { first: record.usableIpFirst, last: record.usableIpLast },
  };
}

function authenticated(record: NetworkRecord) {
  return {
    authenticated: true,
    expiresAtMs: Date.now() + SESSION_TTL_MS,
    context: context(record),
  };
}

async function verifyAdmin(env: PagesEnv, password: string): Promise<boolean> {
  const verifier = await adminPasswordVerifier(env);
  return Boolean(verifier) && await verifyPassword(password, verifier!);
}

async function requireAdmin(request: Request, env: PagesEnv): Promise<Response | null> {
  return await verifyAdminSession(request, env)
    ? null
    : apiError(request, 401, "admin_session_expired", "管理员会话无效或已过期");
}

/**
 * Docker deployment (ADR-0003): a claimed Network stores this marker instead of an
 * encrypted per-Network upstream. Key version 0 never decrypts, so a Registry row carried
 * into a Cloudflare deployment fails closed.
 */
const LOCAL_BACKEND_MARKER = { keyVersion: 0, nonce: "local-backend", ciphertext: "local-backend" } as const;

function notSupportedInDocker(request: Request): Response {
  return apiError(request, 409, "not_supported_in_docker", "Docker 部署使用本机后端，无需此操作");
}

/** What the UI needs before any sign-in: which deployment, whether the directory is public, plain HTTP. */
export async function handleDeploymentInfo(request: Request, env: PagesEnv): Promise<Response> {
  if (request.method !== "GET") return apiError(request, 405, "method_not_allowed", "不支持的请求方法");
  return json({
    deployment: isDockerDeployment(env) ? "docker" : "cloudflare",
    publicDirectory: publicDirectoryEnabled(env),
    insecureHttp: insecureHttpEnabled(env),
  });
}

export async function handlePublicNetworks(request: Request, env: PagesEnv): Promise<Response> {
  if (request.method !== "GET") return apiError(request, 405, "method_not_allowed", "不支持的请求方法");
  if (!publicDirectoryEnabled(env)) {
    return apiError(request, 404, "public_directory_disabled", "网络目录未公开");
  }
  try {
    const networks = await openRegistry(env).publicNetworks();
    return json({ networks: networks.map((item) => ({
      publicRef: item.publicRef,
      maskedNetworkId: maskNetworkId(item.networkId),
    })) });
  } catch {
    return apiError(request, 503, "network_registry_unavailable", "网络目录暂不可用");
  }
}

export async function handleAdminSession(request: Request, env: PagesEnv): Promise<Response> {
  if (request.method === "GET") return json({ authenticated: await verifyAdminSession(request, env) });
  if (request.method === "DELETE") {
    return json({ authenticated: false }, 200, { "Set-Cookie": clearAdminSessionCookie(env) });
  }
  if (request.method !== "POST") return apiError(request, 405, "method_not_allowed", "不支持的请求方法");
  const body = await parseJsonObject(request);
  if (body instanceof Response) return body;
  if (!hasOnlyKeys(body, ["password"]) || !boundedString(body.password, 256)) {
    return apiError(request, 400, "invalid_credentials", "请输入管理员密码");
  }
  const verifier = await adminPasswordVerifier(env);
  if (!verifier && isDockerDeployment(env)) {
    return apiError(request, 409, "admin_setup_required", "管理员尚未初始化，请使用容器日志中的管理员设置链接");
  }
  if (!verifier || !await verifyPassword(body.password, verifier)) {
    return apiError(request, 401, "invalid_credentials", "密码错误");
  }
  return json({ authenticated: true, expiresAtMs: Date.now() + SESSION_TTL_MS }, 200, {
    "Set-Cookie": await createAdminSessionCookie(env),
  });
}

/** Docker deployment first run: the one-time Admin Setup link chooses the Admin password. */
export async function handleAdminSetup(request: Request, env: PagesEnv): Promise<Response> {
  if (request.method !== "POST") return apiError(request, 405, "method_not_allowed", "不支持的请求方法");
  const body = await parseJsonObject(request);
  if (body instanceof Response) return body;
  if (!hasOnlyKeys(body, ["token", "password"])) return apiError(request, 400, "invalid_field", "请求包含不支持的字段");
  if (typeof body.token !== "string" || body.token.length < 32 || body.token.length > 128) {
    return apiError(request, 410, "grant_unavailable", "设置链接无效或已过期");
  }
  if (typeof body.password !== "string" || !isValidPassword(body.password)) {
    return apiError(request, 400, "invalid_password", "管理员密码长度必须为 12–128 个字符");
  }
  const verifier = await createPasswordVerifier(body.password);
  if (!await consumeAdminSetupLink(env, body.token, verifier)) {
    return apiError(request, 410, "grant_unavailable", "设置链接无效或已过期");
  }
  return json({ authenticated: true, expiresAtMs: Date.now() + SESSION_TTL_MS }, 200, {
    "Set-Cookie": await createAdminSessionCookie(env),
  });
}

export async function handleAdminNetworks(request: Request, env: PagesEnv): Promise<Response> {
  const denied = await requireAdmin(request, env);
  if (denied) return denied;
  if (request.method === "GET") {
    const records = await openRegistry(env).adminNetworks();
    const discovery = env.LOCAL_BACKEND ? await listBackendNetworks(request, env.LOCAL_BACKEND) : undefined;
    const registered = new Set(records.map((record) => record.networkId));
    return json({
      ...(discovery === undefined ? {} : {
        discovered: (discovery ?? [])
          .filter((networkId) => !registered.has(networkId))
          .map((networkId) => ({ networkId, maskedNetworkId: maskNetworkId(networkId) })),
        ...(discovery === null ? { discoveryUnavailable: true } : {}),
      }),
      networks: records.map((record) => ({
        networkId: record.networkId,
        publicRef: record.publicRef,
        maskedNetworkId: maskNetworkId(record.networkId),
        status: record.status,
        privateLabel: record.privateLabel || null,
        configured: Boolean(record.configCiphertext),
        verified: Boolean(record.controllerNodeId),
        revision: record.revision,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        activeGrant: record.grantId && record.grantPurpose && record.grantExpiresAt
          ? { id: record.grantId, purpose: record.grantPurpose, expiresAt: record.grantExpiresAt }
          : null,
      })),
    });
  }
  if (request.method !== "POST") return apiError(request, 405, "method_not_allowed", "不支持的请求方法");
  const body = await parseJsonObject(request);
  if (body instanceof Response) return body;
  const networkId = typeof body.networkId === "string" ? normalizeNetworkId(body.networkId) : null;
  const privateLabel = body.privateLabel ?? null;
  if (
    !hasOnlyKeys(body, ["networkId", "privateLabel"])
    || !networkId
    || !validPrivateLabel(privateLabel)
  ) {
    return apiError(request, 400, "invalid_network", "Network ID 或私有标签无效");
  }
  if (env.LOCAL_BACKEND) {
    const served = await listBackendNetworks(request, env.LOCAL_BACKEND);
    if (!served) return apiError(request, 502, "upstream_unavailable", "无法连接后端服务");
    if (!served.includes(networkId)) {
      return apiError(request, 409, "network_not_on_controller", "本机 Controller 上没有该网络");
    }
  }
  const publicRef = createOpaqueToken(16);
  try {
    await openRegistry(env).create({ networkId, publicRef, privateLabel: privateLabel ?? "" });
  } catch (error) {
    return isUniqueConstraint(error)
      ? apiError(request, 409, "network_exists", "该 Network ID 已存在")
      : apiError(request, 503, "network_registry_unavailable", "网络目录暂不可用");
  }
  return json({ networkId, publicRef, maskedNetworkId: maskNetworkId(networkId), status: "pending_claim" }, 201);
}

export async function handleAdminNetwork(
  request: Request,
  env: PagesEnv,
  rawNetworkId: string,
  action?: "disable" | "enable",
): Promise<Response> {
  const denied = await requireAdmin(request, env);
  if (denied) return denied;
  if (!action && request.method !== "PATCH" && request.method !== "DELETE") {
    return apiError(request, 405, "method_not_allowed", "不支持的请求方法");
  }
  if (action && request.method !== "POST") {
    return apiError(request, 405, "method_not_allowed", "不支持的请求方法");
  }
  const networkId = normalizeNetworkId(rawNetworkId);
  if (!networkId) return apiError(request, 400, "invalid_network_id", "Network ID 格式无效");
  const registry = openRegistry(env);
  const record = await registry.byId(networkId);
  if (!record) return apiError(request, 404, "network_not_found", "网络不存在");
  const body = await parseJsonObject(request);
  if (body instanceof Response) return body;
  if (action) {
    if (!hasOnlyKeys(body, ["revision"]) || !validRevision(body.revision)) {
      return apiError(request, 400, "invalid_revision", "缺少有效 revision");
    }
    if (action === "enable" && (!record.passwordVerifier || !record.configCiphertext || !record.controllerNodeId)) {
      return apiError(request, 409, "network_not_ready", "网络尚未完成配置");
    }
    const ok = await registry.setStatus(networkId, Number(body.revision), action === "disable" ? "disabled" : "active");
    return ok ? json({ updated: true }) : apiError(request, 409, "revision_conflict", "网络已被其他操作修改");
  }
  if (request.method === "PATCH") {
    const privateLabel = body.privateLabel ?? null;
    if (
      !hasOnlyKeys(body, ["privateLabel", "revision"])
      || !validPrivateLabel(privateLabel)
      || !validRevision(body.revision)
    ) {
      return apiError(request, 400, "invalid_field", "私有标签或 revision 无效");
    }
    const ok = await registry.relabel(networkId, Number(body.revision), privateLabel ?? "");
    return ok ? json({ updated: true }) : apiError(request, 409, "revision_conflict", "网络已被其他操作修改");
  }
  if (request.method === "DELETE") {
    if (
      !hasOnlyKeys(body, ["networkId", "confirmation", "revision", "adminPassword"])
      || body.networkId !== networkId || body.confirmation !== networkId
      || !boundedString(body.adminPassword, 256)
      || !await verifyAdmin(env, body.adminPassword)
    ) return apiError(request, 403, "reauthentication_failed", "删除确认或管理员密码无效");
    // Checked after the password, as for issuing a link, so a lost race reads as a conflict.
    if (body.revision !== record.revision) {
      return apiError(request, 409, "revision_conflict", "网络已被其他操作修改");
    }
    // Purge only after the Registry delete succeeds (from the row read before it), so a
    // lost revision race leaves the Network's channels intact.
    const backend = savedNetworkBackend(request, env, record);
    const ok = await registry.remove(record);
    if (!ok) return apiError(request, 409, "revision_conflict", "网络已被其他操作修改");
    const purge = await purgeAfterDelete(env, record, backend);
    return json({
      deleted: true,
      notificationPurge: purge.status,
      ...(purge.status === "purged" ? { purgedChannels: purge.channels } : {}),
      ...(purge.status === "failed" ? { warning: "notification_channels_may_remain" } : {}),
    });
  }
  return apiError(request, 405, "method_not_allowed", "不支持的请求方法");
}

/**
 * Registry delete, once the row is gone: best effort purge of the Network's Notification
 * channels on its backend (Docker: the local backend). A Network that was never claimed has
 * no saved config, so no owner could have added channels through it: "not_needed". A config
 * that cannot be loaded is a failed purge.
 */
async function purgeAfterDelete(env: PagesEnv, record: NetworkRecord, backend: NetworkBackend): Promise<NotificationPurge> {
  if (!isDockerDeployment(env) && record.configKeyVersion === null) return { status: "not_needed" };
  return backend.purgeChannels("network_removed", "admin");
}

export async function handleAdminGrant(
  request: Request,
  env: PagesEnv,
  rawNetworkId: string,
  rawGrantId?: string,
): Promise<Response> {
  const denied = await requireAdmin(request, env);
  if (denied) return denied;
  const networkId = normalizeNetworkId(rawNetworkId);
  if (!networkId) return apiError(request, 400, "invalid_network_id", "Network ID 格式无效");
  const registry = openRegistry(env);
  const record = await registry.byId(networkId);
  if (!record) return apiError(request, 404, "network_not_found", "网络不存在");
  if (request.method === "DELETE" && rawGrantId) {
    const body = await parseJsonObject(request);
    if (body instanceof Response) return body;
    if (!hasOnlyKeys(body, ["revision"]) || body.revision !== record.revision) {
      return apiError(request, 409, "revision_conflict", "网络已被其他操作修改");
    }
    const ok = await registry.revokeLink(record, rawGrantId);
    return ok ? new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } })
      : apiError(request, 409, "grant_conflict", "授权链接已变化或不存在");
  }
  if (request.method !== "POST") return apiError(request, 405, "method_not_allowed", "不支持的请求方法");
  const body = await parseJsonObject(request);
  if (body instanceof Response) return body;
  const purpose = body.purpose as GrantPurpose;
  if (
    !hasOnlyKeys(body, ["purpose", "adminPassword", "revision"])
    || !["claim", "reset", "rebind"].includes(purpose)
    || !boundedString(body.adminPassword, 256)
    || !await verifyAdmin(env, body.adminPassword)
  ) return apiError(request, 403, "reauthentication_failed", "授权类型或管理员密码无效");
  if (isDockerDeployment(env) && purpose === "rebind") return notSupportedInDocker(request);
  if (body.revision !== record.revision) {
    return apiError(request, 409, "revision_conflict", "网络已被其他操作修改");
  }
  if (purpose === "claim" && record.status !== "pending_claim") {
    return apiError(request, 409, "invalid_network_state", "只有待认领网络可以签发认领链接");
  }
  if (purpose !== "claim" && record.status !== "active") {
    return apiError(request, 409, "invalid_network_state", "只有已启用网络可以签发该链接");
  }
  const token = createOpaqueToken();
  const id = crypto.randomUUID();
  const expiresAt = Date.now() + (purpose === "claim" ? 24 * 60 * 60 * 1000 : 30 * 60 * 1000);
  const ok = await registry.issueLink(record, { id, hash: await sha256Base64Url(token), purpose, expiresAt });
  if (!ok) return apiError(request, 409, "revision_conflict", "网络已被其他操作修改");
  const setupUrl = new URL("/setup/", request.url);
  setupUrl.hash = `token=${token}`;
  return json({ grant: { id, purpose, setupUrl: setupUrl.toString(), expiresAt } }, 201);
}

async function lookupGrant(request: Request, env: PagesEnv, token: unknown): Promise<NetworkRecord | Response> {
  if (typeof token !== "string" || token.length < 32 || token.length > 128) {
    return apiError(request, 410, "grant_unavailable", "授权链接无效或已过期");
  }
  const record = await openRegistry(env).bySetupLink(await sha256Base64Url(token));
  if (!record || !record.grantPurpose || !record.grantExpiresAt || record.grantExpiresAt < Date.now()) {
    // The same work as a password check, so a dead link answers no faster than a live one.
    await verifyOwnerPassword(null, null);
    return apiError(request, 410, "grant_unavailable", "授权链接无效或已过期");
  }
  return record;
}

export async function handleSetup(request: Request, env: PagesEnv, action: "inspect" | "claim" | "reset" | "rebind"): Promise<Response> {
  if (request.method !== "POST") return apiError(request, 405, "method_not_allowed", "不支持的请求方法");
  const body = await parseJsonObject(request);
  if (body instanceof Response) return body;
  const localBackend = env.LOCAL_BACKEND;
  if (localBackend && action === "rebind") return notSupportedInDocker(request);
  const allowed = action === "inspect"
    ? ["token"]
    : action === "claim"
      ? localBackend ? ["token", "password"] : ["token", "password", "upstreamOrigin", "bffBearer"]
      : action === "reset"
        ? ["token", "password"]
        : ["token", "currentPassword", "upstreamOrigin", "bffBearer"];
  if (!hasOnlyKeys(body, allowed)) return apiError(request, 400, "invalid_field", "请求包含不支持的字段");
  const record = await lookupGrant(request, env, body.token);
  if (record instanceof Response) return record;
  if (action === "inspect") {
    return json({
      purpose: record.grantPurpose,
      maskedNetworkId: maskNetworkId(record.networkId),
      expiresAt: record.grantExpiresAt,
      preloaded: Boolean(localBackend) || Boolean(record.configCiphertext),
    });
  }
  if (record.grantPurpose !== action) return apiError(request, 410, "grant_unavailable", "授权链接无效或已过期");
  const registry = openRegistry(env);
  if (action === "reset") {
    if (typeof body.password !== "string" || !isValidPassword(body.password)) {
      return apiError(request, 400, "invalid_password", "网络密码长度必须为 12–128 个字符");
    }
    const verifier = await createPasswordVerifier(body.password);
    const ok = await registry.resetPassword(record, verifier);
    if (!ok) return apiError(request, 410, "grant_unavailable", "授权链接无效或已被使用");
    const updated = await registry.byId(record.networkId);
    if (!updated) return apiError(request, 503, "network_registry_unavailable", "网络目录暂不可用");
    return json(authenticated(updated), 200, { "Set-Cookie": await createNetworkSessionCookie(env, updated.networkId, updated.passwordVersion) });
  }
  const password = action === "claim" ? body.password : body.currentPassword;
  if (
    typeof password !== "string"
    || action === "claim" && !isValidPassword(password)
    || action === "rebind" && !boundedString(password, 128)
  ) {
    return apiError(request, 400, "invalid_password", "网络密码无效");
  }
  if (action === "rebind" && !await verifyOwnerPassword(record, password)) {
    return apiError(request, 401, "invalid_credentials", "网络密码错误");
  }
  const originInput = boundedString(body.upstreamOrigin, 2_048) ? body.upstreamOrigin : null;
  const upstreamOrigin = originInput ? validateUpstreamOrigin(originInput, env.UPSTREAM_HOST_SUFFIXES) : null;
  let config: NetworkConfig;
  if (localBackend) {
    config = localBackend;
  } else if (action === "claim" && record.configCiphertext && record.configKeyVersion && record.configNonce && body.bffBearer === undefined) {
    try {
      config = await decryptNetworkConfig(env, record.networkId, record.configKeyVersion, record.configNonce, record.configCiphertext);
    } catch {
      return apiError(request, 503, "network_config_unavailable", "预载网络配置无法解密");
    }
  } else {
    if (!upstreamOrigin || !validBearer(body.bffBearer)) {
      return apiError(request, 400, "invalid_upstream_config", "后端地址或 bearer 无效");
    }
    config = { upstreamOrigin, bffBearer: body.bffBearer };
  }
  const backend = networkBackend(request, record.networkId, config);
  const policy = await backend.policy();
  if (policy instanceof Response) return policy;
  const sealed = localBackend ? LOCAL_BACKEND_MARKER : await encryptNetworkConfig(env, record.networkId, config);
  const passwordVerifier = action === "claim"
    ? await createPasswordVerifier(password)
    : record.passwordVerifier!;
  const ok = await registry.activate(record, { binding: { sealed, policy }, passwordVerifier });
  if (!ok) return apiError(request, 410, "grant_unavailable", "授权链接无效或已被使用");
  // A claim starts the Network from a clean slate on its backend: once the claim is saved,
  // purge channels an earlier claim left behind (a Registry delete whose purge failed).
  // Best effort; a failed purge never fails the claim. Rebind keeps the owner's channels.
  const purge = action === "claim"
    ? await backend.purgeChannels("network_claimed", "owner")
    : null;
  const updated = await registry.byId(record.networkId);
  if (!updated) return apiError(request, 503, "network_registry_unavailable", "网络目录暂不可用");
  return json({
    ...authenticated(updated),
    ...(purge?.status === "failed" ? { warning: "notification_channels_may_remain" } : {}),
  }, 200, {
    "Set-Cookie": await createNetworkSessionCookie(env, updated.networkId, updated.passwordVersion),
  });
}

export async function handleAliasSession(
  request: Request,
  env: PagesEnv,
  rawPublicRef: string,
): Promise<Response> {
  if (request.method !== "POST") return apiError(request, 405, "method_not_allowed", "不支持的请求方法");
  const publicRef = normalizePublicRef(rawPublicRef);
  const body = await parseJsonObject(request);
  if (body instanceof Response) return body;
  if (!hasOnlyKeys(body, ["password"])) {
    return apiError(request, 400, "invalid_credentials", "网络密码错误");
  }
  const record = publicRef ? await openRegistry(env).byPublicRef(publicRef) : null;
  return ownerSignIn(request, env, await verifyOwnerPassword(record, body.password));
}

export async function handleNetworkSession(
  request: Request,
  env: PagesEnv,
  rawNetworkId: string,
): Promise<Response> {
  const networkId = normalizeNetworkId(rawNetworkId);
  if (!networkId) return apiError(request, 404, "network_not_found", "网络不存在");
  if (request.method === "DELETE") {
    return json({ authenticated: false, expiresAtMs: null, context: null }, 200, {
      "Set-Cookie": clearNetworkSessionCookie(env),
    });
  }
  if (request.method === "GET") {
    const record = await requireNetwork(request, env, networkId);
    return record instanceof Response
      ? json({ authenticated: false, expiresAtMs: null, context: null }, 200, { "Set-Cookie": clearNetworkSessionCookie(env) })
      : json(authenticated(record));
  }
  if (request.method !== "POST") return apiError(request, 405, "method_not_allowed", "不支持的请求方法");
  const body = await parseJsonObject(request);
  if (body instanceof Response) return body;
  if (!hasOnlyKeys(body, ["password"])) {
    return apiError(request, 400, "invalid_credentials", "网络密码错误");
  }
  return ownerSignIn(request, env, await verifyOwnerPassword(await openRegistry(env).byId(networkId), body.password));
}

/** The answer to an owner sign-in: a session for the verified Network, or 401. */
async function ownerSignIn(request: Request, env: PagesEnv, owner: NetworkRecord | null): Promise<Response> {
  if (!owner) return apiError(request, 401, "invalid_credentials", "网络密码错误");
  return json(authenticated(owner), 200, {
    "Set-Cookie": await createNetworkSessionCookie(env, owner.networkId, owner.passwordVersion),
  });
}

export async function handleNetworkMembers(
  request: Request,
  env: PagesEnv,
  rawNetworkId: string,
  rawNodeId?: string,
  action?: "approve" | "reject" | "deauthorize",
): Promise<Response> {
  const owner = await ownerGate(request, env, rawNetworkId, { connect: true });
  if (owner instanceof Response) return owner;
  let path = "/v1/members";
  let body: Record<string, unknown> | undefined;
  if (rawNodeId) {
    const nodeId = normalizeNodeId(rawNodeId);
    if (!nodeId) return apiError(request, 400, "invalid_node_id", "Node ID 格式无效");
    path += `/${nodeId}`;
    if (action) path += `/${action}`;
  }
  if (request.method !== "GET" && request.method !== "DELETE") {
    const parsedBody = await parseMemberMutationBody(request);
    if (parsedBody instanceof Response) return parsedBody;
    body = parsedBody;
  }
  if (action && action !== "approve" && body && Object.keys(body).length > 0) {
    return apiError(request, 400, "invalid_field", "此操作不接受成员字段");
  }
  const allowed = !rawNodeId && request.method === "GET"
    || Boolean(rawNodeId) && !action && ["PATCH", "DELETE"].includes(request.method)
    || Boolean(action) && request.method === "POST";
  if (!allowed) return apiError(request, 405, "method_not_allowed", "不支持的请求方法");
  return owner.backend.send({
    method: request.method as "GET" | "POST" | "PATCH" | "DELETE",
    path,
    body,
    actor: "owner",
  });
}

/** Owner-only: the optional features this Network's backend declares in GET /v1/network. */
export async function handleNetworkCapabilities(
  request: Request,
  env: PagesEnv,
  rawNetworkId: string,
): Promise<Response> {
  const owner = await ownerGate(request, env, rawNetworkId, { methods: ["GET"], connect: true });
  if (owner instanceof Response) return owner;
  const policy = await owner.backend.policy();
  if (policy instanceof Response) return policy;
  return json({ capabilities: policy.capabilities });
}

type MemberAuditState = "available" | "unavailable" | "unsupported";

/** One backend page of member Audit events, or why it cannot be had. Never throws. */
async function readMemberAudit(
  backend: NetworkBackend,
  query: OwnerAuditQuery,
): Promise<MemberAuditPage | Exclude<MemberAuditState, "available">> {
  const policy = await backend.policy();
  if (policy instanceof Response) return "unavailable";
  if (!declares(policy, "audit")) return "unsupported";
  let backendQuery = query;
  if (query.memberTypes !== null && !declares(policy, "notifications")) {
    // A backend without `notifications` has no channel events and would reject their types.
    const memberTypes = query.memberTypes.filter((type) => !(CHANNEL_AUDIT_TYPES as readonly string[]).includes(type));
    if (memberTypes.length === 0) return { events: [], nextCursor: null };
    backendQuery = { ...query, memberTypes };
  }
  const response = await backend.send({ method: "GET", path: backendAuditPath(backendQuery) });
  if (!response.ok) return "unavailable";
  try {
    return parseMemberAuditPage(await response.json()) ?? "unavailable";
  } catch {
    return "unavailable";
  }
}

/**
 * Owner-only: one timeline of the backend's member Audit events and this Network's owner
 * Registry events (password changes, Setup link use), merged newest first. When the backend
 * is unreachable or does not declare `audit`, the Registry events are still returned and
 * `memberAudit` says why member events are missing.
 */
export async function handleNetworkAudit(
  request: Request,
  env: PagesEnv,
  rawNetworkId: string,
): Promise<Response> {
  const owner = await ownerGate(request, env, rawNetworkId);
  if (owner instanceof Response) return owner;
  const { record } = owner;
  if (request.method !== "GET") return apiError(request, 405, "method_not_allowed", "不支持的请求方法");
  const query = parseOwnerAuditQuery(request);
  if (!query) return apiError(request, 400, "invalid_query", "审计查询参数无效");
  let memberAudit: MemberAuditState = "available";
  let memberPage: MemberAuditPage | null = null;
  if (wantsMemberEvents(query)) {
    const result = await readMemberAudit(owner.backend, query);
    if (typeof result === "string") memberAudit = result;
    else memberPage = result;
  }
  const registry = wantsRegistryEvents(query)
    ? await openRegistry(env).audit({
      publicRef: record.publicRef,
      actions: query.registryTypes,
      since: query.since,
      until: query.until,
      before: query.registry.state === "after"
        ? { createdAt: query.registry.createdAt, id: query.registry.id }
        : undefined,
      limit: query.limit + 1,
    })
    : null;
  return json({ ...mergeOwnerTimeline(query, memberPage, registry), memberAudit });
}

/** Admin-only: Registry Audit events across every Network. Never calls a backend. */
export async function handleAdminAudit(request: Request, env: PagesEnv): Promise<Response> {
  const denied = await requireAdmin(request, env);
  if (denied) return denied;
  if (request.method !== "GET") return apiError(request, 405, "method_not_allowed", "不支持的请求方法");
  const query = parseAdminAuditQuery(request);
  if (!query) return apiError(request, 400, "invalid_query", "审计查询参数无效");
  const rows = await openRegistry(env).audit({
    actions: query.types,
    since: query.since,
    until: query.until,
    before: query.before,
    limit: query.limit + 1,
  });
  return json(adminAuditPage(query, rows));
}

/**
 * Keys the BFF forwards on a Network config edit. Key whitelisting only: the backend is
 * authoritative for which fields are editable or read-only and for every value rule.
 */
const EDITABLE_CONFIG_FIELDS = [
  "name",
  "mtu",
  "multicastLimit",
  "enableBroadcast",
  "v4AssignMode",
  "v6AssignMode",
  "routes",
  "ipAssignmentPools",
  "dns",
];

/**
 * A Network config edit rebuilt from whitelisted keys, so other fields (read-only or
 * unknown) never reach the backend. The backend validates the revision and every value.
 */
async function configEdit(request: Request): Promise<Record<string, unknown> | Response> {
  const body = await parseJsonObject(request);
  if (body instanceof Response) return body;
  const unknown = Object.keys(body).find((key) => key !== "expectedRevision" && !EDITABLE_CONFIG_FIELDS.includes(key));
  if (unknown) return apiError(request, 400, "invalid_field", "请求包含不支持的字段", undefined, { field: unknown });
  const edit: Record<string, unknown> = {};
  for (const field of ["expectedRevision", ...EDITABLE_CONFIG_FIELDS]) {
    if (Object.prototype.hasOwnProperty.call(body, field)) edit[field] = body[field];
  }
  return edit;
}

/**
 * Owner-only: read (GET) or edit (PATCH, same-origin) the Network config, proxied only
 * when the backend declares `networkConfig`.
 */
export async function handleNetworkConfig(
  request: Request,
  env: PagesEnv,
  rawNetworkId: string,
): Promise<Response> {
  const owner = await ownerGate(request, env, rawNetworkId, {
    methods: ["GET", "PATCH"],
    requires: "networkConfig",
    connect: true,
  });
  if (owner instanceof Response) return owner;
  if (new URL(request.url).search) return apiError(request, 400, "invalid_query", "不接受查询参数");
  const edit = request.method === "PATCH" ? await configEdit(request) : undefined;
  if (edit instanceof Response) return edit;
  return owner.backend.send(edit
    ? { method: "PATCH", path: "/v1/network/config", body: edit, actor: "owner" }
    : { method: "GET", path: "/v1/network/config" });
}

const CHANNEL_FIELDS = ["type", "name", "enabled", "locale", "webhook", "telegram"];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Structure-check a channel body: only documented keys (nested ones too) and bounded
 * strings reach the backend, which is authoritative for every value rule (type, enabled,
 * locale, URL targets, key length). Returns false for anything else.
 */
function validChannelBody(body: Record<string, unknown>, creating: boolean): boolean {
  const allowed = creating ? CHANNEL_FIELDS : CHANNEL_FIELDS.filter((field) => field !== "type");
  if (!hasOnlyKeys(body, allowed) || Object.keys(body).length === 0) return false;
  if ("type" in body && !boundedString(body.type, 32)) return false;
  if ("name" in body && !boundedString(body.name, 64)) return false;
  if ("locale" in body && !boundedString(body.locale, 8)) return false;
  if ("webhook" in body) {
    const webhook = body.webhook;
    if (!isObject(webhook) || !hasOnlyKeys(webhook, ["url", "hmacKey"])) return false;
    if ("url" in webhook && !boundedString(webhook.url, 2048)) return false;
    if ("hmacKey" in webhook && webhook.hmacKey !== null && !boundedString(webhook.hmacKey, 256)) return false;
  }
  if ("telegram" in body) {
    const telegram = body.telegram;
    if (!isObject(telegram) || !hasOnlyKeys(telegram, ["botToken", "chatId"])) return false;
    if ("botToken" in telegram && !boundedString(telegram.botToken, 128)) return false;
    if ("chatId" in telegram && !boundedString(telegram.chatId, 40)) return false;
  }
  return true;
}

/**
 * Owner-only: the Network's Notification channels, proxied only when the backend declares
 * `notifications`. Secrets go to the backend and never come back.
 */
export async function handleNetworkNotifications(
  request: Request,
  env: PagesEnv,
  rawNetworkId: string,
  rawChannelId?: string,
  action?: "test",
): Promise<Response> {
  const owner = await ownerGate(request, env, rawNetworkId, { requires: "notifications" });
  if (owner instanceof Response) return owner;
  if (new URL(request.url).search) return apiError(request, 400, "invalid_query", "不接受查询参数");
  let path = "/v1/notifications/channels";
  if (rawChannelId !== undefined) {
    if (!CHANNEL_ID.test(rawChannelId)) return apiError(request, 404, "channel_not_found", "通知渠道不存在");
    path += `/${rawChannelId}`;
    if (action) path += `/${action}`;
  }
  const method = request.method;
  const allowed = rawChannelId === undefined
    ? method === "GET" || method === "POST"
    : action ? method === "POST" : method === "PATCH" || method === "DELETE";
  if (!allowed) return apiError(request, 405, "method_not_allowed", "不支持的请求方法");
  let body: Record<string, unknown> | undefined;
  if (method === "POST" && !action || method === "PATCH") {
    const parsed = await parseJsonObject(request);
    if (parsed instanceof Response) return parsed;
    if (!validChannelBody(parsed, method === "POST")) {
      return apiError(request, 400, "invalid_field", "通知渠道字段无效");
    }
    body = parsed;
  } else if (request.body !== null) {
    return apiError(request, 400, "invalid_field", "此操作不接受请求正文");
  }
  return owner.backend.send({
    method: method as "GET" | "POST" | "PATCH" | "DELETE",
    path,
    body,
    actor: "owner",
  });
}

/** Owner-only: the Network's member Peers and the Controller's Roots, when the backend declares `peers`. */
export async function handleNetworkPeers(
  request: Request,
  env: PagesEnv,
  rawNetworkId: string,
): Promise<Response> {
  const owner = await ownerGate(request, env, rawNetworkId, { methods: ["GET"], requires: "peers", connect: true });
  if (owner instanceof Response) return owner;
  if (new URL(request.url).search) return apiError(request, 400, "invalid_query", "不接受查询参数");
  return owner.backend.send({ method: "GET", path: "/v1/peers" });
}

export async function handleNetworkSetting(
  request: Request,
  env: PagesEnv,
  rawNetworkId: string,
  setting: "password" | "bff-bearer",
): Promise<Response> {
  if (request.method !== "PUT") return apiError(request, 405, "method_not_allowed", "不支持的请求方法");
  const owner = await ownerGate(request, env, rawNetworkId);
  if (owner instanceof Response) return owner;
  const { record } = owner;
  const networkId = record.networkId;
  const body = await parseJsonObject(request);
  if (body instanceof Response) return body;
  if (!await verifyOwnerPassword(record, body.currentPassword)) {
    return apiError(request, 401, "invalid_credentials", "网络密码错误");
  }
  if (setting === "password") {
    if (!hasOnlyKeys(body, ["currentPassword", "newPassword"])) {
      return apiError(request, 400, "invalid_field", "请求包含不支持的字段");
    }
    if (typeof body.newPassword !== "string" || !isValidPassword(body.newPassword)) {
      return apiError(request, 400, "invalid_password", "网络密码长度必须为 12–128 个字符");
    }
    const registry = openRegistry(env);
    const ok = await registry.changePassword(record, await createPasswordVerifier(body.newPassword));
    if (!ok) return apiError(request, 409, "revision_conflict", "网络已被其他操作修改");
    const updated = await registry.byId(networkId);
    return json(authenticated(updated!), 200, {
      "Set-Cookie": await createNetworkSessionCookie(env, networkId, updated!.passwordVersion),
    });
  }
  if (isDockerDeployment(env)) return notSupportedInDocker(request);
  if (!hasOnlyKeys(body, ["currentPassword", "bffBearer"]) || !validBearer(body.bffBearer)) {
    return apiError(request, 400, "invalid_bearer", "bearer 无效");
  }
  const current = await owner.backend.config();
  if (current instanceof Response) return current;
  const nextConfig = { upstreamOrigin: current.upstreamOrigin, bffBearer: body.bffBearer };
  const policy = await networkBackend(request, networkId, nextConfig).policy();
  if (policy instanceof Response) return policy;
  const sealed = await encryptNetworkConfig(env, networkId, nextConfig);
  const ok = await openRegistry(env).rotateBearer(record, { sealed, policy });
  return ok ? json({ updated: true }) : apiError(request, 409, "revision_conflict", "网络已被其他操作修改");
}
