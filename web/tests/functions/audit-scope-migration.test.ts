import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteD1 } from "@server/docker/sqlite-d1";
import { openRegistry } from "@server/pages/network-registry";
import type { PagesEnv } from "@server/pages/types";

const MIGRATIONS = path.resolve("migrations");
const SCOPE_MIGRATION = "0005_audit_public_ref.sql";
const OWNER_ACTIONS = ["network.password_changed", "grant.claim.consumed"];

let directory: string;
let database: SqliteD1;

function env(): PagesEnv {
  return { SESSION_SECRET: "unused", NETWORKS_DB: database as unknown as D1Database };
}

function network(networkId: string, publicRef: string, createdAt: number): void {
  database.database.prepare(`INSERT INTO networks (network_id, public_ref, status, created_at, updated_at)
    VALUES (?, ?, 'pending_claim', ?, ?)`).run(networkId, publicRef, createdAt, createdAt);
}

/** An Audit event written the way the code before the scope migration wrote it. */
function legacyEvent(networkId: string, action: string, createdAt: number): void {
  database.database.prepare(`INSERT INTO audit_events (id, network_ref, actor_role, action, operation_id, created_at)
    VALUES (?, ?, 'network', ?, ?, ?)`)
    .run(crypto.randomUUID(), `${"*".repeat(12)}${networkId.slice(-4)}`, action, crypto.randomUUID(), createdAt);
}

async function ownerEvents(publicRef: string): Promise<string[]> {
  const rows = await openRegistry(env()).audit({ publicRef, actions: OWNER_ACTIONS, limit: 50 });
  return rows.map((row) => `${row.action}@${row.createdAt}`);
}

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "quiet-mesh-migrations-"));
  for (const name of readdirSync(MIGRATIONS)) {
    if (name.endsWith(".sql") && name < SCOPE_MIGRATION) copyFileSync(path.join(MIGRATIONS, name), path.join(directory, name));
  }
  database = new SqliteD1();
  database.applyMigrations(directory);
});

afterEach(() => {
  database.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("Registry audit scope migration", () => {
  it("attributes existing events only to a Network it can identify unambiguously", async () => {
    network("deadbeef00000001", "UniqueRef0123456789abc", 100);
    legacyEvent("deadbeef00000001", "network.password_changed", 150);
    legacyEvent("deadbeef00000001", "network.password_changed", 50); // older than the registration

    // Two registered Networks share the masked ref "************0002".
    network("deadbeef00000002", "SharedRefA123456789abc", 100);
    network("c0ffee0000000002", "SharedRefB123456789abc", 100);
    legacyEvent("deadbeef00000002", "network.password_changed", 150);

    // A Network with this masked ref was deleted, then another one was registered.
    legacyEvent("deadbeef00000003", "network.deleted", 120);
    network("c0ffee0000000003", "ReusedRef0123456789abc", 130);
    legacyEvent("c0ffee0000000003", "network.password_changed", 150);

    copyFileSync(path.join(MIGRATIONS, SCOPE_MIGRATION), path.join(directory, SCOPE_MIGRATION));
    expect(database.applyMigrations(directory)).toEqual([SCOPE_MIGRATION]);

    expect(await ownerEvents("UniqueRef0123456789abc")).toEqual(["network.password_changed@150"]);
    expect(await ownerEvents("SharedRefA123456789abc")).toEqual([]);
    expect(await ownerEvents("SharedRefB123456789abc")).toEqual([]);
    expect(await ownerEvents("ReusedRef0123456789abc")).toEqual([]);
    // Unscoped rows stay in the Admin's view.
    const all = await openRegistry(env()).audit({ actions: ["network.password_changed", "network.deleted"], limit: 50 });
    expect(all).toHaveLength(5);
  });
});
