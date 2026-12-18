// Entry point of the Docker image (ADR-0003). `node server.mjs` serves the console and
// supervises the backend; `node server.mjs hash-password` turns a password on stdin into
// the ADMIN_PASSWORD_HASH verifier; `node server.mjs create-network --name <name> --subnet
// <ipv4-subnet>` creates a private Network on the Controller through the bundled backend.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, webcrypto } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { ADMIN_SETUP_TTL_MS, issueAdminSetupLink } from "../pages/admin-setup";
import { createPasswordVerifier, isValidPassword } from "../pages/password";
import type { PagesEnv } from "../pages/types";
import { createDockerApp, type DockerApp } from "./app";
import { backendEnvironment, clientAddress, dockerConfigFromEnv, type DockerConfig } from "./config";
import { ENTRYPOINT_USAGE, entrypointCommand, runCreateNetwork } from "./entrypoint";
import { resolveSessionSecret } from "./session-secret";
import { SqliteD1 } from "./sqlite-d1";

const MAX_BODY_BYTES = 1024 * 1024;
const BACKEND_READY_TIMEOUT_MS = 30_000;

if (!globalThis.crypto) Object.assign(globalThis, { crypto: webcrypto });

function log(message: string): void {
  process.stderr.write(`quiet-mesh: ${message}\n`);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/u, "");
}

async function hashPassword(): Promise<void> {
  if (process.stdin.isTTY) process.stderr.write("Type the administrator password, then Ctrl-D:\n");
  const password = await readStdin();
  if (!isValidPassword(password)) {
    log("the password must be 12 to 128 characters");
    process.exit(2);
  }
  process.stdout.write(`${await createPasswordVerifier(password)}\n`);
}

async function backendReady(origin: string, bearer: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + BACKEND_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("the backend exited during start-up");
    try {
      const response = await fetch(`${origin}/v1/networks`, {
        headers: { Authorization: `Bearer ${bearer}`, Accept: "application/json" },
        signal: AbortSignal.timeout(2000),
      });
      await response.arrayBuffer();
      if (response.ok) return;
      if (response.status === 401 || response.status === 403) throw new Error("the backend rejected the start-up bearer");
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("the backend")) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("the backend did not become ready in time");
}

/** Starts the backend with a fresh random bearer that only this process knows. */
async function startBackend(config: DockerConfig): Promise<{ child: ChildProcess; origin: string; bearer: string }> {
  const bearer = randomBytes(32).toString("base64url");
  const secretsDir = mkdtempSync(path.join(os.tmpdir(), "quiet-mesh-"));
  const bearerFile = path.join(secretsDir, "backend-bearer");
  writeFileSync(bearerFile, bearer, { mode: 0o600 });
  const origin = `http://127.0.0.1:${config.backendPort}`;
  const child = spawn(config.python, [config.backendScript], {
    env: backendEnvironment(config, bearerFile, process.env) as NodeJS.ProcessEnv,
    stdio: ["ignore", "inherit", "inherit"],
  });
  try {
    await backendReady(origin, bearer, child);
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
  } finally {
    // The backend reads its bearer once at start; nothing needs the file afterwards.
    rmSync(secretsDir, { recursive: true, force: true });
  }
  return { child, origin, bearer };
}

function toRequest(incoming: IncomingMessage, body: Buffer | null, config: DockerConfig): Request {
  const base = config.publicUrl ?? `http://${incoming.headers.host ?? `${config.listenHost}:${config.port}`}`;
  const url = new URL(incoming.url ?? "/", base);
  const headers = new Headers();
  for (const [name, raw] of Object.entries(incoming.headers)) {
    if (raw === undefined || name === "cf-connecting-ip") continue;
    for (const item of Array.isArray(raw) ? raw : [raw]) headers.append(name, item);
  }
  // The rate limiter keys on CF-Connecting-IP: the socket's peer, or the client named by a
  // trusted proxy's X-Forwarded-For (TRUSTED_PROXIES).
  headers.set(
    "CF-Connecting-IP",
    clientAddress(config.trustedProxies, incoming.socket.remoteAddress, incoming.headers["x-forwarded-for"]),
  );
  return new Request(url, {
    method: incoming.method,
    headers,
    body: body && body.byteLength > 0 ? new Uint8Array(body) : null,
  });
}

async function readBody(incoming: IncomingMessage): Promise<Buffer | null> {
  if (incoming.method === "GET" || incoming.method === "HEAD") return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of incoming) {
    size += (chunk as Buffer).byteLength;
    if (size > MAX_BODY_BYTES) return Buffer.alloc(MAX_BODY_BYTES + 1);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function writeResponse(outgoing: ServerResponse, response: Response, method: string | undefined): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((headerValue, name) => {
    if (name !== "set-cookie") headers[name] = headerValue;
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) headers["set-cookie"] = cookies;
  const body = method === "HEAD" || response.body === null ? null : Buffer.from(await response.arrayBuffer());
  if (body) headers["content-length"] = String(body.byteLength);
  outgoing.writeHead(response.status, headers);
  outgoing.end(body ?? undefined);
}

async function handle(app: DockerApp, config: DockerConfig, incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> {
  try {
    const body = await readBody(incoming);
    if (body && body.byteLength > MAX_BODY_BYTES) {
      outgoing.writeHead(413, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      outgoing.end("Request body too large");
      return;
    }
    await writeResponse(outgoing, await app.fetch(toRequest(incoming, body, config)), incoming.method);
  } catch (error) {
    log(`request failed: ${error instanceof Error ? error.message : "unknown error"}`);
    if (!outgoing.headersSent) outgoing.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    outgoing.end("Bad request");
  }
}

/** Where the operator reaches the console, for the logged Admin Setup link. */
function consoleOrigin(config: DockerConfig): string {
  if (config.publicUrl) return config.publicUrl;
  const wildcard = config.listenHost === "0.0.0.0" || config.listenHost === "::";
  const host = wildcard ? "localhost" : config.listenHost.includes(":") ? `[${config.listenHost}]` : config.listenHost;
  return `http://${host}:${config.port}`;
}

/**
 * First run without ADMIN_PASSWORD_HASH: log a one-time Admin Setup link. Only its hash is
 * stored; every start before the Admin is set up replaces the previous link, and none is
 * issued once the Admin has chosen a password.
 */
async function announceAdminSetup(env: PagesEnv, config: DockerConfig): Promise<void> {
  const link = await issueAdminSetupLink(env, consoleOrigin(config));
  if (!link) return;
  const minutes = ADMIN_SETUP_TTL_MS / 60_000;
  log("the Administrator is not set up yet. Open this one-time Admin Setup link within "
    + `${minutes} minutes to choose the Administrator password (restart the container for a new one):`);
  log(`  ${link.setupUrl}`);
  if (!config.publicUrl) log("  (replace the host and port with the address you use to reach this console)");
}

async function serve(): Promise<void> {
  const config = dockerConfigFromEnv(process.env);
  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(config.backendStateDir, { recursive: true, mode: 0o700 });
  const registry = new SqliteD1(config.registryPath);
  const applied = registry.applyMigrations(config.migrationsDir);
  if (applied.length > 0) log(`applied Registry migrations: ${applied.join(", ")}`);

  const sessionSecret = resolveSessionSecret({ SESSION_SECRET: config.sessionSecret ?? undefined }, config.dataDir);
  if (sessionSecret.source === "generated") log("generated SESSION_SECRET and stored it on the data volume");

  const backend = await startBackend(config);
  log(`backend ready on ${backend.origin} (NETWORK_SCOPE=all, Controller ${config.ztHost})`);

  const env: PagesEnv = {
    SESSION_SECRET: sessionSecret.secret,
    ADMIN_PASSWORD_HASH: config.adminPasswordHash ?? undefined,
    SESSION_TTL_SECONDS: config.sessionTtlSeconds,
    APP_ENV: "production",
    PUBLIC_DIRECTORY: String(config.publicDirectory),
    INSECURE_HTTP: String(config.insecureHttp),
    NETWORKS_DB: registry as unknown as D1Database,
    LOCAL_BACKEND: { upstreamOrigin: backend.origin, bffBearer: backend.bearer },
  };
  if (config.insecureHttp) {
    log("INSECURE_HTTP=true: session cookies travel over plain HTTP; reach this console only over a trusted Network");
  }
  await announceAdminSetup(env, config);
  const app = createDockerApp({ env, assetsDir: config.assetsDir });
  const server = createServer((incoming, outgoing) => {
    void handle(app, config, incoming, outgoing);
  });
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;

  let stopping = false;
  const stop = (code: number) => {
    if (stopping) return;
    stopping = true;
    server.close();
    if (backend.child.exitCode === null && backend.child.signalCode === null) backend.child.kill("SIGTERM");
    registry.close();
    setTimeout(() => process.exit(code), 200).unref();
  };
  // The two processes share fate: if the backend dies, the container stops and restarts.
  backend.child.on("exit", (code, signal) => {
    if (stopping) return;
    log(`backend exited (${signal ?? code}); stopping`);
    stop(1);
  });
  process.on("SIGTERM", () => stop(0));
  process.on("SIGINT", () => stop(0));

  server.listen(config.port, config.listenHost, () => {
    log(`listening on http://${config.listenHost}:${config.port}${config.publicUrl ? ` (public ${config.publicUrl})` : ""}`);
  });
}

/** `create-network`: the bundled backend's command, against the container's Controller. */
async function createNetwork(): Promise<void> {
  process.exit(await runCreateNetwork(process.argv.slice(3), process.env, log));
}

const commands = { serve, "hash-password": hashPassword, "create-network": createNetwork } as const;
const command = entrypointCommand(process.argv[2]);
const run = command === null ? null : commands[command];
if (!run) {
  log(ENTRYPOINT_USAGE);
  process.exit(2);
}
run().catch((error: unknown) => {
  log(error instanceof Error ? error.message : "start-up failed");
  process.exit(1);
});
