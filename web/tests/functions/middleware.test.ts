import { webcrypto } from "node:crypto";
import { onRequest } from "../../functions/_middleware";
import type { PagesEnv } from "@server/pages/types";

const env: PagesEnv = {
  SESSION_SECRET: "server-only-session-secret",
};

beforeEach(() => vi.stubGlobal("crypto", webcrypto));
afterEach(() => vi.unstubAllGlobals());

async function run(request: Request, next = vi.fn(async () => new Response("next"))): Promise<Response> {
  return onRequest({ request, env, next } as never);
}

describe("Pages middleware", () => {
  it("allows administrator login only with a same-origin Origin", async () => {
    const valid = await run(new Request("https://console.test/api/admin/session", {
      method: "POST",
      headers: { Origin: "https://console.test" },
    }));
    expect(valid.status).toBe(200);

    const missing = await run(new Request("https://console.test/api/admin/session", { method: "POST" }));
    expect(missing.status).toBe(403);
    expect(await missing.json()).toMatchObject({ error: { code: "csrf_rejected" } });

    const crossSite = await run(new Request("https://console.test/api/admin/session", {
      method: "POST",
      headers: { Origin: "https://evil.test" },
    }));
    expect(crossSite.status).toBe(403);
  });

  it("passes public and scoped routes onward without a global legacy session", async () => {
    for (const path of [
      "/",
      "/index.html",
      "/admin",
      "/access",
      "/network",
      "/setup",
      "/api/public/networks",
      "/network/deadbeef00c0ffee",
    ]) {
      const response = await run(new Request(`https://console.test${path}`));
      expect(response.status, path).toBe(200);
    }
  });

  it("requires a same-origin Origin for every mutation before route authorization", async () => {
    const accepted = await run(new Request("https://console.test/api/network/aaaaaaaaaaaaaaaa/members/aaaaaaaaaa/reject", {
      method: "POST",
      headers: { Origin: "https://console.test" },
    }));
    expect(accepted.status).toBe(200);
    expect(accepted.headers.get("Cache-Control")).toBe("no-store");

    const rejected = await run(new Request("https://console.test/api/network/aaaaaaaaaaaaaaaa/members/aaaaaaaaaa/reject", {
      method: "POST",
      headers: { Origin: "https://other.test" },
    }));
    expect(rejected.status).toBe(403);
  });

  it("fails closed when the authentication limiter is unavailable and returns 429 when exhausted", async () => {
    const request = new Request("https://console.test/api/admin/session", {
      method: "POST",
      headers: { Origin: "https://console.test", "CF-Connecting-IP": "192.0.2.10" },
    });
    const missing = await onRequest({
      request,
      env: { ...env, APP_ENV: "preview" },
      next: vi.fn(async () => new Response("next")),
    } as never);
    expect(missing.status).toBe(503);

    const first = vi.fn(async () => ({ attempt_count: 11 }));
    const limited = await onRequest({
      request: new Request(request),
      env: {
        ...env,
        APP_ENV: "preview",
        NETWORKS_DB: {
          prepare: vi.fn(() => ({
            bind: vi.fn(() => ({ first })),
          })),
        } as unknown as D1Database,
      },
      next: vi.fn(async () => new Response("next")),
    } as never);
    expect(limited.status).toBe(429);
    expect(first).toHaveBeenCalledOnce();
  });

  it("rate-limits Admin Setup link attempts like other Setup links", async () => {
    const first = vi.fn(async () => ({ attempt_count: 11 }));
    const limited = await onRequest({
      request: new Request("https://console.test/api/admin/setup", {
        method: "POST",
        headers: { Origin: "https://console.test", "CF-Connecting-IP": "192.0.2.10" },
      }),
      env: {
        ...env,
        APP_ENV: "production",
        NETWORKS_DB: { prepare: vi.fn(() => ({ bind: vi.fn(() => ({ first })) })) } as unknown as D1Database,
      },
      next: vi.fn(async () => new Response("next")),
    } as never);

    expect(limited.status).toBe(429);
  });
});
