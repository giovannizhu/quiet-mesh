import { webcrypto } from "node:crypto";
import { handleNetworkNotifications } from "@server/pages/multi-handlers";
import { openRegistry } from "@server/pages/network-registry";
import {
  createAdminSessionCookie,
  createNetworkSessionCookie,
} from "@server/pages/session";
import type { PagesEnv } from "@server/pages/types";
import { fakeBackend, scopedJson } from "./fake-backend";
import { seedActiveNetwork } from "./registry-fixtures";
import { SqliteD1 } from "./sqlite-d1";

const networkA = "aaaaaaaaaaaaaaaa";
const networkB = "bbbbbbbbbbbbbbbb";
const now = Date.now();

function env(database: SqliteD1): PagesEnv {
  return {
    SESSION_SECRET: "notifications-bff-session-secret",
    NETWORK_CONFIG_KEY_V1: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    UPSTREAM_HOST_SUFFIXES: "example.test",
    NETWORKS_DB: database as unknown as D1Database,
    APP_ENV: "preview",
  };
}

async function ownerCookie(database: SqliteD1, networkId: string): Promise<string> {
  const record = (await openRegistry(env(database)).byId(networkId))!;
  return (await createNetworkSessionCookie(env(database), networkId, record.passwordVersion, now)).split(";", 1)[0]!;
}

async function adminCookie(database: SqliteD1): Promise<string> {
  return (await createAdminSessionCookie(env(database), now)).split(";", 1)[0]!;
}

const channelId = "0123456789abcdef";
const channel = {
  id: channelId,
  type: "webhook",
  name: "Ops chat",
  enabled: true,
  locale: "en",
  createdMs: now,
  updatedMs: now,
  lastResult: null,
  webhook: { urlSummary: "https://hooks.example.com/…", hmacKeySet: false },
};

/** Network A's backend, answering each channel route as the real one does. */
function stubBackend(capabilities?: string[]) {
  return fakeBackend({
    networkId: networkA,
    capabilities,
    routes: {
      "POST /v1/notifications/channels": () => scopedJson(networkA, { channel, requestId: "upstream-req" }, 201),
      "GET /v1/notifications/channels": () => ({ channels: [channel] }),
    },
    fallback: ({ method, path }) => path.endsWith("/test")
      ? { result: { ok: true, reason: null } }
      : method === "DELETE" ? { deleted: true, channelId } : { channel },
  });
}

/** What the backend was asked, discovery aside. */
function forwarded(backend: ReturnType<typeof fakeBackend>) {
  return backend.requests().map(({ method, path, body }) => ({ method, path, body }));
}

function call(
  method: string,
  suffix: string,
  cookie: string | undefined,
  body?: unknown,
): Request {
  const headers: Record<string, string> = { Origin: "https://console.test" };
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return new Request(`https://console.test/api/network/${networkA}/notifications${suffix}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const createBody = {
  type: "webhook",
  name: "Ops chat",
  enabled: true,
  locale: "zh",
  webhook: { url: "https://hooks.example.com/hook/example-secret-path", hmacKey: "example-signing-key-0123456789" },
};

let database: SqliteD1;

beforeEach(async () => {
  vi.stubGlobal("crypto", webcrypto);
  database = new SqliteD1();
  await seedActiveNetwork(env(database), networkA, { at: now });
  await seedActiveNetwork(env(database), networkB, { at: now });
});

afterEach(() => {
  database.close();
  vi.unstubAllGlobals();
});

describe("owner notification channel routes", () => {
  it("lists, creates, updates, tests and deletes channels on the owner's backend", async () => {
    const backend = stubBackend(["notifications"]);
    const cookie = await ownerCookie(database, networkA);

    const list = await handleNetworkNotifications(call("GET", "", cookie), env(database), networkA);
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ channels: [channel] });

    const created = await handleNetworkNotifications(call("POST", "", cookie, createBody), env(database), networkA);
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ channel });

    const updated = await handleNetworkNotifications(
      call("PATCH", `/${channelId}`, cookie, { enabled: false, webhook: { hmacKey: null } }),
      env(database),
      networkA,
      channelId,
    );
    expect(updated.status).toBe(200);

    const tested = await handleNetworkNotifications(call("POST", `/${channelId}/test`, cookie), env(database), networkA, channelId, "test");
    expect(await tested.json()).toEqual({ result: { ok: true, reason: null } });

    const deleted = await handleNetworkNotifications(call("DELETE", `/${channelId}`, cookie), env(database), networkA, channelId);
    expect(await deleted.json()).toEqual({ deleted: true, channelId });

    expect(forwarded(backend)).toEqual([
      { method: "GET", path: "/v1/notifications/channels", body: undefined },
      { method: "POST", path: "/v1/notifications/channels", body: createBody },
      { method: "PATCH", path: `/v1/notifications/channels/${channelId}`, body: { enabled: false, webhook: { hmacKey: null } } },
      { method: "POST", path: `/v1/notifications/channels/${channelId}/test`, body: undefined },
      { method: "DELETE", path: `/v1/notifications/channels/${channelId}`, body: undefined },
    ]);
    const [, init] = backend.fetchMock.mock.calls[1]!;
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer bearer-${networkA}`);
    expect(new Headers(init?.headers).get("X-ZT-Network-ID")).toBe(networkA);
  });

  it("rejects an Admin session, another Network's owner and no session without reaching the backend", async () => {
    const backend = stubBackend(["notifications"]);
    const cookies = [await adminCookie(database), await ownerCookie(database, networkB), undefined];
    for (const cookie of cookies) {
      for (const request of [call("GET", "", cookie), call("POST", "", cookie, createBody)]) {
        const response = await handleNetworkNotifications(request, env(database), networkA);
        expect(response.status).toBe(401);
        expect(await response.text()).toContain("network_session_expired");
      }
    }
    expect(backend.fetchMock).not.toHaveBeenCalled();
  });

  it("passes only the documented channel fields to the backend", async () => {
    const backend = stubBackend(["notifications"]);
    const cookie = await ownerCookie(database, networkA);
    const invalid: Array<[string, string, unknown, string?]> = [
      ["POST", "", { ...createBody, networkId: networkB }],
      ["POST", "", { ...createBody, webhook: { ...createBody.webhook, headers: { "X-Evil": "1" } } }],
      ["POST", "", { ...createBody, webhook: "https://hooks.example.com/" }],
      ["PATCH", `/${channelId}`, { type: "webhook" }, channelId],
      ["PATCH", `/${channelId}`, {}, channelId],
      ["POST", `/${channelId}/test`, { url: "https://elsewhere.example.com/" }, channelId],
    ];
    for (const [method, suffix, body, id] of invalid) {
      const action = suffix.endsWith("/test") ? "test" : undefined;
      const response = await handleNetworkNotifications(call(method, suffix, cookie, body), env(database), networkA, id, action);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    expect(backend.fetchMock).not.toHaveBeenCalled();
  });

  it("passes a Telegram channel's bot token and chat ID to the backend only", async () => {
    const backend = stubBackend(["notifications"]);
    const cookie = await ownerCookie(database, networkA);
    const telegramBody = {
      type: "telegram",
      name: "Phone",
      enabled: true,
      locale: "en",
      telegram: { botToken: "123456789:EXAMPLE-token_for-tests-0123456789ab", chatId: "-1001234567890" },
    };
    const patch = { telegram: { chatId: "@example_alerts" } };

    const created = await handleNetworkNotifications(call("POST", "", cookie, telegramBody), env(database), networkA);
    expect(created.status).toBe(201);
    const updated = await handleNetworkNotifications(call("PATCH", `/${channelId}`, cookie, patch), env(database), networkA, channelId);
    expect(updated.status).toBe(200);

    const invalid: Array<[string, string, unknown, string?]> = [
      ["POST", "", { ...telegramBody, telegram: { ...telegramBody.telegram, apiBase: "http://127.0.0.1/" } }],
      ["POST", "", { ...telegramBody, telegram: { ...telegramBody.telegram, chatId: 12345 } }],
      ["POST", "", { ...telegramBody, telegram: { ...telegramBody.telegram, botToken: "x".repeat(300) } }],
      ["POST", "", { ...telegramBody, telegram: "123456789:token" }],
      ["PATCH", `/${channelId}`, { telegram: { botToken: null } }, channelId],
    ];
    for (const [method, suffix, body, id] of invalid) {
      const response = await handleNetworkNotifications(call(method, suffix, cookie, body), env(database), networkA, id);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }

    expect(forwarded(backend)).toEqual([
      { method: "POST", path: "/v1/notifications/channels", body: telegramBody },
      { method: "PATCH", path: `/v1/notifications/channels/${channelId}`, body: patch },
    ]);
  });

  it("rejects bad channel ids, wrong methods and query strings before reaching the backend", async () => {
    const backend = stubBackend(["notifications"]);
    const cookie = await ownerCookie(database, networkA);
    const cases: Array<[Request, string | undefined, "test" | undefined, number]> = [
      [call("PATCH", "/NOT-AN-ID", cookie, { name: "x" }), "NOT-AN-ID", undefined, 404],
      [call("DELETE", "", cookie), undefined, undefined, 405],
      [call("GET", `/${channelId}`, cookie), channelId, undefined, 405],
      [call("GET", `/${channelId}/test`, cookie), channelId, "test", 405],
      [call("GET", "?all=1", cookie), undefined, undefined, 400],
    ];
    for (const [request, id, action, status] of cases) {
      const response = await handleNetworkNotifications(request, env(database), networkA, id, action);
      expect(response.status, `${request.method} ${request.url}`).toBe(status);
    }
    expect(backend.fetchMock).not.toHaveBeenCalled();
  });

  it("degrades to capability_unavailable when the backend does not declare notifications", async () => {
    for (const capabilities of [undefined, [], ["audit", "networkConfig"]]) {
      const backend = stubBackend(capabilities);
      const cookie = await ownerCookie(database, networkA);
      for (const request of [call("GET", "", cookie), call("POST", "", cookie, createBody)]) {
        const response = await handleNetworkNotifications(request, env(database), networkA);
        expect(response.status).toBe(404);
        expect(await response.text()).toContain("capability_unavailable");
      }
      expect(backend.calls.map((item) => item.path)).toEqual(["/v1/network", "/v1/network"]);
    }
  });

  it("relays the backend's validation errors", async () => {
    fakeBackend({
      networkId: networkA,
      capabilities: ["notifications"],
      fallback: () => Response.json(
        { error: { code: "target_not_allowed", message: "webhook targets must be public HTTPS addresses" } },
        { status: 400, headers: { "X-ZT-Network-ID": networkA } },
      ),
    });
    const response = await handleNetworkNotifications(
      call("POST", "", await ownerCookie(database, networkA), createBody),
      env(database),
      networkA,
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("target_not_allowed");
  });

  it("leaves value rules such as locale and enabled to the backend", async () => {
    const backend = stubBackend(["notifications"]);
    const cookie = await ownerCookie(database, networkA);

    const body = { name: "Ops chat", enabled: "yes", locale: "fr" };
    await handleNetworkNotifications(call("PATCH", `/${channelId}`, cookie, body), env(database), networkA, channelId);

    expect(backend.requests().find((recorded) => recorded.method === "PATCH")?.body).toEqual(body);
  });
});
