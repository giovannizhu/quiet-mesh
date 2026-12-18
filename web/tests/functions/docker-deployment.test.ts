import path from "node:path";
import { webcrypto } from "node:crypto";
import {
  handleAdminGrant,
  handleAdminNetworks,
  handleAdminSession,
  handleNetworkMembers,
  handleNetworkSetting,
  handleSetup,
} from "@server/pages/multi-handlers";
import { createPasswordVerifier } from "@server/pages/password";
import { SqliteD1 } from "@server/docker/sqlite-d1";
import type { PagesEnv } from "@server/pages/types";

// Docker deployment (ADR-0001, ADR-0003): one local backend serves every Network on the
// co-located Controller, so the BFF discovers Networks and claim needs no origin/bearer.

const ORIGIN = "http://console.test:8380";
const LOCAL_BACKEND = { upstreamOrigin: "http://127.0.0.1:18090", bffBearer: "local-backend-bearer-".padEnd(48, "x") };
const NETWORK_A = "deadbeef00c0ffee";
const NETWORK_B = "deadbeef00facade";
const ADMIN_PASSWORD = "admin-password-example";
const OWNER_PASSWORD = "owner-password-example";

interface BackendCall {
  url: string;
  method: string;
  headers: Headers;
}

function fakeLocalBackend(served: string[]) {
  const calls: BackendCall[] = [];
  const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({ url: url.toString(), method: init?.method ?? "GET", headers });
    if (url.origin !== LOCAL_BACKEND.upstreamOrigin || headers.get("Authorization") !== `Bearer ${LOCAL_BACKEND.bffBearer}`) {
      return Response.json({ error: { code: "unauthorized", message: "no" } }, { status: 401 });
    }
    if (url.pathname === "/v1/networks") {
      return Response.json({
        apiVersion: 1,
        networks: served.map((networkId) => ({ networkId, controllerNodeId: networkId.slice(0, 10) })),
      });
    }
    const networkId = headers.get("X-ZT-Network-ID") ?? "";
    if (!served.includes(networkId)) {
      return Response.json({ error: { code: "network_id_mismatch", message: "no" } }, { status: 400 });
    }
    const echo = { "X-ZT-Network-ID": networkId };
    const third = networkId === NETWORK_A ? 1 : 2;
    if (url.pathname === "/v1/network") {
      return Response.json({
        apiVersion: 1,
        networkId,
        controllerNodeId: networkId.slice(0, 10),
        managedSubnet: `10.10.${third}.0/24`,
        usableIpRange: { first: `10.10.${third}.1`, last: `10.10.${third}.254` },
      }, { headers: echo });
    }
    if (url.pathname === "/v1/members") {
      return Response.json({ members: [{ nodeId: `${third}`.repeat(10) }] }, { headers: echo });
    }
    return Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 });
  });
  return { calls, fetchStub };
}

let database: SqliteD1;
let env: PagesEnv;
let backend: ReturnType<typeof fakeLocalBackend>;

beforeEach(async () => {
  vi.stubGlobal("crypto", webcrypto);
  database = new SqliteD1();
  database.applyMigrations(path.resolve("migrations"));
  env = {
    SESSION_SECRET: "docker-session-secret-example",
    ADMIN_PASSWORD_HASH: await createPasswordVerifier(ADMIN_PASSWORD),
    NETWORKS_DB: database as unknown as D1Database,
    LOCAL_BACKEND,
  };
  backend = fakeLocalBackend([NETWORK_A, NETWORK_B]);
  vi.stubGlobal("fetch", backend.fetchStub);
});

afterEach(() => {
  database.close();
  vi.unstubAllGlobals();
});

function cookieFrom(response: Response): string {
  return response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
}

async function adminCookie(): Promise<string> {
  const response = await handleAdminSession(new Request(`${ORIGIN}/api/admin/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: ADMIN_PASSWORD }),
  }), env);
  expect(response.status).toBe(200);
  return cookieFrom(response);
}

async function adminRequest(cookie: string, pathname: string, method = "GET", body?: unknown): Promise<Request> {
  return new Request(`${ORIGIN}${pathname}`, {
    method,
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function listNetworks(cookie: string) {
  const response = await handleAdminNetworks(await adminRequest(cookie, "/api/admin/networks"), env);
  expect(response.status).toBe(200);
  return await response.json() as {
    networks: Array<{ networkId: string; status: string; revision: number; configured: boolean }>;
    discovered?: Array<{ networkId: string; maskedNetworkId: string }>;
    discoveryUnavailable?: boolean;
  };
}

async function enableAndIssueClaim(cookie: string, networkId: string): Promise<string> {
  const created = await handleAdminNetworks(
    await adminRequest(cookie, "/api/admin/networks", "POST", { networkId }),
    env,
  );
  expect(created.status).toBe(201);
  const record = (await listNetworks(cookie)).networks.find((item) => item.networkId === networkId)!;
  const grant = await handleAdminGrant(await adminRequest(
    cookie,
    `/api/admin/networks/${networkId}/grants`,
    "POST",
    { purpose: "claim", adminPassword: ADMIN_PASSWORD, revision: record.revision },
  ), env, networkId);
  expect(grant.status).toBe(201);
  const { grant: issued } = await grant.json() as { grant: { setupUrl: string } };
  return new URL(issued.setupUrl).hash.replace(/^#token=/u, "");
}

function setupRequest(action: string, body: unknown): Request {
  return new Request(`${ORIGIN}/api/setup/${action}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("Docker deployment: Network discovery", () => {
  it("lists every Network on the Controller that is not in the Registry as discovered", async () => {
    const cookie = await adminCookie();

    const listing = await listNetworks(cookie);

    expect(listing.networks).toEqual([]);
    expect(listing.discovered).toEqual([
      { networkId: NETWORK_A, maskedNetworkId: "************ffee" },
      { networkId: NETWORK_B, maskedNetworkId: "************cade" },
    ]);
    const discovery = backend.calls.find((call) => new URL(call.url).pathname === "/v1/networks");
    expect(discovery?.headers.get("X-ZT-Network-ID")).toBeNull();
  });

  it("enabling a discovered Network registers it as pending claim and drops it from discovery", async () => {
    const cookie = await adminCookie();

    const created = await handleAdminNetworks(
      await adminRequest(cookie, "/api/admin/networks", "POST", { networkId: NETWORK_B }),
      env,
    );
    const listing = await listNetworks(cookie);

    expect(created.status).toBe(201);
    expect(listing.networks).toMatchObject([{ networkId: NETWORK_B, status: "pending_claim" }]);
    expect(listing.discovered?.map((item) => item.networkId)).toEqual([NETWORK_A]);
  });

  it("refuses to register a Network the local Controller does not host", async () => {
    const cookie = await adminCookie();

    const response = await handleAdminNetworks(
      await adminRequest(cookie, "/api/admin/networks", "POST", { networkId: "0123456789abcdef" }),
      env,
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "network_not_on_controller" } });
    expect((await listNetworks(cookie)).networks).toEqual([]);
  });

  it("keeps the Registry usable and flags discovery when the backend is unreachable", async () => {
    const cookie = await adminCookie();
    await handleAdminNetworks(
      await adminRequest(cookie, "/api/admin/networks", "POST", { networkId: NETWORK_A }),
      env,
    );
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("connection refused"); }));

    const listing = await listNetworks(cookie);

    expect(listing.networks.map((item) => item.networkId)).toEqual([NETWORK_A]);
    expect(listing.discovered).toEqual([]);
    expect(listing.discoveryUnavailable).toBe(true);
  });

  it("is absent from the Cloudflare deployment, which has no local backend", async () => {
    delete env.LOCAL_BACKEND;
    const cookie = await adminCookie();

    const listing = await listNetworks(cookie);

    expect(listing).not.toHaveProperty("discovered");
    expect(backend.fetchStub).not.toHaveBeenCalled();
  });
});

describe("Docker deployment: claim", () => {
  it("tells the setup page the backend is preloaded, so it asks only for a password", async () => {
    const token = await enableAndIssueClaim(await adminCookie(), NETWORK_A);

    const response = await handleSetup(setupRequest("inspect", { token }), env, "inspect");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ purpose: "claim", preloaded: true });
  });

  it("claims with only the owner password and lets the owner list that Network's Members", async () => {
    const token = await enableAndIssueClaim(await adminCookie(), NETWORK_A);

    const claim = await handleSetup(setupRequest("claim", { token, password: OWNER_PASSWORD }), env, "claim");
    const ownerCookie = cookieFrom(claim);
    const members = await handleNetworkMembers(new Request(`${ORIGIN}/api/network/${NETWORK_A}/members`, {
      headers: { Cookie: ownerCookie },
    }), env, NETWORK_A);

    expect(claim.status).toBe(200);
    await expect(claim.json()).resolves.toMatchObject({
      authenticated: true,
      context: { networkId: NETWORK_A, managedSubnet: "10.10.1.0/24" },
    });
    expect(members.status).toBe(200);
    await expect(members.json()).resolves.toEqual({ members: [{ nodeId: "1111111111" }] });
    const memberCall = backend.calls.find((call) => new URL(call.url).pathname === "/v1/members")!;
    expect(memberCall.url).toBe(`${LOCAL_BACKEND.upstreamOrigin}/v1/members`);
    expect(memberCall.headers.get("X-ZT-Network-ID")).toBe(NETWORK_A);
    const admin = (await listNetworks(await adminCookie())).networks[0];
    expect(admin).toMatchObject({ networkId: NETWORK_A, status: "active", configured: true });
  });

  it("rejects an origin or bearer supplied with a claim", async () => {
    const token = await enableAndIssueClaim(await adminCookie(), NETWORK_A);

    const response = await handleSetup(setupRequest("claim", {
      token,
      password: OWNER_PASSWORD,
      upstreamOrigin: "https://zt-api.example.com",
      bffBearer: "attacker-chosen-bearer-value",
    }), env, "claim");

    expect(response.status).toBe(400);
    const retry = await handleSetup(setupRequest("claim", { token, password: OWNER_PASSWORD }), env, "claim");
    expect(retry.status).toBe(200);
    expect(backend.calls.every((call) => call.url.startsWith(LOCAL_BACKEND.upstreamOrigin))).toBe(true);
  });

  it("does not offer backend rebind or bearer rotation, which have no meaning with one local backend", async () => {
    const adminSession = await adminCookie();
    const token = await enableAndIssueClaim(adminSession, NETWORK_A);
    const ownerCookie = cookieFrom(
      await handleSetup(setupRequest("claim", { token, password: OWNER_PASSWORD }), env, "claim"),
    );
    const record = (await listNetworks(adminSession)).networks[0]!;

    const rebind = await handleAdminGrant(await adminRequest(
      adminSession,
      `/api/admin/networks/${NETWORK_A}/grants`,
      "POST",
      { purpose: "rebind", adminPassword: ADMIN_PASSWORD, revision: record.revision },
    ), env, NETWORK_A);
    const bearer = await handleNetworkSetting(new Request(`${ORIGIN}/api/network/${NETWORK_A}/settings/bff-bearer`, {
      method: "PUT",
      headers: { Cookie: ownerCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ currentPassword: OWNER_PASSWORD, bffBearer: "replacement-bearer-value" }),
    }), env, NETWORK_A, "bff-bearer");

    expect(rebind.status).toBe(409);
    await expect(rebind.json()).resolves.toMatchObject({ error: { code: "not_supported_in_docker" } });
    expect(bearer.status).toBe(409);
    await expect(bearer.json()).resolves.toMatchObject({ error: { code: "not_supported_in_docker" } });
  });
});

describe("Docker deployment: INSECURE_HTTP", () => {
  function setCookies(response: Response): string[] {
    return response.headers.getSetCookie();
  }

  function attributes(cookie: string): string[] {
    return cookie.split(";").slice(1).map((part) => part.trim());
  }

  async function claimedOwner(networkId: string, adminSession: string): Promise<Response> {
    const token = await enableAndIssueClaim(adminSession, networkId);
    return handleSetup(setupRequest("claim", { token, password: OWNER_PASSWORD }), env, "claim");
  }

  function membersRequest(cookie: string, networkId: string): Request {
    return new Request(`${ORIGIN}/api/network/${networkId}/members`, { headers: { Cookie: cookie } });
  }

  beforeEach(() => {
    env.INSECURE_HTTP = "true";
  });

  it("issues session cookies without the __Host- prefix or Secure, still HttpOnly and SameSite=Strict", async () => {
    const adminLogin = await handleAdminSession(await adminRequest("", "/api/admin/session", "POST", { password: ADMIN_PASSWORD }), env);
    const owner = await claimedOwner(NETWORK_A, cookieFrom(adminLogin));
    const logout = await handleAdminSession(await adminRequest("", "/api/admin/session", "DELETE"), env);

    const [admin] = setCookies(adminLogin);
    const [network] = setCookies(owner);
    const [cleared] = setCookies(logout);
    expect(admin).toMatch(/^zt_admin=/u);
    expect(network).toMatch(/^zt_network=/u);
    expect(cleared).toMatch(/^zt_admin=;/u);
    for (const cookie of [admin!, network!, cleared!]) {
      expect(attributes(cookie)).toEqual(expect.arrayContaining(["Path=/", "HttpOnly", "SameSite=Strict"]));
      expect(attributes(cookie)).not.toContain("Secure");
    }
  });

  it("keeps Admin and Network owner sessions apart and bound to one Network", async () => {
    const adminSession = await adminCookie();
    const ownerA = cookieFrom(await claimedOwner(NETWORK_A, adminSession));
    await claimedOwner(NETWORK_B, adminSession);

    expect((await handleNetworkMembers(membersRequest(ownerA, NETWORK_A), env, NETWORK_A)).status).toBe(200);
    expect((await handleNetworkMembers(membersRequest(adminSession, NETWORK_A), env, NETWORK_A)).status).toBe(401);
    expect((await handleNetworkMembers(membersRequest(ownerA, NETWORK_B), env, NETWORK_B)).status).toBe(401);
    expect((await handleAdminNetworks(await adminRequest(ownerA, "/api/admin/networks"), env)).status).toBe(401);
    const renamed = ownerA.replace(/^zt_network=/u, "zt_admin=");
    expect((await handleAdminNetworks(await adminRequest(renamed, "/api/admin/networks"), env)).status).toBe(401);
  });

  it("does not accept a cookie under the secure-mode name", async () => {
    const renamed = (await adminCookie()).replace(/^zt_admin=/u, "__Host-zt_admin=");

    expect((await handleAdminNetworks(await adminRequest(renamed, "/api/admin/networks"), env)).status).toBe(401);
  });

  it("still ends older owner sessions when the password changes", async () => {
    const ownerA = cookieFrom(await claimedOwner(NETWORK_A, await adminCookie()));

    const changed = await handleNetworkSetting(new Request(`${ORIGIN}/api/network/${NETWORK_A}/settings/password`, {
      method: "PUT",
      headers: { Cookie: ownerA, "Content-Type": "application/json" },
      body: JSON.stringify({ currentPassword: OWNER_PASSWORD, newPassword: "owner-password-example-2" }),
    }), env, NETWORK_A, "password");

    expect(changed.status).toBe(200);
    expect(setCookies(changed)[0]).toMatch(/^zt_network=/u);
    expect((await handleNetworkMembers(membersRequest(ownerA, NETWORK_A), env, NETWORK_A)).status).toBe(401);
    expect((await handleNetworkMembers(membersRequest(cookieFrom(changed), NETWORK_A), env, NETWORK_A)).status).toBe(200);
  });

  it("is ignored by the Cloudflare deployment, which always uses __Host- Secure cookies", async () => {
    delete env.LOCAL_BACKEND;

    const login = await handleAdminSession(await adminRequest("", "/api/admin/session", "POST", { password: ADMIN_PASSWORD }), env);

    const [cookie] = setCookies(login);
    expect(cookie).toMatch(/^__Host-zt_admin=/u);
    expect(attributes(cookie!)).toContain("Secure");
  });
});
