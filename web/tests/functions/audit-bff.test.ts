import { webcrypto } from "node:crypto";
import {
  handleAdminAudit,
  handleNetworkAudit,
  handleNetworkCapabilities,
} from "@server/pages/multi-handlers";
import { openRegistry } from "@server/pages/network-registry";
import {
  createAdminSessionCookie,
  createNetworkSessionCookie,
} from "@server/pages/session";
import type { PagesEnv } from "@server/pages/types";
import { fakeBackend } from "./fake-backend";
import { seedActiveNetwork } from "./registry-fixtures";
import { SqliteD1 } from "./sqlite-d1";

const networkA = "aaaaaaaaaaaaaaaa";
const networkB = "bbbbbbbbbbbbbbbb";
const upstreamOrigin = "https://zt-api.example.test";
const now = Date.now();
/** Registry and backend events in these tests happen at fixed offsets from T0. */
const T0 = 1_700_000_000_000;

function env(database: SqliteD1): PagesEnv {
  return {
    SESSION_SECRET: "audit-bff-session-secret",
    NETWORK_CONFIG_KEY_V1: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    UPSTREAM_HOST_SUFFIXES: "example.test",
    NETWORKS_DB: database as unknown as D1Database,
    APP_ENV: "preview",
  };
}

async function activate(database: SqliteD1, networkId: string, suffix: string, at = now): Promise<void> {
  await seedActiveNetwork(env(database), networkId, {
    at,
    publicRef: suffix.repeat(22),
    config: { upstreamOrigin, bffBearer: `bearer-${suffix}` },
  });
}

/** A Registry whose writes happen at `at`. */
function registryAt(database: SqliteD1, at: number) {
  return openRegistry(env(database), { now: () => at });
}

/** An owner password change, recorded in the Registry audit at `at`. */
async function changePassword(database: SqliteD1, networkId: string, at: number): Promise<void> {
  const registry = registryAt(database, at);
  expect(await registry.changePassword((await registry.byId(networkId))!, `verifier-${at}`)).toBe(true);
}

async function ownerCookie(database: SqliteD1, networkId: string): Promise<string> {
  const record = (await openRegistry(env(database)).byId(networkId))!;
  return (await createNetworkSessionCookie(env(database), networkId, record.passwordVersion, now)).split(";", 1)[0]!;
}

async function adminCookie(database: SqliteD1): Promise<string> {
  return (await createAdminSessionCookie(env(database), now)).split(";", 1)[0]!;
}

type FakeMemberEvent = {
  id: number;
  timestampMs: number;
  type: string;
  nodeId: string | null;
  changedFields: string[];
  requestId: string | null;
};

function memberEvent(id: number, timestampMs: number, type = "member.approved"): FakeMemberEvent {
  return { id, timestampMs, type, nodeId: "a1b2c3d4e5", changedFields: ["authorized"], requestId: `req-${id}` };
}

/**
 * Network A's backend, whose `/v1/audit` pages like the real one (newest id first,
 * `id < cursor`, filters, `nextCursor`).
 */
function stubBackend(capabilities?: string[], events: FakeMemberEvent[] = []) {
  return fakeBackend({
    networkId: networkA,
    capabilities,
    routes: { "GET /v1/audit": ({ url }) => auditPage(events, new URL(url).searchParams) },
  });
}

const paths = (backend: ReturnType<typeof fakeBackend>) => backend.calls.map((call) => call.path);

function auditPage(events: FakeMemberEvent[], query: URLSearchParams) {
  const types = query.get("type")?.split(",");
  const limit = Number(query.get("limit") ?? 50);
  const matching = events
    .filter((event) => (!types || types.includes(event.type))
      && (!query.has("since") || event.timestampMs >= Number(query.get("since")))
      && (!query.has("until") || event.timestampMs < Number(query.get("until")))
      && (!query.has("nodeId") || event.nodeId === query.get("nodeId"))
      && (!query.has("cursor") || event.id < Number(query.get("cursor"))))
    .sort((left, right) => right.id - left.id);
  const page = matching.slice(0, limit);
  return {
    events: page,
    nextCursor: matching.length > limit ? String(page.at(-1)!.id) : null,
    requestId: "upstream-req",
  };
}

async function ownerAudit(query = "", networkId = networkA): Promise<Response> {
  return handleNetworkAudit(
    get(`/api/network/${networkId}/audit${query ? `?${query}` : ""}`, await ownerCookie(database, networkId)),
    env(database),
    networkId,
  );
}

type TimelineEvent = { id: string; source: string; type: string; timestampMs: number };
/** A response body as the tests read it; each test asserts the fields it relies on. */
type AuditBody = { events: (TimelineEvent & Record<string, unknown>)[]; nextCursor: string; memberAudit: string; error: { code: string } };

function timeline(body: { events: TimelineEvent[] }): string[] {
  return body.events.map((event) => `${event.type}@${event.timestampMs - T0}`);
}

function get(path: string, cookie?: string): Request {
  return new Request(`https://console.test${path}`, {
    headers: cookie ? { Cookie: cookie } : {},
  });
}

let database: SqliteD1;

beforeEach(async () => {
  vi.stubGlobal("crypto", webcrypto);
  database = new SqliteD1();
  await activate(database, networkA, "A", T0);
  await activate(database, networkB, "B", T0);
});

afterEach(() => {
  database.close();
  vi.unstubAllGlobals();
});

describe("owner audit timeline", () => {
  it("merges backend member events with this Network's owner Registry events, newest first", async () => {
    await changePassword(database, networkA, T0 + 30);
    await changePassword(database, networkB, T0 + 20);
    stubBackend(["audit"], [
      memberEvent(1, T0 + 10, "member.approved"),
      memberEvent(2, T0 + 40, "member.updated"),
    ]);

    const response = await ownerAudit();

    expect(response.status).toBe(200);
    const body = await response.json() as AuditBody;
    expect(timeline(body)).toEqual([
      "member.updated@40",
      "network.password_changed@30",
      "member.approved@10",
      "grant.claim.consumed@0",
    ]);
    expect(body.nextCursor).toBeNull();
    expect(body.memberAudit).toBe("available");
    expect(body.events[0]).toEqual({
      id: "m:2",
      source: "member",
      type: "member.updated",
      timestampMs: T0 + 40,
      nodeId: "a1b2c3d4e5",
      changedFields: ["authorized"],
      requestId: "req-2",
      // This backend states no actor.
      actor: null,
    });
    expect(body.events[1]).toEqual({
      id: expect.stringMatching(/^r:[0-9a-f-]{36}$/u),
      source: "registry",
      type: "network.password_changed",
      timestampMs: T0 + 30,
      actor: "owner",
    });
  });

  it("pages the merged timeline with a cursor that later events never shift", async () => {
    for (const offset of [20, 40, 60, 80]) await changePassword(database, networkA, T0 + offset);
    const memberEvents = [10, 30, 50, 70, 90].map((offset, index) => memberEvent(index + 1, T0 + offset));
    stubBackend(["audit"], memberEvents);

    const seen: string[][] = [];
    let cursor: string | null = null;
    do {
      const query: string = `limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const body = await (await ownerAudit(query)).json() as AuditBody;
      seen.push(timeline(body));
      cursor = body.nextCursor;
      if (seen.length === 1) {
        // Recorded after the first page was served: newer than every cursor position.
        memberEvents.push(memberEvent(6, T0 + 100));
        await changePassword(database, networkA, T0 + 95);
      }
    } while (cursor && seen.length < 10);

    expect(seen).toEqual([
      ["member.approved@90", "network.password_changed@80", "member.approved@70"],
      ["network.password_changed@60", "member.approved@50", "network.password_changed@40"],
      ["member.approved@30", "network.password_changed@20", "member.approved@10"],
      ["grant.claim.consumed@0"],
    ]);
  });

  it("returns the same page for the same cursor", async () => {
    for (const offset of [20, 40]) await changePassword(database, networkA, T0 + offset);
    stubBackend(["audit"], [memberEvent(1, T0 + 10), memberEvent(2, T0 + 30)]);
    const first = await (await ownerAudit("limit=2")).json() as AuditBody;
    const again = await (await ownerAudit(`limit=2&cursor=${encodeURIComponent(first.nextCursor)}`)).json() as AuditBody;
    const repeat = await (await ownerAudit(`limit=2&cursor=${encodeURIComponent(first.nextCursor)}`)).json() as AuditBody;
    expect(timeline(again)).toEqual(["network.password_changed@20", "member.approved@10"]);
    expect(repeat).toEqual(again);
  });

  it("sends only whitelisted, normalized parameters to the backend", async () => {
    const backend = stubBackend(["audit"]);
    await ownerAudit("type=member.approved,member.deleted,network.password_changed&since=10&until=20&limit=25");
    await ownerAudit("nodeId=A1B2C3D4E5");
    expect(paths(backend).filter((path) => path.startsWith("/v1/audit"))).toEqual([
      "/v1/audit?type=member.approved%2Cmember.deleted&since=10&until=20&limit=25",
      "/v1/audit?nodeId=a1b2c3d4e5&limit=50",
    ]);
    const [, init] = backend.fetchMock.mock.calls[1]!;
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer bearer-A");
    expect(new Headers(init?.headers).get("X-ZT-Network-ID")).toBe(networkA);
  });

  it("filters both stores by type and time range", async () => {
    for (const offset of [20, 40]) await changePassword(database, networkA, T0 + offset);
    const backend = stubBackend(["audit"], [
      memberEvent(1, T0 + 10, "member.approved"),
      memberEvent(2, T0 + 30, "member.deleted"),
    ]);

    const registryOnly = await (await ownerAudit("type=network.password_changed")).json() as AuditBody;
    expect(timeline(registryOnly)).toEqual(["network.password_changed@40", "network.password_changed@20"]);
    expect(backend.fetchMock).not.toHaveBeenCalled();

    const memberOnly = await (await ownerAudit("type=member.deleted")).json() as AuditBody;
    expect(timeline(memberOnly)).toEqual(["member.deleted@30"]);

    const window = await (await ownerAudit(`since=${T0 + 10}&until=${T0 + 40}`)).json() as AuditBody;
    expect(timeline(window)).toEqual(["member.deleted@30", "network.password_changed@20", "member.approved@10"]);

    const setupLinks = await (await ownerAudit("type=grant.claim.consumed,grant.reset.consumed")).json() as AuditBody;
    expect(timeline(setupLinks)).toEqual(["grant.claim.consumed@0"]);
  });

  it("narrows to member events when filtering by Member", async () => {
    await changePassword(database, networkA, T0 + 30);
    stubBackend(["audit"], [memberEvent(1, T0 + 10)]);
    const body = await (await ownerAudit("nodeId=a1b2c3d4e5")).json() as AuditBody;
    expect(timeline(body)).toEqual(["member.approved@10"]);
  });

  it("passes Notification channel events through as their own source, without unexpected fields", async () => {
    const channelId = "0123456789abcdef";
    const channelEvents = [
      { id: 1, timestampMs: T0 + 10, type: "channel.created", nodeId: null, changedFields: [], requestId: "req-1", channelId, reason: null },
      {
        id: 2, timestampMs: T0 + 20, type: "channel.delivery_failed", nodeId: "a1b2c3d4e5", changedFields: [],
        requestId: null, channelId, reason: "http_status_500", url: "https://hooks.example.com/secret",
      },
    ] as unknown as FakeMemberEvent[];
    const backend = stubBackend(["audit", "notifications"], channelEvents);

    const body = await (await ownerAudit("type=channel.created,channel.delivery_failed")).json() as AuditBody;

    expect(body.memberAudit).toBe("available");
    expect(body.events).toEqual([
      {
        id: "m:2", source: "channel", type: "channel.delivery_failed", timestampMs: T0 + 20, nodeId: "a1b2c3d4e5",
        changedFields: [], requestId: null, actor: null, channelId, reason: "http_status_500",
      },
      {
        id: "m:1", source: "channel", type: "channel.created", timestampMs: T0 + 10, nodeId: null,
        changedFields: [], requestId: "req-1", actor: null, channelId, reason: null,
      },
    ]);
    expect(paths(backend).filter((path) => path.startsWith("/v1/audit"))).toEqual([
      "/v1/audit?type=channel.created%2Cchannel.delivery_failed&limit=50",
    ]);
  });

  it("keeps Member, config and channel events apart in one backend stream and filters each", async () => {
    const channelId = "0123456789abcdef";
    const events = [
      memberEvent(1, T0 + 10, "member.approved"),
      { id: 2, timestampMs: T0 + 20, type: "config.updated", nodeId: null, changedFields: ["mtu"], requestId: "req-2" },
      { id: 3, timestampMs: T0 + 30, type: "channel.updated", nodeId: null, changedFields: ["url"], requestId: "req-3", channelId, reason: null },
    ] as unknown as FakeMemberEvent[];
    const backend = stubBackend(["audit", "notifications"], events);

    const all = await (await ownerAudit()).json() as AuditBody;
    expect(all.memberAudit).toBe("available");
    expect(all.events.slice(0, 3).map((event) => [event.type, event.source, event.nodeId, event.channelId])).toEqual([
      ["channel.updated", "channel", null, channelId],
      ["config.updated", "member", null, undefined],
      ["member.approved", "member", "a1b2c3d4e5", undefined],
    ]);

    const filtered = await (await ownerAudit("type=config.updated,channel.updated")).json() as AuditBody;
    expect(timeline(filtered)).toEqual(["channel.updated@30", "config.updated@20"]);
    expect(paths(backend).at(-1)).toBe("/v1/audit?type=config.updated%2Cchannel.updated&limit=50");

    // A channel event must name its channel; a config change never names a Member.
    stubBackend(["audit", "notifications"], [
      { id: 1, timestampMs: T0, type: "channel.created", nodeId: null, changedFields: [], requestId: null },
    ] as unknown as FakeMemberEvent[]);
    expect((await (await ownerAudit()).json() as AuditBody).memberAudit).toBe("unavailable");
  });

  it("never asks a backend without notifications for channel events", async () => {
    const backend = stubBackend(["audit"], [memberEvent(1, T0 + 10, "member.deleted")]);

    const channelOnly = await (await ownerAudit("type=channel.created")).json() as AuditBody;
    expect(channelOnly.events).toEqual([]);
    expect(channelOnly.memberAudit).toBe("available");

    const mixed = await (await ownerAudit("type=channel.created,member.deleted")).json() as AuditBody;
    expect(timeline(mixed)).toEqual(["member.deleted@10"]);
    expect(paths(backend).filter((path) => path.startsWith("/v1/audit"))).toEqual([
      "/v1/audit?type=member.deleted&limit=50",
    ]);
  });

  it("carries the backend's Network config changes, which name no Member", async () => {
    await changePassword(database, networkA, T0 + 30);
    const config = { id: 2, timestampMs: T0 + 20, type: "config.updated", nodeId: null, changedFields: ["mtu", "routes"], requestId: "req-2" };
    const backend = stubBackend(["audit"], [memberEvent(1, T0 + 10), config]);

    const body = await (await ownerAudit()).json() as AuditBody;
    expect(body.memberAudit).toBe("available");
    expect(timeline(body)).toEqual(["network.password_changed@30", "config.updated@20", "member.approved@10", "grant.claim.consumed@0"]);
    expect(body.events[1]).toEqual({ ...config, id: "m:2", source: "member", actor: null });

    const configOnly = await (await ownerAudit("type=config.updated")).json() as AuditBody;
    expect(timeline(configOnly)).toEqual(["config.updated@20"]);
    expect(paths(backend).at(-1)).toBe("/v1/audit?type=config.updated&limit=50");
  });

  it("rejects a backend page whose config change names a Member, or whose Member change names none", async () => {
    stubBackend(["audit"], [{ ...memberEvent(1, T0 + 10, "config.updated") }]);
    expect((await (await ownerAudit()).json() as AuditBody).memberAudit).toBe("unavailable");
    stubBackend(["audit"], [{ ...memberEvent(1, T0 + 10), nodeId: null }]);
    expect((await (await ownerAudit()).json() as AuditBody).memberAudit).toBe("unavailable");
  });

  it("never shows another Network's or Admin-only Registry events", async () => {
    await changePassword(database, networkB, T0 + 20);
    const registry = registryAt(database, T0 + 30);
    await registry.issueLink((await registry.byId(networkA))!, {
      id: crypto.randomUUID(),
      hash: "hash-reset-A",
      purpose: "reset",
      expiresAt: T0 + 60_000,
    });
    stubBackend(["audit"]);
    const body = await (await ownerAudit()).json() as AuditBody;
    expect(timeline(body)).toEqual(["grant.claim.consumed@0"]);
    const text = JSON.stringify(body);
    expect(text).not.toContain(networkA);
    expect(text).not.toContain("A".repeat(22));
    expect(text).not.toContain("hash-");
  });

  it("rejects an Admin session and another Network's owner without reaching the backend", async () => {
    const backend = stubBackend(["audit"]);
    const cookies = [await adminCookie(database), await ownerCookie(database, networkB), undefined];
    for (const cookie of cookies) {
      const response = await handleNetworkAudit(
        get(`/api/network/${networkA}/audit`, cookie),
        env(database),
        networkA,
      );
      expect(response.status).toBe(401);
      expect(await response.text()).toContain("network_session_expired");
    }
    expect(backend.fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    "unknown=1",
    "type=member.approved&type=member.deleted",
    "type=member.exploded",
    "type=",
    "since=-1",
    "since=1e3",
    "until=12345678901234567",
    "limit=0",
    "limit=201",
    "nodeId=not-a-node",
    "cursor=abc",
    "cursor=99",
    "cursor=0.n",
    "cursor=n.12~bad%20id",
    "cursor=n.12345678901234567~abc",
    "type=network.created",
    "type=network.bearer_rotated",
  ])("rejects the query %s before reaching the backend", async (query) => {
    const backend = stubBackend(["audit"]);
    const response = await handleNetworkAudit(
      get(`/api/network/${networkA}/audit?${query}`, await ownerCookie(database, networkA)),
      env(database),
      networkA,
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("invalid_query");
    expect(backend.fetchMock).not.toHaveBeenCalled();
  });

  it("accepts only GET", async () => {
    stubBackend(["audit"]);
    const response = await handleNetworkAudit(
      new Request(`https://console.test/api/network/${networkA}/audit`, {
        method: "POST",
        headers: { Cookie: await ownerCookie(database, networkA) },
      }),
      env(database),
      networkA,
    );
    expect(response.status).toBe(405);
  });

  it("still shows Registry events, flagged unsupported, when the backend does not declare audit", async () => {
    await changePassword(database, networkA, T0 + 30);
    for (const capabilities of [undefined, [], ["somethingElse"]]) {
      const backend = stubBackend(capabilities, [memberEvent(1, T0 + 10)]);
      const response = await ownerAudit();
      expect(response.status).toBe(200);
      const body = await response.json() as AuditBody;
      expect(body.memberAudit).toBe("unsupported");
      expect(timeline(body)).toEqual(["network.password_changed@30", "grant.claim.consumed@0"]);
      expect(body.nextCursor).toBeNull();
      expect(paths(backend)).toEqual(["/v1/network"]);
    }
  });

  it("still shows Registry events, flagged unavailable, when the backend is unreachable", async () => {
    await changePassword(database, networkA, T0 + 30);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => {
      throw new TypeError("connect ECONNREFUSED");
    }));
    const response = await ownerAudit();
    expect(response.status).toBe(200);
    const body = await response.json() as AuditBody;
    expect(body.memberAudit).toBe("unavailable");
    expect(timeline(body)).toEqual(["network.password_changed@30", "grant.claim.consumed@0"]);
  });

  it("treats a failing or malformed backend audit page as unavailable", async () => {
    const replies = [
      () => Response.json({ error: { code: "internal_error", message: "boom" } }, { status: 500 }),
      () => Response.json({ events: [{ id: 1, timestampMs: T0, type: "member.approved", nodeId: "x" }], nextCursor: null }),
      () => Response.json({ events: [], nextCursor: "not-a-cursor" }),
    ];
    for (const reply of replies) {
      fakeBackend({
        networkId: networkA,
        capabilities: ["audit"],
        fallback: () => {
          const response = reply();
          return new Response(response.body, {
            status: response.status,
            headers: { "X-ZT-Network-ID": networkA, "Content-Type": "application/json" },
          });
        },
      });
      const body = await (await ownerAudit()).json() as AuditBody;
      expect(body.memberAudit).toBe("unavailable");
      expect(timeline(body)).toEqual(["grant.claim.consumed@0"]);
    }
  });
});

async function adminAudit(query = "", cookie?: string): Promise<Response> {
  return handleAdminAudit(
    get(`/api/admin/audit${query ? `?${query}` : ""}`, cookie ?? await adminCookie(database)),
    env(database),
  );
}

describe("Admin Registry audit", () => {
  it("lists Registry lifecycle events across every Network, newest first", async () => {
    const recordB = (await registryAt(database, T0).byId(networkB))!;
    expect(await registryAt(database, T0 + 10).setStatus(networkB, recordB.revision, "disabled")).toBe(true);
    const recordA = (await registryAt(database, T0).byId(networkA))!;
    expect(await registryAt(database, T0 + 20).relabel(networkA, recordA.revision, "Lab")).toBe(true);

    const response = await adminAudit();

    expect(response.status).toBe(200);
    const body = await response.json() as AuditBody;
    expect(body.events.map((event) => (
      `${event.type}@${event.timestampMs - T0} ${String(event.maskedNetworkId)}`
    ))).toEqual([
      "network.label_updated@20 ************aaaa",
      "network.disabled@10 ************bbbb",
      // Each activation records created, claim issued and claim consumed at T0.
      ...Array.from({ length: 6 }, () => expect.stringMatching(/@0 \*{12}(aaaa|bbbb)$/u)),
    ]);
    expect(body.events[0]).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/u),
      type: "network.label_updated",
      timestampMs: T0 + 20,
      maskedNetworkId: "************aaaa",
      privateLabel: "Lab",
      actor: "admin",
    });
    expect(body.nextCursor).toBeNull();
  });

  it("keeps the redaction: no full Network ID, Public ref, grant hash or credential", async () => {
    const registry = registryAt(database, T0 + 50);
    expect(await registry.remove((await registry.byId(networkA))!)).toBe(true);
    const text = await (await adminAudit()).text();
    expect(text).toContain("network.deleted");
    for (const secret of [networkA, networkB, "A".repeat(22), "B".repeat(22), "hash-", "bearer-", "verifier-"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("pages with a stable keyset cursor and filters by type and time", async () => {
    const all = await (await adminAudit()).json() as AuditBody;
    const first = await (await adminAudit("limit=4")).json() as AuditBody;
    expect(first.events).toHaveLength(4);
    await changePassword(database, networkA, T0 + 500);
    const second = await (await adminAudit(`limit=4&cursor=${encodeURIComponent(first.nextCursor)}`)).json() as AuditBody;
    expect([...first.events, ...second.events]).toEqual(all.events);
    expect(second.nextCursor).toBeNull();

    const issued = await (await adminAudit("type=grant.claim.issued")).json() as AuditBody;
    expect(issued.events.map((event: { type: string }) => event.type)).toEqual(["grant.claim.issued", "grant.claim.issued"]);
    const recent = await (await adminAudit(`since=${T0 + 1}`)).json() as AuditBody;
    expect(recent.events.map((event: { type: string }) => event.type)).toEqual(["network.password_changed"]);
  });

  it("rejects a Network owner session or no session with 401", async () => {
    for (const cookie of [await ownerCookie(database, networkA), ""]) {
      const response = await adminAudit("", cookie);
      expect(response.status).toBe(401);
      expect(await response.text()).toContain("admin_session_expired");
    }
  });

  it("never calls a backend and accepts no Member filter", async () => {
    const backend = stubBackend(["audit"], [memberEvent(1, T0 + 10)]);
    const body = await (await adminAudit()).json() as AuditBody;
    expect(body.events.some((event: { type: string }) => event.type.startsWith("member."))).toBe(false);
    for (const query of ["nodeId=a1b2c3d4e5", "type=member.approved", "cursor=n.n", "limit=201", "unknown=1"]) {
      const response = await adminAudit(query);
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("invalid_query");
    }
    expect(backend.fetchMock).not.toHaveBeenCalled();
  });

  it("accepts only GET", async () => {
    const response = await handleAdminAudit(
      new Request("https://console.test/api/admin/audit", {
        method: "POST",
        headers: { Cookie: await adminCookie(database) },
      }),
      env(database),
    );
    expect(response.status).toBe(405);
  });
});

describe("owner capabilities route", () => {
  it("reports the capabilities the owner's backend declares", async () => {
    stubBackend(["audit", "notYetKnown", "bad value", 7 as unknown as string]);
    const response = await handleNetworkCapabilities(
      get(`/api/network/${networkA}/capabilities`, await ownerCookie(database, networkA)),
      env(database),
      networkA,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ capabilities: ["audit", "notYetKnown"] });
  });

  it("reports no capabilities for a backend that predates the field", async () => {
    stubBackend(undefined);
    const response = await handleNetworkCapabilities(
      get(`/api/network/${networkA}/capabilities`, await ownerCookie(database, networkA)),
      env(database),
      networkA,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ capabilities: [] });
  });

  it("rejects an Admin session", async () => {
    const backend = stubBackend(["audit"]);
    const response = await handleNetworkCapabilities(
      get(`/api/network/${networkA}/capabilities`, await adminCookie(database)),
      env(database),
      networkA,
    );
    expect(response.status).toBe(401);
    expect(backend.fetchMock).not.toHaveBeenCalled();
  });
});
