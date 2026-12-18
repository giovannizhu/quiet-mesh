// Configuration of the Docker deployment's server (ADR-0003), read from the environment.
import { isIP } from "node:net";
import path from "node:path";

export type Environment = Record<string, string | undefined>;

export interface DockerConfig {
  listenHost: string;
  port: number;
  /** Loopback port of the co-located backend; configurable because the container shares the host network. */
  backendPort: number;
  dataDir: string;
  /** The Registry (the D1 schema, in SQLite) lives on the data volume. */
  registryPath: string;
  /**
   * Reserved for the backend's own state database (ticket 03), on the same data volume.
   * Pass it to the backend in `backendEnvironment` once the backend reads a state path.
   */
  /** The backend's own state directory (audit store, ADR 0002), next to the Registry on the data volume. */
  backendStateDir: string;
  /** Controller local API, as the backend sees it. */
  ztHost: string;
  /** The Controller's authtoken.secret, mounted read-only into the container. */
  ztTokenFile: string;
  /** External origin (for example behind a TLS proxy); null uses the request's Host. */
  publicUrl: string | null;
  /** SESSION_SECRET; null means generate one on first start and keep it on the data volume. */
  sessionSecret: string | null;
  /** ADMIN_PASSWORD_HASH; null means the Admin is set up through a one-time Admin Setup link. */
  adminPasswordHash: string | null;
  /** PUBLIC_DIRECTORY: the anonymous Network directory, off unless set to true. */
  publicDirectory: boolean;
  /** INSECURE_HTTP: session cookies usable over plain HTTP, with a warning on every page. */
  insecureHttp: boolean;
  /**
   * TRUSTED_PROXIES: reverse proxies whose X-Forwarded-For names the client for the rate
   * limiter. Empty (the default) keys on the socket peer.
   */
  trustedProxies: string[];
  sessionTtlSeconds: string | undefined;
  assetsDir: string;
  migrationsDir: string;
  backendScript: string;
  python: string;
}

/** Backend tuning settings the container passes through unchanged. */
const BACKEND_PASSTHROUGH = [
  "ONLINE_WINDOW_MS",
  "PEER_CACHE_MS",
  "CLOCK_SKEW_TOLERANCE_MS",
  "UPSTREAM_TIMEOUT_SECONDS",
  "CLIENT_TIMEOUT_SECONDS",
  "POLL_INTERVAL_SECONDS",
  "NOTIFY_COOLDOWN_SECONDS",
  "NOTIFY_ALLOW_PRIVATE_TARGETS",
];
/** Process settings every child process of the server inherits. */
export const PROCESS_PASSTHROUGH = ["PATH", "LANG", "LC_ALL", "TZ", "PYTHONDONTWRITEBYTECODE"];

const VERIFIER = /^pbkdf2-sha256\$v=1\$i=100000\$[A-Za-z0-9_-]{22,}\$[A-Za-z0-9_-]{43}$/u;

function value(env: Environment, name: string, fallback: string): string {
  const raw = env[name]?.trim();
  return raw ? raw : fallback;
}

function port(env: Environment, name: string, fallback: number): number {
  const raw = value(env, name, String(fallback));
  const parsed = Number(raw);
  if (!/^\d+$/u.test(raw) || parsed < 1 || parsed > 65535) throw new Error(`${name} must be a TCP port number`);
  return parsed;
}

function bool(env: Environment, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`${name} must be true or false`);
}

function publicUrl(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("PUBLIC_URL must be an http(s) origin such as https://mesh.example.com");
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new Error("PUBLIC_URL must be an http(s) origin such as https://mesh.example.com");
  }
  return url.origin;
}

/** IPv4-mapped IPv6 (`::ffff:192.0.2.1`, as a dual-stack socket reports it) compares as IPv4. */
function canonicalAddress(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/iu.exec(address);
  return (mapped ? mapped[1]! : address).toLowerCase();
}

function trustedProxies(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  const entries = raw.split(",").map((entry) => entry.trim());
  if (entries.some((entry) => isIP(entry) === 0)) {
    throw new Error("TRUSTED_PROXIES must be comma-separated IP addresses, such as 127.0.0.1,::1");
  }
  return entries;
}

/**
 * The client address the rate limiter keys on. Only when the socket peer is a trusted proxy:
 * the right-most X-Forwarded-For entry that is not itself a trusted proxy (entries to its
 * left were written by the client and may be forged). Anything else: the socket peer.
 */
export function clientAddress(
  proxies: readonly string[],
  peer: string | undefined,
  forwardedFor: string | string[] | undefined,
): string {
  const socketAddress = peer ?? "unknown";
  const trusted = new Set(proxies.map(canonicalAddress));
  if (!peer || !trusted.has(canonicalAddress(peer)) || forwardedFor === undefined) return socketAddress;
  const hops = (Array.isArray(forwardedFor) ? forwardedFor.join(",") : forwardedFor)
    .split(",")
    .map((entry) => entry.trim())
    .reverse();
  for (const hop of hops) {
    if (isIP(hop) === 0) return socketAddress;
    if (!trusted.has(canonicalAddress(hop))) return canonicalAddress(hop);
  }
  return socketAddress;
}

export function dockerConfigFromEnv(env: Environment): DockerConfig {
  const sessionSecret = env.SESSION_SECRET?.trim() || null;
  if (sessionSecret !== null && sessionSecret.length < 32) {
    throw new Error("SESSION_SECRET must be at least 32 random characters, or unset to generate one");
  }
  const adminPasswordHash = env.ADMIN_PASSWORD_HASH?.trim() || null;
  if (adminPasswordHash !== null && !VERIFIER.test(adminPasswordHash)) {
    throw new Error("ADMIN_PASSWORD_HASH must be a verifier from `docker run --rm -i <image> hash-password`, or unset");
  }
  const listenPort = port(env, "PORT", 8380);
  const backendPort = port(env, "BACKEND_PORT", 8381);
  if (backendPort === listenPort) throw new Error("BACKEND_PORT must differ from PORT");
  const dataDir = path.resolve(value(env, "DATA_DIR", "/data"));
  const appDir = path.resolve(value(env, "APP_DIR", "/app"));
  return {
    listenHost: value(env, "LISTEN_HOST", "127.0.0.1"),
    port: listenPort,
    backendPort,
    dataDir,
    registryPath: path.join(dataDir, "registry.sqlite"),
    backendStateDir: path.join(dataDir, "backend"),
    ztHost: value(env, "ZT_HOST", "http://127.0.0.1:9993"),
    ztTokenFile: value(env, "ZT_TOKEN_FILE", "/var/lib/zerotier-one/authtoken.secret"),
    publicUrl: publicUrl(env.PUBLIC_URL),
    sessionSecret,
    adminPasswordHash,
    publicDirectory: bool(env, "PUBLIC_DIRECTORY", false),
    insecureHttp: bool(env, "INSECURE_HTTP", false),
    trustedProxies: trustedProxies(env.TRUSTED_PROXIES),
    sessionTtlSeconds: env.SESSION_TTL_SECONDS?.trim() || undefined,
    assetsDir: path.join(appDir, "public"),
    migrationsDir: path.join(appDir, "migrations"),
    backendScript: path.join(appDir, "api", "zt_auth_api.py"),
    python: value(env, "PYTHON", "python3"),
  };
}

/** The backend's environment: every Network on the Controller, loopback only, nothing of ours. */
export function backendEnvironment(config: DockerConfig, bearerFile: string, env: Environment): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of [...PROCESS_PASSTHROUGH, ...BACKEND_PASSTHROUGH]) {
    const passed = env[name];
    if (passed !== undefined) result[name] = passed;
  }
  return {
    ...result,
    NETWORK_SCOPE: "all",
    BIND_HOST: "127.0.0.1",
    BIND_PORT: String(config.backendPort),
    ZT_HOST: config.ztHost,
    ZT_TOKEN_FILE: config.ztTokenFile,
    API_TOKEN_FILE: bearerFile,
    STATE_DIR: config.backendStateDir,
    REQUIRE_NETWORK_ID_HEADER: "true",
    PYTHONUNBUFFERED: "1",
    // The link in notification messages; without it messages carry none.
    ...(config.publicUrl ? { PUBLIC_URL: config.publicUrl } : {}),
  };
}
