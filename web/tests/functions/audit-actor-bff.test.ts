// Ticket 19: every Audit event records its actor role (owner / admin / system).
import { webcrypto } from "node:crypto";
import {
  handleAdminAudit,
  handleNetworkAudit,
  handleNetworkConfig,
  handleNetworkMembers,
  handleNetworkNotifications,
} from "@server/pages/multi-handlers";
import { openRegistry } from "@server/pages/network-registry";
import { createAdminSessionCookie, createNetworkSessionCookie } from "@server/pages/session";
import type { PagesEnv } from "@server/pages/types";
import { fakeBackend } from "./fake-backend";
import { seedActiveNetwork } from "./registry-fixtures";
import { SqliteD1 } from "./sqlite-d1";

const networkA = "aaaaaaaaaaaaaaaa";
const upstreamOrigin = "https://zt-api.example.test";
const ORIGIN = "https://console.test";
const now = Date.now();
const T0 = 1_700_000_000_000;

let database: SqliteD1;

function env(): PagesEnv {
  return {
    SESSION_SECRET: "audit-actor-session-secret",
    NETWORK_CONFIG_KEY_V1: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    UPSTREAM_HOST_SUFFIXES: "example.test",
    NETWORKS_DB: database as unknown as D1Database,
    APP_ENV: "preview",
  };
}

/** Created and claimed at T0: records network.created, grant.claim.issued and grant.claim.consumed. */
async function activate(networkId: string): Promise<void> {
  await seedActiveNetwork(env(), networkId, { at: T0, config: { upstreamOrigin, bffBearer: "bearer-A" } });
}

async function ownerCookie(): Promise<string> {
  const record = (await openRegistry(env()).byId(networkA))!;
  return (await createNetworkSessionCookie(env(), networkA, record.passwordVersion, now)).split(";", 1)[0]!;
}

async function adminCookie(): Promise<string> {
  return (await createAdminSessionCookie(env(), now)).split(";", 1)[0]!;
}

function request(method: string, path: string, cookie: string, body?: unknown): Request {
  const headers: Record<string, string> = { Cookie: cookie, Origin: ORIGIN };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** A backend that answers every route and records each call's actor header. */
function stubBackend(auditEvents: unknown[] = []) {
  return fakeBackend({
    networkId: networkA,
    capabilities: ["audit", "networkConfig", "notifications"],
    routes: { "/v1/audit": () => ({ events: auditEvents, nextCursor: null }) },
    fallback: () => ({ ok: true }),
  }).calls;
}

beforeEach(async () => {
  vi.stubGlobal("crypto", webcrypto);
  database = new SqliteD1();
  await activate(networkA);
});

afterEach(() => {
  database.close();
  vi.unstubAllGlobals();
});

describe("the BFF tells the backend who acts", () => {
  it("sends X-Actor: owner on every owner change: Members, Network config and Notification channels", async () => {
    const calls = stubBackend();
    const cookie = await ownerCookie();
    const base = `/api/network/${networkA}`;

    await handleNetworkMembers(request("POST", `${base}/members/a1b2c3d4e5/approve`, cookie, {}), env(), networkA, "a1b2c3d4e5", "approve");
    await handleNetworkMembers(request("PATCH", `${base}/members/a1b2c3d4e5`, cookie, { name: "laptop" }), env(), networkA, "a1b2c3d4e5");
    await handleNetworkMembers(request("DELETE", `${base}/members/a1b2c3d4e5`, cookie), env(), networkA, "a1b2c3d4e5");
    await handleNetworkConfig(request("PATCH", `${base}/config`, cookie, { expectedRevision: "0".repeat(64), name: "lab" }), env(), networkA);
    await handleNetworkNotifications(request("POST", `${base}/notifications`, cookie, { type: "webhook", name: "Ops", locale: "en" }), env(), networkA);
    await handleNetworkNotifications(request("PATCH", `${base}/notifications/0123456789abcdef`, cookie, { name: "Ops 2" }), env(), networkA, "0123456789abcdef");
    await handleNetworkNotifications(request("DELETE", `${base}/notifications/0123456789abcdef`, cookie), env(), networkA, "0123456789abcdef");

    const changes = calls.filter((call) => call.method !== "GET");
    expect(changes).toHaveLength(7);
    expect(changes.map((call) => call.headers.get("X-Actor"))).toEqual(Array.from({ length: 7 }, () => "owner"));
  });
});

function backendEvent(id: number, offset: number, actor?: unknown): Record<string, unknown> {
  return {
    id,
    timestampMs: T0 + offset,
    type: "member.approved",
    nodeId: "a1b2c3d4e5",
    changedFields: ["authorized"],
    requestId: `req-${id}`,
    ...(actor === undefined ? {} : { actor }),
  };
}

async function ownerTimeline(): Promise<Array<{ id: string; type: string; actor: unknown }>> {
  const response = await handleNetworkAudit(request("GET", `/api/network/${networkA}/audit`, await ownerCookie()), env(), networkA);
  expect(response.status).toBe(200);
  const body = await response.json() as { events: Array<{ id: string; type: string; actor: unknown }>; memberAudit: string };
  expect(body.memberAudit).toBe("available");
  return body.events;
}

describe("the actor in audit timelines", () => {
  it("passes each backend event's actor through, and an event without one (or an unknown one) as null", async () => {
    stubBackend([
      backendEvent(4, 40, "system"),
      backendEvent(3, 30, "admin"),
      backendEvent(2, 20, "owner"),
      backendEvent(1, 10),
      backendEvent(5, 5, "root"),
    ]);

    const events = (await ownerTimeline()).filter((event) => event.id.startsWith("m:"));

    expect(events.map((event) => [event.id, event.actor])).toEqual([
      ["m:4", "system"],
      ["m:3", "admin"],
      ["m:2", "owner"],
      ["m:1", null],
      ["m:5", null],
    ]);
  });

  it("records Setup link use and password changes in the Registry as the owner's", async () => {
    const registry = openRegistry(env(), { now: () => T0 + 50 });
    expect(await registry.changePassword((await registry.byId(networkA))!, "verifier-new")).toBe(true);
    stubBackend();

    const events = await ownerTimeline();

    expect(events.map((event) => [event.type, event.actor])).toEqual([
      ["network.password_changed", "owner"],
      ["grant.claim.consumed", "owner"],
    ]);
  });

  it("shows the Admin who did each Registry change", async () => {
    const response = await handleAdminAudit(request("GET", "/api/admin/audit", await adminCookie()), env());
    expect(response.status).toBe(200);
    const body = await response.json() as { events: Array<{ type: string; actor: unknown }> };

    expect(Object.fromEntries(body.events.map((event) => [event.type, event.actor]))).toEqual({
      "network.created": "admin",
      "grant.claim.issued": "admin",
      "grant.claim.consumed": "owner",
    });
  });

  it("gives Registry events already on record their actor, from the role that wrote them", async () => {
    const rows: Array<[string, string, string]> = [
      ["old-network", "network", "network.password_changed"],
      ["old-claim", "setup", "grant.claim.consumed"],
      ["old-reset", "setup", "grant.reset.consumed"],
      ["old-rebind", "setup", "grant.rebind.consumed"],
      ["old-admin", "admin", "network.disabled"],
      ["old-system", "system", "network.deleted"],
      ["old-admin-setup", "setup", "admin_setup_completed"],
      ["old-admin-link", "system", "admin_setup_link_issued"],
      // A Setup link role on an event no Setup link writes names nobody.
      ["odd-setup", "setup", "network.label_updated"],
    ];
    rows.forEach(([id, role, action], index) => {
      database.database.prepare(`INSERT INTO audit_events
        (id, network_ref, actor_role, action, operation_id, metadata_json, created_at, public_ref)
        VALUES (?, '************aaaa', ?, ?, ?, '{}', ?, NULL)`)
        .run(id, role, action, `op-${id}`, T0 + 100 + index);
    });

    const listed = await openRegistry(env()).audit({ actions: rows.map(([, , action]) => action), limit: 50 });

    expect(Object.fromEntries(listed.filter((row) => row.createdAt > T0 + 99).map((row) => [row.id, row.actor]))).toEqual({
      "old-network": "owner",
      "old-claim": "owner",
      "old-reset": "owner",
      "old-rebind": "owner",
      "old-admin": "admin",
      "old-system": "system",
      "old-admin-setup": "admin",
      "old-admin-link": "system",
      "odd-setup": null,
    });
  });
});
