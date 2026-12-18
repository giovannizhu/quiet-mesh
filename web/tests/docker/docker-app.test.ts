import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { webcrypto } from "node:crypto";
import { createDockerApp } from "@server/docker/app";
import { SqliteD1 } from "@server/docker/sqlite-d1";
import type { PagesEnv } from "@server/pages/types";

// The Docker deployment's server (ADR-0003) must give the shared Pages Functions the same
// routing, middleware and static-asset behaviour they get on Cloudflare Pages.

const ORIGIN = "http://console.test:8380";
let assetsDir: string;
let database: SqliteD1;
let app: ReturnType<typeof createDockerApp>;

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  assetsDir = mkdtempSync(path.join(os.tmpdir(), "qm-assets-"));
  copyFileSync(path.resolve("public/_headers"), path.join(assetsDir, "_headers"));
  copyFileSync(path.resolve("public/_routes.json"), path.join(assetsDir, "_routes.json"));
  writeFileSync(path.join(assetsDir, "index.html"), "<p>directory</p>");
  writeFileSync(path.join(assetsDir, "404.html"), "<p>missing</p>");
  mkdirSync(path.join(assetsDir, "admin"));
  writeFileSync(path.join(assetsDir, "admin/index.html"), "<p>registry</p>");
  mkdirSync(path.join(assetsDir, "_next/static"), { recursive: true });
  writeFileSync(path.join(assetsDir, "_next/static/app.js"), "console.log(1)");
  database = new SqliteD1();
  database.applyMigrations(path.resolve("migrations"));
  const env: PagesEnv = {
    SESSION_SECRET: "docker-app-session-secret",
    NETWORKS_DB: database as unknown as D1Database,
  };
  app = createDockerApp({ env, assetsDir });
});

afterEach(() => {
  database.close();
  rmSync(assetsDir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

describe("Docker server routing", () => {
  it("serves exported pages with the security headers from _headers", async () => {
    const response = await app.fetch(new Request(`${ORIGIN}/`));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("<p>directory</p>");
    expect(response.headers.get("Content-Type")).toMatch(/^text\/html/u);
    expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("serves routes excluded in _routes.json straight from the assets, with their cache headers", async () => {
    const response = await app.fetch(new Request(`${ORIGIN}/_next/static/app.js`));

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(response.headers.get("Content-Type")).toMatch(/javascript/u);
  });

  it("dispatches page shells and API routes to the shared Pages Functions", async () => {
    const shell = await app.fetch(new Request(`${ORIGIN}/admin/`));
    const api = await app.fetch(new Request(`${ORIGIN}/api/admin/networks`));
    const grant = await app.fetch(new Request(`${ORIGIN}/api/admin/networks/deadbeef00c0ffee/grants`, {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: "{}",
    }));

    expect(await shell.text()).toBe("<p>registry</p>");
    expect(api.status).toBe(401);
    await expect(api.json()).resolves.toMatchObject({ error: { code: "admin_session_expired" } });
    expect(grant.status).toBe(401);
  });

  it("runs the shared middleware, which rejects cross-origin mutations", async () => {
    const response = await app.fetch(new Request(`${ORIGIN}/api/admin/session`, {
      method: "POST",
      headers: { Origin: "https://attacker.example", "Content-Type": "application/json" },
      body: JSON.stringify({ password: "irrelevant" }),
    }));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "csrf_rejected" } });
  });

  it("answers unknown paths with 404 and never serves files outside the export", async () => {
    const unknown = await app.fetch(new Request(`${ORIGIN}/no/such/page`));
    const traversal = await app.fetch(new Request(`${ORIGIN}/%2e%2e/package.json`));

    expect(unknown.status).toBe(404);
    expect(await unknown.text()).toBe("<p>missing</p>");
    expect(traversal.status).toBe(404);
  });
});
