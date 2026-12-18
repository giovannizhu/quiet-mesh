import { webcrypto } from "node:crypto";
import { encodeBase64Url } from "@server/pages/crypto";
import { verifyPassword } from "@server/pages/password";
import {
  ADMIN_SESSION_COOKIE,
  createAdminSessionCookie,
  createNetworkSessionCookie,
  NETWORK_SESSION_COOKIE,
  readNetworkSession,
  verifyAdminSession,
} from "@server/pages/session";
import type { PagesEnv } from "@server/pages/types";

const env: PagesEnv = {
  SESSION_SECRET: "a-session-secret-that-is-only-on-the-server",
};

beforeEach(() => vi.stubGlobal("crypto", webcrypto));
afterEach(() => vi.unstubAllGlobals());

function requestWithCookie(cookie: string): Request {
  return new Request("https://console.example.test/api/admin/session", { headers: { Cookie: cookie } });
}

describe("role-bound signed session cookies", () => {
  it("accepts a valid administrator cookie and rejects tampering or expiry", async () => {
    const setCookie = await createAdminSessionCookie(env, 1_700_000_000_000);
    const cookie = setCookie.split(";", 1)[0]!;
    expect(await verifyAdminSession(requestWithCookie(cookie), env, 1_700_000_001_000)).toBe(true);

    const last = cookie.at(-1)!;
    const tampered = `${cookie.slice(0, -1)}${last === "a" ? "b" : "a"}`;
    expect(await verifyAdminSession(requestWithCookie(tampered), env, 1_700_000_001_000)).toBe(false);
    expect(await verifyAdminSession(requestWithCookie(cookie), env, 1_700_028_800_000)).toBe(false);
  });

  it("emits hardened __Host cookie attributes for both roles", async () => {
    const admin = await createAdminSessionCookie(env);
    const network = await createNetworkSessionCookie(env, "deadbeef00c0ffee", 3);
    for (const cookie of [admin, network]) {
      expect(cookie).toContain("Max-Age=28800");
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("Secure");
      expect(cookie).toContain("SameSite=Strict");
      expect(cookie).toContain("Path=/");
    }
    expect(admin).toContain(`${ADMIN_SESSION_COOKIE}=`);
    expect(network).toContain(`${NETWORK_SESSION_COOKIE}=`);
  });

  it("binds signatures to cookie roles and rejects renamed cookies", async () => {
    const admin = (await createAdminSessionCookie(env, 1_700_000_000_000)).split(";", 1)[0]!;
    const network = (await createNetworkSessionCookie(
      env,
      "deadbeef00c0ffee",
      3,
      1_700_000_000_000,
    )).split(";", 1)[0]!;
    const renamedAdmin = `${NETWORK_SESSION_COOKIE}=${admin.slice(ADMIN_SESSION_COOKIE.length + 1)}`;
    const renamedNetwork = `${ADMIN_SESSION_COOKIE}=${network.slice(NETWORK_SESSION_COOKIE.length + 1)}`;

    expect(await readNetworkSession(
      requestWithCookie(renamedAdmin),
      env,
      1_700_000_001_000,
    )).toBeNull();
    expect(await verifyAdminSession(
      requestWithCookie(renamedNetwork),
      env,
      1_700_000_001_000,
    )).toBe(false);
  });
});

describe("PBKDF2 password verifier", () => {
  it("verifies the versioned PBKDF2-SHA-256 format", async () => {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("correct horse"), "PBKDF2", false, ["deriveBits"]);
    const digest = new Uint8Array(await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations: 100_000 }, key, 256,
    ));
    const encoded = `pbkdf2-sha256$v=1$i=100000$${encodeBase64Url(salt)}$${encodeBase64Url(digest)}`;

    expect(await verifyPassword("correct horse", encoded)).toBe(true);
    expect(await verifyPassword("wrong", encoded)).toBe(false);
    expect(await verifyPassword("correct horse", encoded.replace("v=1", "v=2"))).toBe(false);
  });

  it("fails closed for an iteration count unsupported by the Pages runtime", async () => {
    const salt = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
    const digest = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const unsupported = `pbkdf2-sha256$v=1$i=100001$${salt}$${digest}`;

    expect(await verifyPassword("irrelevant", unsupported)).toBe(false);
  });
});
