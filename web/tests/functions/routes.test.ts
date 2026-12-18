// One route list (ROUTES) drives Cloudflare Pages (the committed files under functions/),
// the Docker server, and the sign-in rate limits of the root middleware.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { webcrypto } from "node:crypto";
import { onRequest as middleware } from "../../functions/_middleware";
import { functionFileSource, rateBucket, ROUTES } from "@server/routes";
import type { PagesEnv } from "@server/pages/types";

const FUNCTIONS = path.resolve("functions");

/** Every Pages Function file except the middleware, by the route its path gives it. */
function functionFiles(directory = FUNCTIONS, prefix = ""): Array<{ route: string; file: string }> {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return functionFiles(file, `${prefix}/${entry.name}`);
    if (!entry.name.endsWith(".ts") || entry.name === "_middleware.ts") return [];
    const name = entry.name.slice(0, -3);
    return [{ route: name === "index" ? prefix || "/" : `${prefix}/${name}`, file }];
  });
}

describe("the route list", () => {
  it("has exactly one committed Pages Function per route", () => {
    expect(functionFiles().map(({ route }) => route).sort()).toEqual(ROUTES.map(({ route }) => route).sort());
  });

  it("keeps every Pages Function file a one-line delegate to its route", () => {
    for (const { route, file } of functionFiles()) {
      const depth = path.relative(FUNCTIONS, file).split(path.sep).length;
      expect(readFileSync(file, "utf8"), `${path.relative(FUNCTIONS, file)} drifted; expected:\n${functionFileSource(route, depth)}`)
        .toBe(functionFileSource(route, depth));
    }
  });

  it.each([
    ["POST", "/api/admin/session", "admin-login"],
    ["POST", "/api/access/RRRRRRRRRRRRRRRRRRRRRR/session", "alias-login"],
    ["POST", "/api/network/aaaaaaaaaaaaaaaa/session", "network-login"],
    ["POST", "/api/setup/inspect", "setup"],
    ["POST", "/api/setup/claim", "setup"],
    ["POST", "/api/setup/reset", "setup"],
    ["POST", "/api/setup/rebind", "setup"],
    ["POST", "/api/admin/setup", "setup"],
    ["PUT", "/api/network/aaaaaaaaaaaaaaaa/settings/password", "network-settings"],
    ["PUT", "/api/network/aaaaaaaaaaaaaaaa/settings/bff-bearer", "network-settings"],
    ["POST", "/api/admin/networks/aaaaaaaaaaaaaaaa/grants", "admin-reauth"],
    ["DELETE", "/api/admin/networks/aaaaaaaaaaaaaaaa", "admin-reauth"],
    ["GET", "/api/admin/session", null],
    ["DELETE", "/api/network/aaaaaaaaaaaaaaaa/session", null],
    ["GET", "/api/network/aaaaaaaaaaaaaaaa/session", null],
    ["PATCH", "/api/admin/networks/aaaaaaaaaaaaaaaa", null],
    ["GET", "/api/admin/networks/aaaaaaaaaaaaaaaa/grants", null],
    ["DELETE", "/api/admin/networks/aaaaaaaaaaaaaaaa/grants/g", null],
    ["POST", "/api/admin/networks", null],
    ["POST", "/api/network/aaaaaaaaaaaaaaaa/members/aaaaaaaaaa/approve", null],
    ["GET", "/admin/login", null],
  ])("puts %s %s in rate bucket %s", (method, pathname, bucket) => {
    expect(rateBucket(method, pathname)).toBe(bucket);
  });

  it("gives every sign-in, Setup link and password route a rate bucket", () => {
    // Routes that take a password or a one-time token: sessions (sign-in), Setup links and
    // the owner's settings (current password), plus the Admin re-authentications.
    const takesSecret = ROUTES.filter(({ route }) => /\/session$|^\/api\/setup\/|^\/api\/admin\/setup$|\/settings\//u.test(route));
    expect(takesSecret.length).toBeGreaterThanOrEqual(10);
    for (const { route, rateLimit } of takesSecret) {
      const method = route.includes("/settings/") ? "PUT" : "POST";
      expect(rateLimit?.[method], `${method} ${route}`).toBeTruthy();
    }
    for (const [method, route] of [["POST", "/api/admin/networks/[networkId]/grants"], ["DELETE", "/api/admin/networks/[networkId]"]] as const) {
      expect(ROUTES.find((entry) => entry.route === route)?.rateLimit?.[method], `${method} ${route}`).toBe("admin-reauth");
    }
  });
});

describe("the middleware's sign-in limits", () => {
  beforeEach(() => vi.stubGlobal("crypto", webcrypto));
  afterEach(() => vi.unstubAllGlobals());

  const bucketed = ROUTES.flatMap(({ route, rateLimit }) => Object.entries(rateLimit ?? {}).map(([method, bucket]) => ({
    method,
    pathname: route.replace(/\[([A-Za-z]+)\]/gu, "x"),
    bucket,
  })));

  it.each(bucketed)("answers 429 to $method $pathname once bucket $bucket is exhausted", async ({ method, pathname, bucket }) => {
    const bind = vi.fn(() => ({ first: async () => ({ attempt_count: 11 }) }));
    const env: PagesEnv = {
      SESSION_SECRET: "routes-session-secret",
      APP_ENV: "preview",
      NETWORKS_DB: { prepare: vi.fn(() => ({ bind })) } as unknown as D1Database,
    };
    const next = vi.fn(async () => new Response("next"));

    const response = await middleware({
      request: new Request(`https://console.test${pathname}`, { method, headers: { Origin: "https://console.test" } }),
      env,
      next,
    } as never);

    expect(response.status).toBe(429);
    expect(next).not.toHaveBeenCalled();
    expect(String((bind.mock.calls[0] as unknown[])[0])).toMatch(new RegExp(`^${bucket}:`, "u"));
  });
});
