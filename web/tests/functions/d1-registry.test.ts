import { webcrypto } from "node:crypto";
import { openRegistry } from "@server/pages/network-registry";
import {
  handleNetworkMembers,
  handleNetworkSession,
  handlePublicNetworks,
} from "@server/pages/multi-handlers";
import { authRateLimitAllowed } from "@server/pages/rate-limit";
import {
  createAdminSessionCookie,
  createNetworkSessionCookie,
} from "@server/pages/session";
import type { PagesEnv } from "@server/pages/types";
import { examplePolicy, seedActiveNetwork } from "./registry-fixtures";
import { SqliteD1 } from "./sqlite-d1";

const networkA = "aaaaaaaaaaaaaaaa";
const networkB = "bbbbbbbbbbbbbbbb";
const now = Date.now();
const SEALED = { keyVersion: 1, nonce: "nonce", ciphertext: "ciphertext" };

function env(database: SqliteD1): PagesEnv {
  return {
    SESSION_SECRET: "integration-session-secret",
    NETWORK_CONFIG_KEY_V1: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    NETWORKS_DB: database as unknown as D1Database,
    APP_ENV: "preview",
  };
}

/** A Registry whose clock and IDs the test controls: op-1, op-2, … at T0, T0 + 1, … */
function steppedRegistry(database: SqliteD1, start = 1_700_000_000_000) {
  let tick = 0;
  let id = 0;
  return openRegistry(env(database), {
    now: () => start + tick++,
    newId: () => `op-${++id}`,
  });
}

beforeEach(() => vi.stubGlobal("crypto", webcrypto));
afterEach(() => vi.unstubAllGlobals());

describe("Registry", () => {
  it("records one Registry Audit event per intent, with the role that caused it", async () => {
    const database = new SqliteD1();
    try {
      const registry = steppedRegistry(database);
      await registry.create({ networkId: networkA, publicRef: "A".repeat(22), privateLabel: "" });
      const pending = (await registry.byId(networkA))!;
      expect(await registry.relabel(networkA, pending.revision, "lab")).toBe(true);
      const labelled = (await registry.byId(networkA))!;
      expect(await registry.issueLink(labelled, { id: "claim-1", hash: "claim-hash", purpose: "claim", expiresAt: 1_800_000_000_000 })).toBe(true);
      expect(await registry.activate((await registry.byId(networkA))!, {
        binding: { sealed: SEALED, policy: examplePolicy(networkA) },
        passwordVerifier: "verifier-1",
      })).toBe(true);
      expect(await registry.changePassword((await registry.byId(networkA))!, "verifier-2")).toBe(true);
      expect(await registry.rotateBearer((await registry.byId(networkA))!, {
        sealed: { keyVersion: 1, nonce: "nonce-2", ciphertext: "ciphertext-2" },
        policy: examplePolicy(networkA),
      })).toBe(true);
      expect(await registry.issueLink((await registry.byId(networkA))!, { id: "reset-1", hash: "reset-hash", purpose: "reset", expiresAt: 1_800_000_000_000 })).toBe(true);
      expect(await registry.resetPassword((await registry.byId(networkA))!, "verifier-3")).toBe(true);
      expect(await registry.issueLink((await registry.byId(networkA))!, { id: "reset-2", hash: "reset-hash-2", purpose: "reset", expiresAt: 1_800_000_000_000 })).toBe(true);
      expect(await registry.revokeLink((await registry.byId(networkA))!, "reset-2")).toBe(true);
      expect(await registry.setStatus(networkA, (await registry.byId(networkA))!.revision, "disabled")).toBe(true);
      expect(await registry.remove((await registry.byId(networkA))!)).toBe(true);

      const events = await registry.audit({ actions: [
        "network.created", "network.label_updated", "grant.claim.issued", "grant.claim.consumed",
        "network.password_changed", "network.bearer_rotated", "grant.reset.issued", "grant.reset.consumed",
        "grant.revoked", "network.disabled", "network.deleted",
      ], limit: 50 });
      expect(events.map((event) => [event.action, event.actor]).reverse()).toEqual([
        ["network.created", "admin"],
        ["network.label_updated", "admin"],
        ["grant.claim.issued", "admin"],
        ["grant.claim.consumed", "owner"],
        ["network.password_changed", "owner"],
        ["network.bearer_rotated", "owner"],
        ["grant.reset.issued", "admin"],
        ["grant.reset.consumed", "owner"],
        ["grant.reset.issued", "admin"],
        ["grant.revoked", "admin"],
        ["network.disabled", "admin"],
        ["network.deleted", "admin"],
      ]);
      expect(new Set(events.map((event) => event.maskedNetworkId))).toEqual(new Set(["************aaaa"]));
      expect(events.map((event) => event.createdAt).reverse()).toEqual(
        Array.from({ length: 12 }, (_, index) => 1_700_000_000_000 + index),
      );
      const ofNetwork = await registry.audit({ publicRef: "A".repeat(22), actions: ["network.deleted"], limit: 5 });
      expect(ofNetwork).toHaveLength(1);
    } finally {
      database.close();
    }
  });

  it("writes the policy the backend reported and the sealed config on activation", async () => {
    const database = new SqliteD1();
    try {
      const registry = steppedRegistry(database);
      await registry.create({ networkId: networkA, publicRef: "A".repeat(22), privateLabel: "" });
      await registry.issueLink((await registry.byId(networkA))!, { id: "claim-1", hash: "claim-hash", purpose: "claim", expiresAt: 1_800_000_000_000 });
      await registry.activate((await registry.byId(networkA))!, {
        binding: { sealed: SEALED, policy: examplePolicy(networkA) },
        passwordVerifier: "verifier-1",
      });

      await expect(registry.byId(networkA)).resolves.toMatchObject({
        status: "active",
        configKeyVersion: 1,
        configNonce: "nonce",
        configCiphertext: "ciphertext",
        passwordVerifier: "verifier-1",
        controllerNodeId: "aaaaaaaaaa",
        managedSubnet: "192.0.2.0/24",
        usableIpFirst: "192.0.2.1",
        usableIpLast: "192.0.2.254",
        grantId: null,
        grantHash: null,
      });
      await expect(registry.bySetupLink("claim-hash")).resolves.toBeNull();
    } finally {
      database.close();
    }
  });

  it("consumes one Setup link at most once under concurrent attempts", async () => {
    const database = new SqliteD1();
    try {
      const registry = openRegistry(env(database));
      await registry.create({ networkId: networkA, publicRef: "A".repeat(22), privateLabel: "" });
      await registry.issueLink((await registry.byId(networkA))!, {
        id: crypto.randomUUID(),
        hash: "one-time-grant-hash",
        purpose: "claim",
        expiresAt: now + 60_000,
      });
      const granted = (await registry.bySetupLink("one-time-grant-hash"))!;
      const values = { binding: { sealed: SEALED, policy: examplePolicy(networkA) }, passwordVerifier: "verifier" };

      const outcomes = await Promise.all([
        registry.activate(granted, values),
        registry.activate(granted, values),
      ]);

      expect(outcomes.filter(Boolean)).toHaveLength(1);
      expect(database.scalar(
        "SELECT count(*) AS count FROM audit_events WHERE action = 'grant.claim.consumed'",
      )).toBe(1);
    } finally {
      database.close();
    }
  });

  it("rejects cross-network and administrator cookies at scoped member boundaries", async () => {
    const database = new SqliteD1();
    try {
      const first = await seedActiveNetwork(env(database), networkA);
      await seedActiveNetwork(env(database), networkB);
      const networkCookie = (await createNetworkSessionCookie(
        env(database),
        networkA,
        first.passwordVersion,
        now,
      )).split(";", 1)[0]!;
      const adminCookie = (await createAdminSessionCookie(env(database), now)).split(";", 1)[0]!;

      const crossNetwork = await handleNetworkMembers(new Request(
        `https://console.test/api/network/${networkB}/members`,
        { headers: { Cookie: networkCookie } },
      ), env(database), networkB);
      const adminAtMembers = await handleNetworkMembers(new Request(
        `https://console.test/api/network/${networkA}/members`,
        { headers: { Cookie: adminCookie } },
      ), env(database), networkA);

      expect(crossNetwork.status).toBe(401);
      expect(adminAtMembers.status).toBe(401);
    } finally {
      database.close();
    }
  });

  it("disabling a network clears Setup links and invalidates its existing session", async () => {
    const database = new SqliteD1();
    try {
      const registry = openRegistry(env(database));
      const active = await seedActiveNetwork(env(database), networkA);
      await registry.issueLink(active, {
        id: crypto.randomUUID(),
        hash: "reset-grant-hash",
        purpose: "reset",
        expiresAt: now + 60_000,
      });
      const withGrant = (await registry.byId(networkA))!;
      const cookie = (await createNetworkSessionCookie(
        env(database),
        networkA,
        withGrant.passwordVersion,
        now,
      )).split(";", 1)[0]!;

      await registry.setStatus(networkA, withGrant.revision, "disabled");
      const disabled = (await registry.byId(networkA))!;
      const response = await handleNetworkSession(new Request(
        `https://console.test/api/network/${networkA}/session`,
        { headers: { Cookie: cookie } },
      ), env(database), networkA);

      expect(disabled.status).toBe("disabled");
      expect(disabled.grantHash).toBeNull();
      await expect(response.json()).resolves.toMatchObject({ authenticated: false, context: null });
    } finally {
      database.close();
    }
  });

  it("keeps mutation and audit atomic and does not audit a stale delete", async () => {
    const database = new SqliteD1();
    try {
      const registry = openRegistry(env(database));
      await registry.create({ networkId: networkA, publicRef: "A".repeat(22), privateLabel: "" });
      const created = (await registry.byId(networkA))!;
      await registry.relabel(networkA, created.revision, "new");
      expect(await registry.remove(created)).toBe(false);
      expect(database.scalar(
        "SELECT count(*) AS count FROM audit_events WHERE action = 'network.deleted'",
      )).toBe(0);

      const current = (await registry.byId(networkA))!;
      database.database.exec(`CREATE TRIGGER fail_label_audit
        BEFORE INSERT ON audit_events
        WHEN NEW.action = 'network.label_updated'
        BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
      await expect(registry.relabel(networkA, current.revision, "must-roll-back")).rejects.toThrow();
      await expect(registry.byId(networkA)).resolves.toMatchObject({
        privateLabel: "new",
        revision: current.revision,
      });
    } finally {
      database.close();
    }
  });

  it("refuses owner credential changes on a stale revision or an inactive Network", async () => {
    const database = new SqliteD1();
    try {
      const registry = openRegistry(env(database));
      const active = await seedActiveNetwork(env(database), networkA);
      expect(await registry.changePassword(active, "verifier-2")).toBe(true);
      expect(await registry.changePassword(active, "verifier-3")).toBe(false);
      const current = (await registry.byId(networkA))!;
      await registry.setStatus(networkA, current.revision, "disabled");
      expect(await registry.rotateBearer(current, { sealed: SEALED, policy: examplePolicy(networkA) })).toBe(false);
      await expect(registry.byId(networkA)).resolves.toMatchObject({ passwordVerifier: "verifier-2" });
    } finally {
      database.close();
    }
  });

  it("returns only aliases and masked IDs from the anonymous directory", async () => {
    const database = new SqliteD1();
    try {
      await seedActiveNetwork(env(database), networkA);
      const response = await handlePublicNetworks(
        new Request("https://console.test/api/public/networks"),
        env(database),
      );
      const body = await response.text();

      expect(response.status).toBe(200);
      expect(body).toContain("************aaaa");
      expect(body).not.toContain(networkA);
      expect(body).not.toContain("ciphertext");
    } finally {
      database.close();
    }
  });

  it("atomically limits expensive authentication without storing the source address", async () => {
    const database = new SqliteD1();
    try {
      const request = new Request("https://console.test/api/admin/session", {
        headers: { "CF-Connecting-IP": "192.0.2.25" },
      });
      const attempts = [];
      for (let index = 0; index < 11; index += 1) {
        attempts.push(await authRateLimitAllowed(request, env(database), "admin-login", now));
      }

      expect(attempts.slice(0, 10).every(Boolean)).toBe(true);
      expect(attempts[10]).toBe(false);
      expect(await authRateLimitAllowed(request, env(database), "admin-login", now + 60_000)).toBe(true);
      const stored = database.database.prepare(
        "SELECT bucket_key FROM auth_rate_limits",
      ).get() as { bucket_key: string };
      expect(stored.bucket_key).not.toContain("192.0.2.25");
    } finally {
      database.close();
    }
  });
});
