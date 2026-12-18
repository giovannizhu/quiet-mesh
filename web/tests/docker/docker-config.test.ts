import { backendEnvironment, clientAddress, dockerConfigFromEnv } from "@server/docker/config";

// The container's server reads its whole configuration from the environment (ADR-0003) and
// starts the backend in NETWORK_SCOPE=all on loopback; these are the rules it enforces.

const HASH = "pbkdf2-sha256$v=1$i=100000$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const REQUIRED = {
  SESSION_SECRET: "s".repeat(48),
  ADMIN_PASSWORD_HASH: HASH,
};

describe("Docker server configuration", () => {
  it("starts with no configuration at all: secrets are generated or set up on first run, directory private, HTTPS cookies", () => {
    const config = dockerConfigFromEnv({});

    expect(config).toMatchObject({
      sessionSecret: null,
      adminPasswordHash: null,
      publicDirectory: false,
      insecureHttp: false,
    });
  });

  it("reads PUBLIC_DIRECTORY and INSECURE_HTTP", () => {
    const config = dockerConfigFromEnv({ PUBLIC_DIRECTORY: "true", INSECURE_HTTP: "TRUE" });

    expect(config).toMatchObject({ publicDirectory: true, insecureHttp: true });
  });

  it("defaults to the documented container layout, loopback listener and host Controller", () => {
    const config = dockerConfigFromEnv(REQUIRED);

    expect(config).toMatchObject({
      listenHost: "127.0.0.1",
      port: 8380,
      backendPort: 8381,
      dataDir: "/data",
      registryPath: "/data/registry.sqlite",
      ztHost: "http://127.0.0.1:9993",
      ztTokenFile: "/var/lib/zerotier-one/authtoken.secret",
      publicUrl: null,
    });
  });

  it("lets the Controller URL, token path, ports and data directory be overridden", () => {
    const config = dockerConfigFromEnv({
      ...REQUIRED,
      LISTEN_HOST: "0.0.0.0",
      PORT: "18380",
      BACKEND_PORT: "18381",
      DATA_DIR: "/srv/qm",
      ZT_HOST: "http://127.0.0.1:18993",
      ZT_TOKEN_FILE: "/run/secrets/zt-token",
      PUBLIC_URL: "https://mesh.example.com/",
    });

    expect(config).toMatchObject({
      listenHost: "0.0.0.0",
      port: 18380,
      backendPort: 18381,
      registryPath: "/srv/qm/registry.sqlite",
      ztHost: "http://127.0.0.1:18993",
      ztTokenFile: "/run/secrets/zt-token",
      publicUrl: "https://mesh.example.com",
    });
  });

  it.each([
    [{ SESSION_SECRET: "short" }, /SESSION_SECRET/u],
    [{ ADMIN_PASSWORD_HASH: "plain-password" }, /ADMIN_PASSWORD_HASH/u],
    [{ PUBLIC_DIRECTORY: "yes" }, /PUBLIC_DIRECTORY/u],
    [{ INSECURE_HTTP: "1" }, /INSECURE_HTTP/u],
    [{ PORT: "eighty" }, /PORT/u],
    [{ BACKEND_PORT: "8380" }, /BACKEND_PORT/u],
    [{ PUBLIC_URL: "https://mesh.example.com/console" }, /PUBLIC_URL/u],
    [{ PUBLIC_URL: "ftp://mesh.example.com" }, /PUBLIC_URL/u],
  ])("refuses to start with %o", (override, message) => {
    expect(() => dockerConfigFromEnv({ ...REQUIRED, ...override })).toThrow(message);
  });

  it("starts the backend for every Network on the Controller, on loopback, with only its own settings", () => {
    const config = dockerConfigFromEnv({ ...REQUIRED, ZT_HOST: "http://127.0.0.1:18993", ZT_TOKEN_FILE: "/run/zt" });
    const environment = backendEnvironment(config, "/tmp/qm/bearer", {
      PATH: "/usr/bin",
      SESSION_SECRET: REQUIRED.SESSION_SECRET,
      NWID: "deadbeef00c0ffee",
      UPSTREAM_TIMEOUT_SECONDS: "7",
      POLL_INTERVAL_SECONDS: "60",
    });

    expect(environment).toMatchObject({
      NETWORK_SCOPE: "all",
      BIND_HOST: "127.0.0.1",
      BIND_PORT: "8381",
      ZT_HOST: "http://127.0.0.1:18993",
      ZT_TOKEN_FILE: "/run/zt",
      API_TOKEN_FILE: "/tmp/qm/bearer",
      STATE_DIR: "/data/backend",
      REQUIRE_NETWORK_ID_HEADER: "true",
      UPSTREAM_TIMEOUT_SECONDS: "7",
      POLL_INTERVAL_SECONDS: "60",
      PATH: "/usr/bin",
    });
    expect(environment).not.toHaveProperty("SESSION_SECRET");
    expect(environment).not.toHaveProperty("NWID");
    expect(environment).not.toHaveProperty("PUBLIC_URL");
  });

  it("gives the backend PUBLIC_URL for notification links and passes its notification settings", () => {
    const config = dockerConfigFromEnv({ ...REQUIRED, PUBLIC_URL: "https://mesh.example.com/" });
    const environment = backendEnvironment(config, "/tmp/qm/bearer", {
      PUBLIC_URL: "https://mesh.example.com/",
      NOTIFY_COOLDOWN_SECONDS: "600",
      NOTIFY_ALLOW_PRIVATE_TARGETS: "true",
    });

    expect(environment).toMatchObject({
      PUBLIC_URL: "https://mesh.example.com",
      NOTIFY_COOLDOWN_SECONDS: "600",
      NOTIFY_ALLOW_PRIVATE_TARGETS: "true",
    });
  });
});

// The anonymous-route rate limiter keys on the client address. Behind a reverse proxy every
// request comes from the proxy; TRUSTED_PROXIES (opt-in) lets the proxy's X-Forwarded-For
// name the client, reading it from the right so a client cannot spoof its own entry.
describe("rate-limit client address", () => {
  it("trusts no proxy by default", () => {
    expect(dockerConfigFromEnv({}).trustedProxies).toEqual([]);
  });

  it("reads TRUSTED_PROXIES as comma-separated IP addresses", () => {
    expect(dockerConfigFromEnv({ TRUSTED_PROXIES: " 127.0.0.1, ::1 ,192.0.2.10" }).trustedProxies)
      .toEqual(["127.0.0.1", "::1", "192.0.2.10"]);
  });

  it.each(["127.0.0.1,proxy.example.com", "192.0.2.0/24", "127.0.0.1,,::1"])("refuses TRUSTED_PROXIES=%s", (raw) => {
    expect(() => dockerConfigFromEnv({ TRUSTED_PROXIES: raw })).toThrow(/TRUSTED_PROXIES/u);
  });

  it("uses the socket peer and ignores X-Forwarded-For when no proxy is trusted", () => {
    expect(clientAddress([], "127.0.0.1", "203.0.113.9")).toBe("127.0.0.1");
  });

  it("ignores X-Forwarded-For from a peer that is not a trusted proxy", () => {
    expect(clientAddress(["127.0.0.1"], "198.51.100.20", "203.0.113.9")).toBe("198.51.100.20");
  });

  it("takes the right-most X-Forwarded-For entry that is not a trusted proxy", () => {
    // The client claimed 198.51.100.7; the proxy appended the address it really saw.
    expect(clientAddress(["127.0.0.1"], "127.0.0.1", "198.51.100.7, 203.0.113.9")).toBe("203.0.113.9");
    expect(clientAddress(["127.0.0.1", "192.0.2.10"], "127.0.0.1", ["198.51.100.7, 203.0.113.9", "192.0.2.10"]))
      .toBe("203.0.113.9");
  });

  it("treats an IPv4-mapped IPv6 peer as its IPv4 address", () => {
    expect(clientAddress(["127.0.0.1"], "::ffff:127.0.0.1", "203.0.113.9")).toBe("203.0.113.9");
  });

  it("falls back to the socket peer when the header is missing, all proxies, or malformed", () => {
    expect(clientAddress(["127.0.0.1"], "127.0.0.1", undefined)).toBe("127.0.0.1");
    expect(clientAddress(["127.0.0.1"], "127.0.0.1", "127.0.0.1")).toBe("127.0.0.1");
    expect(clientAddress(["127.0.0.1"], "127.0.0.1", "203.0.113.9, not-an-address")).toBe("127.0.0.1");
    expect(clientAddress(["127.0.0.1"], undefined, undefined)).toBe("unknown");
  });
});
