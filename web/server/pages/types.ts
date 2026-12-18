export interface PagesEnv {
  ADMIN_PASSWORD_HASH?: string;
  SESSION_SECRET: string;
  SESSION_TTL_SECONDS?: string;
  NETWORK_CONFIG_KEY_V1?: string;
  NETWORK_CONFIG_KEY_V2?: string;
  NETWORK_CONFIG_WRITE_VERSION?: string;
  APP_ENV?: "production" | "preview";
  UPSTREAM_HOST_SUFFIXES?: string;
  /** "true" or "false"; unset means off in the Docker deployment and on in the Cloudflare deployment. */
  PUBLIC_DIRECTORY?: string;
  /** "true" drops the `__Host-` prefix and `Secure` from session cookies (Docker deployment only). */
  INSECURE_HTTP?: string;
  NETWORKS_DB?: D1Database;
  ASSETS?: Fetcher;
  /**
   * Docker deployment only (ADR-0003): the co-located backend that serves every Network on
   * the Controller. Set by the container's server at start, never by configuration. When
   * present, Networks are discovered from it and no per-Network upstream is stored.
   */
  LOCAL_BACKEND?: NetworkConfig;
}

export interface SessionPayload {
  v: 1;
  iat: number;
  exp: number;
}

export interface RoleSessionPayload extends SessionPayload {
  role: "admin" | "network";
  networkId?: string;
  passwordVersion?: number;
}

export type NetworkStatus = "pending_claim" | "active" | "disabled";
export type GrantPurpose = "claim" | "reset" | "rebind";

/** The optional backend features the BFF gates routes on (api/api-contract.md). */
export type Capability = "audit" | "memberTelemetry" | "networkConfig" | "notifications" | "peers";

/**
 * Who made an Audit event's change: a role, not a person (a Network has one shared owner
 * password, a deployment one Admin). `system` is the backend's own poller.
 */
export const AUDIT_ACTORS = ["owner", "admin", "system"] as const;
export type AuditActor = (typeof AUDIT_ACTORS)[number];

export interface NetworkPolicy {
  apiVersion: 1;
  networkId: string;
  controllerNodeId: string;
  managedSubnet: string;
  usableIpRange: { first: string; last: string };
  /** Optional features the backend declares; empty for a backend that predates the field. */
  capabilities: string[];
  requestId?: string;
}

export interface NetworkRecord {
  networkId: string;
  publicRef: string;
  status: NetworkStatus;
  privateLabel: string;
  configKeyVersion: number | null;
  configNonce: string | null;
  configCiphertext: string | null;
  passwordVerifier: string | null;
  passwordVersion: number;
  revision: number;
  controllerNodeId: string | null;
  managedSubnet: string | null;
  usableIpFirst: string | null;
  usableIpLast: string | null;
  grantId: string | null;
  grantHash: string | null;
  grantPurpose: GrantPurpose | null;
  grantExpiresAt: number | null;
  grantProposedOrigin: string | null;
  lastOperationId: string | null;
}

export interface NetworkConfig {
  upstreamOrigin: string;
  bffBearer: string;
}
