import { mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { webcrypto } from "node:crypto";
import { resolveSessionSecret } from "@server/docker/session-secret";
import { issueAdminSetupLink } from "@server/pages/admin-setup";
import {
  handleAdminSession,
  handleAdminSetup,
  handleDeploymentInfo,
  handlePublicNetworks,
} from "@server/pages/multi-handlers";
import { createPasswordVerifier } from "@server/pages/password";
import { SqliteD1 } from "@server/docker/sqlite-d1";
import type { PagesEnv } from "@server/pages/types";

// Docker deployment first run (ticket 15): with no ADMIN_PASSWORD_HASH, the container
// prints a one-time Admin Setup link; whoever opens it first chooses the Admin password.

const ORIGIN = "http://console.test:8380";
const LOCAL_BACKEND = { upstreamOrigin: "http://127.0.0.1:18090", bffBearer: "local-backend-bearer-".padEnd(48, "x") };
const ADMIN_PASSWORD = "admin-password-example";
const START = 1_800_000_000_000;

let database: SqliteD1;
let env: PagesEnv;

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  database = new SqliteD1();
  database.applyMigrations(path.resolve("migrations"));
  env = {
    SESSION_SECRET: "docker-first-run-session-secret-example",
    NETWORKS_DB: database as unknown as D1Database,
    LOCAL_BACKEND,
  };
});

afterEach(() => {
  database.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function tokenOf(setupUrl: string): string {
  return new URL(setupUrl).hash.replace(/^#token=/u, "");
}

function setupAdmin(token: string, password = ADMIN_PASSWORD): Promise<Response> {
  return handleAdminSetup(new Request(`${ORIGIN}/api/admin/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, password }),
  }), env);
}

function adminLogin(password: string): Promise<Response> {
  return handleAdminSession(new Request(`${ORIGIN}/api/admin/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  }), env);
}

describe("Docker first run: Admin Setup link", () => {
  it("issues a 30-minute link on the console origin that lets its holder choose the Admin password", async () => {
    const link = await issueAdminSetupLink(env, ORIGIN, START);

    expect(link).not.toBeNull();
    expect(link!.setupUrl.startsWith(`${ORIGIN}/admin/setup/#token=`)).toBe(true);
    expect(link!.expiresAt).toBe(START + 30 * 60 * 1000);
    const setup = await setupAdmin(tokenOf(link!.setupUrl));
    expect(setup.status).toBe(200);
    expect(setup.headers.getSetCookie().join("\n")).toContain("__Host-zt_admin=");
    expect((await adminLogin(ADMIN_PASSWORD)).status).toBe(200);
    expect((await adminLogin("some-other-password")).status).toBe(401);
  });

  it("works only once", async () => {
    const link = await issueAdminSetupLink(env, ORIGIN);
    const token = tokenOf(link!.setupUrl);

    expect((await setupAdmin(token)).status).toBe(200);
    const second = await setupAdmin(token, "attacker-password-example");

    expect(second.status).toBe(410);
    expect((await adminLogin("attacker-password-example")).status).toBe(401);
    expect((await adminLogin(ADMIN_PASSWORD)).status).toBe(200);
  });

  it("is never issued again once the Admin has been set up, even after a restart", async () => {
    const link = await issueAdminSetupLink(env, ORIGIN);
    await setupAdmin(tokenOf(link!.setupUrl));

    expect(await issueAdminSetupLink(env, ORIGIN)).toBeNull();
  });

  it("is replaced by a fresh link when the container restarts before anyone used it", async () => {
    const first = await issueAdminSetupLink(env, ORIGIN);
    const second = await issueAdminSetupLink(env, ORIGIN);

    expect(second).not.toBeNull();
    expect((await setupAdmin(tokenOf(first!.setupUrl))).status).toBe(410);
    expect((await setupAdmin(tokenOf(second!.setupUrl))).status).toBe(200);
  });

  it("expires after 30 minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
    const link = await issueAdminSetupLink(env, ORIGIN);

    vi.setSystemTime(START + 30 * 60 * 1000 + 1);
    const late = await setupAdmin(tokenOf(link!.setupUrl));

    expect(late.status).toBe(410);
  });

  it("stores only a hash of the token", async () => {
    const link = await issueAdminSetupLink(env, ORIGIN);
    const token = tokenOf(link!.setupUrl);

    const tables = await database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    ).all<{ name: string }>();
    for (const { name } of tables.results) {
      const rows = await database.prepare(`SELECT * FROM "${name}"`).all();
      expect(JSON.stringify(rows.results)).not.toContain(token);
    }
  });

  it("rejects an Admin password outside 12 to 128 characters and keeps the link usable", async () => {
    const link = await issueAdminSetupLink(env, ORIGIN);
    const token = tokenOf(link!.setupUrl);

    expect((await setupAdmin(token, "too-short")).status).toBe(400);
    expect((await setupAdmin(token)).status).toBe(200);
  });

  it("defers to ADMIN_PASSWORD_HASH when it is set", async () => {
    env.ADMIN_PASSWORD_HASH = await createPasswordVerifier(ADMIN_PASSWORD);

    expect(await issueAdminSetupLink(env, ORIGIN)).toBeNull();
    expect((await setupAdmin("x".repeat(43))).status).toBe(410);
    expect((await adminLogin(ADMIN_PASSWORD)).status).toBe(200);
  });

  it("tells the login page that the Admin is not set up yet", async () => {
    const login = await adminLogin("anything-at-all-example");

    expect(login.status).toBe(409);
    await expect(login.json()).resolves.toMatchObject({ error: { code: "admin_setup_required" } });
  });
});

describe("Docker first run: SESSION_SECRET", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(path.join(os.tmpdir(), "qm-test-data-"));
  });

  afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

  it("is generated on first start, kept on the data volume, and survives a restart", async () => {
    env.ADMIN_PASSWORD_HASH = await createPasswordVerifier(ADMIN_PASSWORD);
    const first = resolveSessionSecret({}, dataDir);
    env.SESSION_SECRET = first.secret;
    const login = await adminLogin(ADMIN_PASSWORD);
    const cookie = login.headers.getSetCookie()[0]!.split(";", 1)[0]!;

    const restarted = resolveSessionSecret({}, dataDir);
    env.SESSION_SECRET = restarted.secret;
    const session = await handleAdminSession(new Request(`${ORIGIN}/api/admin/session`, { headers: { Cookie: cookie } }), env);

    expect(first.source).toBe("generated");
    expect(restarted.source).toBe("stored");
    expect(first.secret.length).toBeGreaterThanOrEqual(32);
    expect(statSync(path.join(dataDir, "session-secret")).mode & 0o077).toBe(0);
    await expect(session.json()).resolves.toEqual({ authenticated: true });
  });

  it("uses SESSION_SECRET from the environment when set and writes nothing", () => {
    const configured = "c".repeat(48);

    const resolved = resolveSessionSecret({ SESSION_SECRET: configured }, dataDir);

    expect(resolved).toEqual({ secret: configured, source: "environment" });
    expect(() => statSync(path.join(dataDir, "session-secret"))).toThrow();
  });

  it("refuses a SESSION_SECRET shorter than 32 characters", () => {
    expect(() => resolveSessionSecret({ SESSION_SECRET: "short" }, dataDir)).toThrow(/SESSION_SECRET/u);
  });
});

describe("PUBLIC_DIRECTORY", () => {
  async function publicDirectory(): Promise<Response> {
    return handlePublicNetworks(new Request(`${ORIGIN}/api/public/networks`), env);
  }

  async function deployment() {
    const response = await handleDeploymentInfo(new Request(`${ORIGIN}/api/public/deployment`), env);
    expect(response.status).toBe(200);
    return response.json();
  }

  it("is off by default in the Docker deployment, leaving only the sign-in entry", async () => {
    const response = await publicDirectory();

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "public_directory_disabled" } });
    await expect(deployment()).resolves.toEqual({ deployment: "docker", publicDirectory: false, insecureHttp: false });
  });

  it("lists active Networks in the Docker deployment when PUBLIC_DIRECTORY=true", async () => {
    env.PUBLIC_DIRECTORY = "true";

    const response = await publicDirectory();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ networks: [] });
    await expect(deployment()).resolves.toMatchObject({ publicDirectory: true });
  });

  it("is on by default in the Cloudflare deployment and can be turned off there", async () => {
    delete env.LOCAL_BACKEND;

    expect((await publicDirectory()).status).toBe(200);
    await expect(deployment()).resolves.toEqual({ deployment: "cloudflare", publicDirectory: true, insecureHttp: false });

    env.PUBLIC_DIRECTORY = "false";
    expect((await publicDirectory()).status).toBe(404);
  });
});
