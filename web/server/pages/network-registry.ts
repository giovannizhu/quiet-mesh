// The Registry (see GLOSSARY.md): Networks, their lifecycle state and connection settings,
// Setup links, the Admin's stored credentials and the Registry Audit events. Every write is
// named for what it does and commits its state change and its Audit event in one atomic
// batch; a write that loses a revision race changes nothing and records nothing.
import type { AuditActor, GrantPurpose, NetworkPolicy, NetworkRecord, PagesEnv } from "./types";

interface NetworkRow {
  network_id: string;
  public_ref: string;
  status: NetworkRecord["status"];
  private_label: string;
  config_key_version: number | null;
  config_nonce: string | null;
  config_ciphertext: string | null;
  password_verifier: string | null;
  password_version: number;
  revision: number;
  controller_node_id: string | null;
  managed_subnet: string | null;
  usable_ip_first: string | null;
  usable_ip_last: string | null;
  grant_id: string | null;
  grant_hash: string | null;
  grant_purpose: GrantPurpose | null;
  grant_expires_at: number | null;
  grant_proposed_origin: string | null;
  last_operation_id: string | null;
}

function map(row: NetworkRow): NetworkRecord {
  return {
    networkId: row.network_id,
    publicRef: row.public_ref,
    status: row.status,
    privateLabel: row.private_label,
    configKeyVersion: row.config_key_version,
    configNonce: row.config_nonce,
    configCiphertext: row.config_ciphertext,
    passwordVerifier: row.password_verifier,
    passwordVersion: row.password_version,
    revision: row.revision,
    controllerNodeId: row.controller_node_id,
    managedSubnet: row.managed_subnet,
    usableIpFirst: row.usable_ip_first,
    usableIpLast: row.usable_ip_last,
    grantId: row.grant_id,
    grantHash: row.grant_hash,
    grantPurpose: row.grant_purpose,
    grantExpiresAt: row.grant_expires_at,
    grantProposedOrigin: row.grant_proposed_origin,
    lastOperationId: row.last_operation_id,
  };
}

function auditRef(networkId: string): string {
  return `${"*".repeat(12)}${networkId.slice(-4)}`;
}

const SELECT_COLUMNS = `network_id, public_ref, status, private_label, config_key_version, config_nonce,
  config_ciphertext, password_verifier, password_version, revision, controller_node_id, managed_subnet,
  usable_ip_first, usable_ip_last, grant_id, grant_hash, grant_purpose, grant_expires_at,
  grant_proposed_origin, last_operation_id`;

const CLEAR_GRANT = `grant_id = NULL, grant_hash = NULL, grant_purpose = NULL, grant_expires_at = NULL,
  grant_proposed_origin = NULL`;

/**
 * Which backend a Network is bound to: its upstream config, sealed for the Registry (or the
 * Docker deployment's local-backend marker), and what that backend reported for the Network
 * in `GET /v1/network`.
 */
export interface NetworkBinding {
  sealed: { keyVersion: number; nonce: string; ciphertext: string };
  policy: Pick<NetworkPolicy, "controllerNodeId" | "managedSubnet" | "usableIpRange">;
}

const BINDING_COLUMNS = `config_key_version = ?, config_nonce = ?, config_ciphertext = ?, controller_node_id = ?,
  managed_subnet = ?, usable_ip_first = ?, usable_ip_last = ?`;

function bindingValues({ sealed, policy }: NetworkBinding): unknown[] {
  return [
    sealed.keyVersion,
    sealed.nonce,
    sealed.ciphertext,
    policy.controllerNodeId,
    policy.managedSubnet,
    policy.usableIpRange.first,
    policy.usableIpRange.last,
  ];
}

/** A Setup link as the Registry keeps it: the token only as its hash. */
export interface SetupLinkRecord {
  id: string;
  hash: string;
  purpose: GrantPurpose;
  expiresAt: number;
}

/** A Registry Audit event as stored: no Network ID beyond the masked ref, no secrets. */
export interface RegistryAuditRow {
  id: string;
  action: string;
  createdAt: number;
  maskedNetworkId: string | null;
  /** The Network's current private label; null once it is deleted, unlabeled, or the row is unscoped. */
  privateLabel: string | null;
  /** Who made the change, derived from the recorded `actor_role` (see `registryActor`). */
  actor: AuditActor | null;
}

/** The Registry events a Network owner causes by using a Setup link. */
const OWNER_SETUP_ACTIONS = new Set(["grant.claim.consumed", "grant.reset.consumed", "grant.rebind.consumed"]);

/**
 * The one mapping from a Registry event's recorded `actor_role` to its public actor. The
 * `setup` role covers both a Network owner's Setup link and the Admin Setup link, so the
 * event type decides; a role that matches neither names nobody.
 */
export function registryActor(actorRole: string, action: string): AuditActor | null {
  switch (actorRole) {
    case "admin": return "admin";
    case "network": return "owner";
    case "system": return "system";
    case "setup":
      if (OWNER_SETUP_ACTIONS.has(action)) return "owner";
      return action === "admin_setup_completed" ? "admin" : null;
    default: return null;
  }
}

export interface RegistryAuditFilter {
  /** Only this Network's events (by Public ref); omitted for the Admin's all-Networks view. */
  publicRef?: string;
  actions: readonly string[];
  since?: number;
  until?: number;
  /** Keyset position: only events strictly older than this one. */
  before?: { createdAt: number; id: string };
  limit: number;
}

/** What a Registry write needs from the world; tests pass their own. */
export interface RegistryDeps {
  now?: () => number;
  newId?: () => string;
}

export interface Registry {
  byId(networkId: string): Promise<NetworkRecord | null>;
  byPublicRef(publicRef: string): Promise<NetworkRecord | null>;
  /** The Network holding the Setup link with this token hash, live or expired. */
  bySetupLink(hash: string): Promise<NetworkRecord | null>;
  /** Active Networks for the anonymous directory, oldest first. */
  publicNetworks(): Promise<Array<{ publicRef: string; networkId: string }>>;
  adminNetworks(): Promise<Array<NetworkRecord & { createdAt: number; updatedAt: number }>>;
  /** Registry Audit events, newest first, ordered by (created_at, id) so keyset pages are stable. */
  audit(filter: RegistryAuditFilter): Promise<RegistryAuditRow[]>;

  /** Admin: a new Network awaiting its claim. Throws on a duplicate Network ID or Public ref. */
  create(input: { networkId: string; publicRef: string; privateLabel: string }): Promise<void>;
  /** Admin: the private label; false on a stale revision. */
  relabel(networkId: string, revision: number, privateLabel: string): Promise<boolean>;
  /** Admin: enable or disable. Either way existing owner sessions and Setup links stop working. */
  setStatus(networkId: string, revision: number, status: "active" | "disabled"): Promise<boolean>;
  /** Admin: a Setup link, replacing any earlier one for the Network. */
  issueLink(record: NetworkRecord, link: SetupLinkRecord): Promise<boolean>;
  revokeLink(record: NetworkRecord, linkId: string): Promise<boolean>;
  /** Admin: deletes the Network; its Audit events stay. */
  remove(record: NetworkRecord): Promise<boolean>;
  /** Owner: consumes a live claim or rebind link and binds the Network to its backend. */
  activate(record: NetworkRecord, values: { binding: NetworkBinding; passwordVerifier: string }): Promise<boolean>;
  /** Owner: consumes a live reset link with a new password. */
  resetPassword(record: NetworkRecord, passwordVerifier: string): Promise<boolean>;
  /** Owner of an active Network: a new password; existing sessions stop working. */
  changePassword(record: NetworkRecord, passwordVerifier: string): Promise<boolean>;
  /** Owner of an active Network: the same backend with a new bearer. */
  rotateBearer(record: NetworkRecord, binding: NetworkBinding): Promise<boolean>;

  /** The Admin password verifier chosen through the Admin Setup link, if any. */
  adminVerifier(): Promise<string | null>;
  /** A new Admin Setup link; false once the Admin password is chosen. */
  issueAdminSetup(hash: string, expiresAt: number): Promise<boolean>;
  /** Consumes a live Admin Setup link and stores the chosen verifier; false when unusable. */
  completeAdminSetup(hash: string, passwordVerifier: string): Promise<boolean>;
}

type ActorRole = "admin" | "network" | "setup" | "system";

/** A piece of SQL and the values for its placeholders. */
interface SqlFragment {
  sql: string;
  values: unknown[];
}

/**
 * Where an Audit event's Network comes from, which also decides whether it is written:
 * - `written`: the Network row this operation just wrote (none if the write lost a race);
 * - `revision`: the Network row at this revision, read before it is deleted;
 * - `new`: a Network created in the same batch;
 * - `none`: no Network, written only when `when` holds.
 */
type AuditSubject =
  | { kind: "written"; networkId: string }
  | { kind: "revision"; networkId: string; revision: number }
  | { kind: "new"; networkId: string; publicRef: string }
  | { kind: "none"; when: string; values: unknown[] };

export function openRegistry(env: PagesEnv, deps: RegistryDeps = {}): Registry {
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? (() => crypto.randomUUID());

  function db(): D1Database {
    if (!env.NETWORKS_DB) throw new Error("network_registry_unavailable");
    return env.NETWORKS_DB;
  }

  async function selectOne(column: string, value: string): Promise<NetworkRecord | null> {
    const row = await db().prepare(`SELECT ${SELECT_COLUMNS} FROM networks WHERE ${column} = ?`)
      .bind(value).first<NetworkRow>();
    return row ? map(row) : null;
  }

  /** The one Audit event INSERT. */
  function auditEvent(
    role: ActorRole,
    action: string,
    operationId: string,
    at: number,
    subject: AuditSubject,
  ): D1PreparedStatement {
    const networkRef = subject.kind === "none" ? null : auditRef(subject.networkId);
    const head = [newId(), networkRef, role, action, operationId, at];
    const insert = `INSERT INTO audit_events (
      id, network_ref, actor_role, action, operation_id, metadata_json, created_at, public_ref
    ) SELECT ?, ?, ?, ?, ?, '{}', ?,`;
    switch (subject.kind) {
      case "written":
        return db().prepare(`${insert} public_ref FROM networks WHERE network_id = ? AND last_operation_id = ?`)
          .bind(...head, subject.networkId, operationId);
      case "revision":
        return db().prepare(`${insert} public_ref FROM networks WHERE network_id = ? AND revision = ?`)
          .bind(...head, subject.networkId, subject.revision);
      case "new":
        return db().prepare(`${insert} ?`).bind(...head, subject.publicRef);
      case "none":
        return db().prepare(`${insert} NULL WHERE ${subject.when}`).bind(...head, ...subject.values);
    }
  }

  /** Runs the batch; true only when every statement changed exactly one row. */
  async function committed(statements: D1PreparedStatement[]): Promise<boolean> {
    const results = await db().batch(statements);
    return results.length === statements.length && results.every((result) => result?.meta.changes === 1);
  }

  /**
   * A conditional update of one Network row and its Audit event. `sets` and `where` are SQL
   * fragments with their values (`where` may depend on the write's time); the update also
   * bumps the revision and stamps the operation.
   */
  function audited(
    networkId: string,
    role: ActorRole,
    action: string,
    sets: SqlFragment,
    where: SqlFragment | ((at: number) => SqlFragment),
  ): Promise<boolean> {
    const operationId = newId();
    const at = now();
    const condition = typeof where === "function" ? where(at) : where;
    const update = db().prepare(`UPDATE networks SET ${sets.sql},
      revision = revision + 1, last_operation_id = ?, updated_at = ?
      WHERE network_id = ? AND ${condition.sql}`)
      .bind(...sets.values, operationId, at, networkId, ...condition.values);
    return committed([update, auditEvent(role, action, operationId, at, { kind: "written", networkId })]);
  }

  function atRevision(revision: number): SqlFragment {
    return { sql: "revision = ?", values: [revision] };
  }

  /** The record's Setup link, still unexpired when the write happens. */
  function liveLink(record: NetworkRecord) {
    return (at: number): SqlFragment => ({
      sql: "revision = ? AND grant_hash = ? AND grant_expires_at >= ?",
      values: [record.revision, record.grantHash, at],
    });
  }

  function stillActive(record: NetworkRecord): SqlFragment {
    return { sql: "revision = ? AND status = 'active'", values: [record.revision] };
  }

  return {
    byId: (networkId) => selectOne("network_id", networkId),
    byPublicRef: (publicRef) => selectOne("public_ref", publicRef),
    bySetupLink: (hash) => selectOne("grant_hash", hash),

    async publicNetworks() {
      const result = await db().prepare(
        "SELECT public_ref, network_id FROM networks WHERE status = 'active' ORDER BY created_at, network_id",
      ).all<{ public_ref: string; network_id: string }>();
      return result.results.map((row) => ({ publicRef: row.public_ref, networkId: row.network_id }));
    },

    async adminNetworks() {
      const result = await db().prepare(
        `SELECT ${SELECT_COLUMNS}, created_at, updated_at FROM networks ORDER BY created_at, network_id`,
      ).all<NetworkRow & { created_at: number; updated_at: number }>();
      return result.results.map((row) => ({ ...map(row), createdAt: row.created_at, updatedAt: row.updated_at }));
    },

    async audit(filter) {
      if (filter.actions.length === 0) return [];
      const clauses = [`a.action IN (${filter.actions.map(() => "?").join(", ")})`];
      const values: unknown[] = [...filter.actions];
      if (filter.publicRef !== undefined) {
        clauses.push("a.public_ref = ?");
        values.push(filter.publicRef);
      }
      if (filter.since !== undefined) {
        clauses.push("a.created_at >= ?");
        values.push(filter.since);
      }
      if (filter.until !== undefined) {
        clauses.push("a.created_at < ?");
        values.push(filter.until);
      }
      if (filter.before) {
        clauses.push("(a.created_at < ? OR (a.created_at = ? AND a.id < ?))");
        values.push(filter.before.createdAt, filter.before.createdAt, filter.before.id);
      }
      values.push(filter.limit);
      const result = await db().prepare(`SELECT a.id, a.action, a.created_at, a.network_ref, a.actor_role, n.private_label
        FROM audit_events a LEFT JOIN networks n ON n.public_ref = a.public_ref
        WHERE ${clauses.join(" AND ")}
        ORDER BY a.created_at DESC, a.id DESC LIMIT ?`).bind(...values).all<{
        id: string;
        action: string;
        created_at: number;
        network_ref: string | null;
        actor_role: string;
        private_label: string | null;
      }>();
      return result.results.map((row) => ({
        id: row.id,
        action: row.action,
        createdAt: row.created_at,
        maskedNetworkId: row.network_ref,
        privateLabel: row.private_label || null,
        actor: registryActor(row.actor_role, row.action),
      }));
    },

    async create({ networkId, publicRef, privateLabel }) {
      const operationId = newId();
      const at = now();
      await db().batch([
        db().prepare(`INSERT INTO networks (
          network_id, public_ref, status, private_label, last_operation_id, created_at, updated_at
        ) VALUES (?, ?, 'pending_claim', ?, ?, ?, ?)`)
          .bind(networkId, publicRef, privateLabel, operationId, at, at),
        auditEvent("admin", "network.created", operationId, at, { kind: "new", networkId, publicRef }),
      ]);
    },

    relabel: (networkId, revision, privateLabel) => audited(
      networkId,
      "admin",
      "network.label_updated",
      { sql: "private_label = ?", values: [privateLabel] },
      atRevision(revision),
    ),

    setStatus: (networkId, revision, status) => audited(
      networkId,
      "admin",
      `network.${status}`,
      { sql: `status = ?, password_version = password_version + 1, ${CLEAR_GRANT}`, values: [status] },
      atRevision(revision),
    ),

    issueLink: (record, link) => audited(
      record.networkId,
      "admin",
      `grant.${link.purpose}.issued`,
      {
        sql: "grant_id = ?, grant_hash = ?, grant_purpose = ?, grant_expires_at = ?, grant_proposed_origin = NULL",
        values: [link.id, link.hash, link.purpose, link.expiresAt],
      },
      atRevision(record.revision),
    ),

    revokeLink: (record, linkId) => audited(
      record.networkId,
      "admin",
      "grant.revoked",
      { sql: CLEAR_GRANT, values: [] },
      { sql: "revision = ? AND grant_id = ?", values: [record.revision, linkId] },
    ),

    async remove(record) {
      const operationId = newId();
      const at = now();
      // The event is written first, from the row as it is at this revision, and the delete
      // happens only if that event exists: a stale delete records nothing.
      return committed([
        auditEvent("admin", "network.deleted", operationId, at, {
          kind: "revision",
          networkId: record.networkId,
          revision: record.revision,
        }),
        db().prepare(`DELETE FROM networks
          WHERE network_id = ? AND revision = ?
          AND EXISTS (SELECT 1 FROM audit_events WHERE operation_id = ?)`)
          .bind(record.networkId, record.revision, operationId),
      ]);
    },

    activate: (record, { binding, passwordVerifier }) => audited(
      record.networkId,
      "setup",
      `grant.${record.grantPurpose}.consumed`,
      {
        sql: `status = 'active', ${BINDING_COLUMNS},
          password_verifier = ?, password_version = password_version + 1, ${CLEAR_GRANT}`,
        values: [...bindingValues(binding), passwordVerifier],
      },
      liveLink(record),
    ),

    resetPassword: (record, passwordVerifier) => audited(
      record.networkId,
      "setup",
      "grant.reset.consumed",
      {
        sql: `password_verifier = ?, password_version = password_version + 1, ${CLEAR_GRANT}`,
        values: [passwordVerifier],
      },
      liveLink(record),
    ),

    changePassword: (record, passwordVerifier) => audited(
      record.networkId,
      "network",
      "network.password_changed",
      { sql: "password_verifier = ?, password_version = password_version + 1", values: [passwordVerifier] },
      stillActive(record),
    ),

    rotateBearer: (record, binding) => audited(
      record.networkId,
      "network",
      "network.bearer_rotated",
      { sql: BINDING_COLUMNS, values: bindingValues(binding) },
      stillActive(record),
    ),

    async adminVerifier() {
      const row = await db().prepare("SELECT password_verifier FROM admin_credentials WHERE id = 1")
        .first<{ password_verifier: string | null }>();
      return row?.password_verifier ?? null;
    },

    async issueAdminSetup(hash, expiresAt) {
      const at = now();
      const [issued] = await db().batch([
        db().prepare(`INSERT INTO admin_credentials (id, password_verifier, setup_hash, setup_expires_at, updated_at)
          VALUES (1, NULL, ?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET setup_hash = excluded.setup_hash,
            setup_expires_at = excluded.setup_expires_at, updated_at = excluded.updated_at
          WHERE admin_credentials.password_verifier IS NULL`)
          .bind(hash, expiresAt, at),
        auditEvent("system", "admin_setup_link_issued", newId(), at, {
          kind: "none",
          when: "EXISTS (SELECT 1 FROM admin_credentials WHERE id = 1 AND password_verifier IS NULL)",
          values: [],
        }),
      ]);
      return issued?.meta.changes === 1;
    },

    async completeAdminSetup(hash, passwordVerifier) {
      const at = now();
      const [consumed] = await db().batch([
        db().prepare(`UPDATE admin_credentials
          SET password_verifier = ?, setup_hash = NULL, setup_expires_at = NULL, updated_at = ?
          WHERE id = 1 AND password_verifier IS NULL AND setup_hash = ? AND setup_expires_at >= ?`)
          .bind(passwordVerifier, at, hash, at),
        auditEvent("setup", "admin_setup_completed", newId(), at, {
          kind: "none",
          when: "EXISTS (SELECT 1 FROM admin_credentials WHERE id = 1 AND password_verifier = ? AND updated_at = ?)",
          values: [passwordVerifier, at],
        }),
      ]);
      return consumed?.meta.changes === 1;
    },
  };
}
