import { decodeBase64Url, encodeBase64Url, timingSafeEqual, utf8 } from "./crypto";
import type { NetworkConfig, PagesEnv } from "./types";

const NETWORK_ID_PATTERN = /^[0-9a-f]{16}$/u;
const PUBLIC_REF_PATTERN = /^[A-Za-z0-9_-]{22}$/u;

export function normalizeNetworkId(value: string): string | null {
  const normalized = value.toLowerCase();
  return NETWORK_ID_PATTERN.test(normalized) ? normalized : null;
}

export function normalizePublicRef(value: string): string | null {
  return PUBLIC_REF_PATTERN.test(value) ? value : null;
}

export function maskNetworkId(networkId: string): string {
  return `${"*".repeat(12)}${networkId.slice(-4)}`;
}

export function createOpaqueToken(byteLength = 32): string {
  return encodeBase64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", utf8(value) as BufferSource);
  return encodeBase64Url(new Uint8Array(digest));
}

export async function tokenHashMatches(token: string, expected: string): Promise<boolean> {
  const actual = decodeBase64Url(await sha256Base64Url(token));
  const decodedExpected = decodeBase64Url(expected);
  return actual !== null && decodedExpected !== null && timingSafeEqual(actual, decodedExpected);
}

function allowedHost(hostname: string, configuredSuffixes: string | undefined): boolean {
  if (!configuredSuffixes) return false;
  return configuredSuffixes.split(",").some((rawSuffix) => {
    const suffix = rawSuffix.trim().toLowerCase().replace(/^\.+|\.+$/gu, "");
    return suffix.length > 0 && (hostname === suffix || hostname.endsWith(`.${suffix}`));
  });
}

export function validateUpstreamOrigin(value: string, configuredSuffixes: string | undefined): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port && url.port !== "443") return null;
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
  const hostname = url.hostname.toLowerCase().replace(/\.$/u, "");
  if (!hostname.includes(".") || hostname === "localhost") return null;
  if (
    /^\[.*\]$/u.test(hostname)
    || /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(hostname)
    || hostname.endsWith(".local")
    || hostname.endsWith(".internal")
    || hostname.endsWith(".localhost")
  ) return null;
  if (!allowedHost(hostname, configuredSuffixes)) return null;
  url.hostname = hostname;
  return url.origin;
}

function keyForVersion(env: PagesEnv, version: number): string | undefined {
  return version === 1 ? env.NETWORK_CONFIG_KEY_V1 : version === 2 ? env.NETWORK_CONFIG_KEY_V2 : undefined;
}

async function importAesKey(encoded: string | undefined): Promise<CryptoKey> {
  const raw = encoded ? decodeBase64Url(encoded) : null;
  if (!raw || raw.length !== 32) throw new Error("network_config_key_unavailable");
  return crypto.subtle.importKey("raw", raw as BufferSource, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

function aad(env: PagesEnv, networkId: string): Uint8Array {
  return utf8(`quiet-mesh:network-config:v1:${env.APP_ENV ?? "preview"}:${networkId}`);
}

export async function encryptNetworkConfig(
  env: PagesEnv,
  networkId: string,
  config: NetworkConfig,
): Promise<{ keyVersion: number; nonce: string; ciphertext: string }> {
  const version = env.NETWORK_CONFIG_WRITE_VERSION === "2" ? 2 : 1;
  const key = await importAesKey(keyForVersion(env, version));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce as BufferSource, additionalData: aad(env, networkId) as BufferSource },
    key,
    utf8(JSON.stringify(config)) as BufferSource,
  );
  return { keyVersion: version, nonce: encodeBase64Url(nonce), ciphertext: encodeBase64Url(new Uint8Array(encrypted)) };
}

export async function decryptNetworkConfig(
  env: PagesEnv,
  networkId: string,
  keyVersion: number,
  nonceValue: string,
  ciphertextValue: string,
): Promise<NetworkConfig> {
  const nonce = decodeBase64Url(nonceValue);
  const ciphertext = decodeBase64Url(ciphertextValue);
  if (!nonce || nonce.length !== 12 || !ciphertext) throw new Error("network_config_invalid");
  const key = await importAesKey(keyForVersion(env, keyVersion));
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: nonce as BufferSource, additionalData: aad(env, networkId) as BufferSource },
    key,
    ciphertext as BufferSource,
  );
  const parsed = JSON.parse(new TextDecoder().decode(decrypted)) as Partial<NetworkConfig>;
  if (typeof parsed.upstreamOrigin !== "string" || typeof parsed.bffBearer !== "string") {
    throw new Error("network_config_invalid");
  }
  return { upstreamOrigin: parsed.upstreamOrigin, bffBearer: parsed.bffBearer };
}
