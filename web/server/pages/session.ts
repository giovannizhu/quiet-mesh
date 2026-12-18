import { decodeBase64Url, encodeBase64Url, timingSafeEqual, utf8 } from "./crypto";
import { insecureHttpEnabled } from "./deployment";
import type { PagesEnv, RoleSessionPayload, SessionPayload } from "./types";

export const ADMIN_SESSION_COOKIE = "__Host-zt_admin";
export const NETWORK_SESSION_COOKIE = "__Host-zt_network";
/** INSECURE_HTTP (Docker deployment only): browsers refuse `__Host-` and `Secure` over plain HTTP. */
export const INSECURE_ADMIN_SESSION_COOKIE = "zt_admin";
export const INSECURE_NETWORK_SESSION_COOKIE = "zt_network";

function adminCookieName(env: PagesEnv): string {
  return insecureHttpEnabled(env) ? INSECURE_ADMIN_SESSION_COOKIE : ADMIN_SESSION_COOKIE;
}

function networkCookieName(env: PagesEnv): string {
  return insecureHttpEnabled(env) ? INSECURE_NETWORK_SESSION_COOKIE : NETWORK_SESSION_COOKIE;
}

function cookieAttributes(env: PagesEnv, maxAge: number): string {
  return `Path=/; Max-Age=${maxAge}; HttpOnly;${insecureHttpEnabled(env) ? "" : " Secure;"} SameSite=Strict`;
}
export const DEFAULT_SESSION_TTL_SECONDS = 8 * 60 * 60;

export function getCookie(request: Request, name: string): string | null {
  const cookie = request.headers.get("Cookie");
  if (!cookie) return null;
  for (const part of cookie.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return null;
}

function ttl(env: PagesEnv): number {
  const configured = Number(env.SESSION_TTL_SECONDS);
  return Number.isInteger(configured) && configured > 0 && configured <= DEFAULT_SESSION_TTL_SECONDS
    ? configured
    : DEFAULT_SESSION_TTL_SECONDS;
}

async function hmac(secret: string, value: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", utf8(secret) as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(value) as BufferSource));
}

async function signPayload(
  env: PagesEnv,
  cookieName: string,
  payload: SessionPayload | RoleSessionPayload,
): Promise<string> {
  const encodedPayload = encodeBase64Url(utf8(JSON.stringify(payload)));
  const signature = encodeBase64Url(await hmac(env.SESSION_SECRET, `${cookieName}\0${encodedPayload}`));
  return `${cookieName}=${encodedPayload}.${signature}; ${cookieAttributes(env, ttl(env))}`;
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === expected.length
    && expected.slice().sort().every((key, index) => actual[index] === key);
}

async function readSignedPayload(
  request: Request,
  env: PagesEnv,
  cookieName: string,
  nowMs: number,
): Promise<Record<string, unknown> | null> {
  if (!env.SESSION_SECRET) return null;
  const token = getCookie(request, cookieName);
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadPart, signaturePart] = parts as [string, string];
  const receivedSignature = decodeBase64Url(signaturePart);
  if (!receivedSignature) return null;
  const expectedSignature = await hmac(env.SESSION_SECRET, `${cookieName}\0${payloadPart}`);
  if (!timingSafeEqual(receivedSignature, expectedSignature)) return null;
  const payloadBytes = decodeBase64Url(payloadPart);
  if (!payloadBytes) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(payloadBytes)) as unknown;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    const record = payload as Record<string, unknown>;
    const now = Math.floor(nowMs / 1000);
    return record.v === 1
      && Number.isInteger(record.iat)
      && Number.isInteger(record.exp)
      && (record.iat as number) <= now
      && (record.exp as number) > now
      && (record.exp as number) - (record.iat as number) <= DEFAULT_SESSION_TTL_SECONDS
      ? record
      : null;
  } catch {
    return null;
  }
}

export async function createAdminSessionCookie(env: PagesEnv, nowMs = Date.now()): Promise<string> {
  const now = Math.floor(nowMs / 1000);
  return signPayload(env, adminCookieName(env), { v: 1, role: "admin", iat: now, exp: now + ttl(env) });
}

export async function createNetworkSessionCookie(
  env: PagesEnv,
  networkId: string,
  passwordVersion: number,
  nowMs = Date.now(),
): Promise<string> {
  const now = Math.floor(nowMs / 1000);
  return signPayload(env, networkCookieName(env), {
    v: 1,
    role: "network",
    networkId,
    passwordVersion,
    iat: now,
    exp: now + ttl(env),
  });
}

export async function verifyAdminSession(request: Request, env: PagesEnv, nowMs = Date.now()): Promise<boolean> {
  const payload = await readSignedPayload(request, env, adminCookieName(env), nowMs);
  return payload?.role === "admin"
    && hasExactKeys(payload, ["v", "role", "iat", "exp"]);
}

export async function readNetworkSession(
  request: Request,
  env: PagesEnv,
  nowMs = Date.now(),
): Promise<RoleSessionPayload | null> {
  const payload = await readSignedPayload(request, env, networkCookieName(env), nowMs);
  return payload?.role === "network"
    && typeof payload.networkId === "string"
    && Number.isInteger(payload.passwordVersion)
    && hasExactKeys(payload, ["v", "role", "networkId", "passwordVersion", "iat", "exp"])
    ? payload as unknown as RoleSessionPayload
    : null;
}

export function clearAdminSessionCookie(env: PagesEnv): string {
  return `${adminCookieName(env)}=; ${cookieAttributes(env, 0)}`;
}

export function clearNetworkSessionCookie(env: PagesEnv): string {
  return `${networkCookieName(env)}=; ${cookieAttributes(env, 0)}`;
}
