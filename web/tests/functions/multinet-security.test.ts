import { webcrypto } from "node:crypto";
import {
  decryptNetworkConfig,
  encryptNetworkConfig,
  maskNetworkId,
  normalizeNetworkId,
  validateUpstreamOrigin,
} from "@server/pages/network-security";
import {
  createAdminSessionCookie,
  createNetworkSessionCookie,
  readNetworkSession,
  verifyAdminSession,
} from "@server/pages/session";
import type { PagesEnv } from "@server/pages/types";

const key = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const env: PagesEnv = {
  SESSION_SECRET: "role-separated-session-secret",
  NETWORK_CONFIG_KEY_V1: key,
  APP_ENV: "preview",
};

beforeEach(() => vi.stubGlobal("crypto", webcrypto));
afterEach(() => vi.unstubAllGlobals());

describe("multi-network security primitives", () => {
  it("normalizes IDs and exposes only the final four characters in the public mask", () => {
    expect(normalizeNetworkId("deadbeef00c0ffee")).toBe("deadbeef00c0ffee");
    expect(normalizeNetworkId("deadbeef0000517z")).toBeNull();
    expect(maskNetworkId("deadbeef00c0ffee")).toBe("************ffee");
  });

  it.each([
    "http://api.example.com",
    "https://127.0.0.1",
    "https://localhost",
    "https://api.internal",
    "https://api.example.com/path",
    "https://user:pass@api.example.com",
    "https://api.example.com:8443",
  ])("rejects unsafe upstream origins: %s", (value) => {
    expect(validateUpstreamOrigin(value, "example.com")).toBeNull();
  });

  it("canonicalizes only an HTTPS origin under an administrator-controlled suffix", () => {
    expect(validateUpstreamOrigin("https://API.Example.COM/", "example.com")).toBe("https://api.example.com");
    expect(validateUpstreamOrigin("https://api.attacker.test/", "example.com")).toBeNull();
    expect(validateUpstreamOrigin("https://example.com.attacker.test/", "example.com")).toBeNull();
  });

  it("takes the upstream hostname suffix allowlist from configuration", () => {
    const origin = "https://zt-api.example.net/";
    expect(validateUpstreamOrigin(origin, "example.com")).toBeNull();
    expect(validateUpstreamOrigin(origin, "example.net")).toBe("https://zt-api.example.net");
    expect(validateUpstreamOrigin(origin, " example.com , .example.net. ")).toBe("https://zt-api.example.net");
    expect(validateUpstreamOrigin("https://api.example.org/", "example.com,example.net")).toBeNull();
  });

  it.each([undefined, "", " , "])("rejects every upstream origin when no suffix is configured: %j", (suffixes) => {
    expect(validateUpstreamOrigin("https://zt-api.example.com/", suffixes)).toBeNull();
  });

  it("encrypts per-network config with AAD and rejects cross-network decryption", async () => {
    const encrypted = await encryptNetworkConfig(env, "deadbeef00c0ffee", {
      upstreamOrigin: "https://api.example.com",
      bffBearer: "secret-bearer",
    });
    await expect(decryptNetworkConfig(
      env,
      "deadbeef00c0ffee",
      encrypted.keyVersion,
      encrypted.nonce,
      encrypted.ciphertext,
    )).resolves.toEqual({
      upstreamOrigin: "https://api.example.com",
      bffBearer: "secret-bearer",
    });
    await expect(decryptNetworkConfig(
      env,
      "aaaaaaaaaaaaaaaa",
      encrypted.keyVersion,
      encrypted.nonce,
      encrypted.ciphertext,
    )).rejects.toThrow();
  });

  it("keeps admin and network cookies cryptographically and semantically separate", async () => {
    const admin = (await createAdminSessionCookie(env)).split(";", 1)[0]!;
    const network = (await createNetworkSessionCookie(env, "deadbeef00c0ffee", 7)).split(";", 1)[0]!;

    const adminRequest = new Request("https://console.test/api/admin/session", { headers: { Cookie: admin } });
    const networkRequest = new Request("https://console.test/api/network/deadbeef00c0ffee/session", {
      headers: { Cookie: network },
    });
    expect(await verifyAdminSession(adminRequest, env)).toBe(true);
    expect(await readNetworkSession(adminRequest, env)).toBeNull();
    expect(await verifyAdminSession(networkRequest, env)).toBe(false);
    await expect(readNetworkSession(networkRequest, env)).resolves.toMatchObject({
      role: "network",
      networkId: "deadbeef00c0ffee",
      passwordVersion: 7,
    });
  });
});
