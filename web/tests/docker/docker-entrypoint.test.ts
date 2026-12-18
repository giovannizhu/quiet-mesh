import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { dockerConfigFromEnv } from "@server/docker/config";
import {
  createNetworkCommand,
  ENTRYPOINT_USAGE,
  entrypointCommand,
  runCreateNetwork,
} from "@server/docker/entrypoint";

// The image's entrypoint: `serve` (the default), `hash-password` and `create-network`.
// `docker compose exec quiet-mesh node /app/server.mjs create-network ...` runs the bundled
// backend's create-network command with the container's Controller settings, nothing else,
// and exits with the backend's exit code.

const HASH = "pbkdf2-sha256$v=1$i=100000$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const ARGS = ["--name", "office", "--subnet", "198.51.100.0/24"];

describe("entrypoint commands", () => {
  it("dispatches serve, hash-password and create-network, and refuses anything else", () => {
    expect(entrypointCommand(undefined)).toBe("serve");
    expect(entrypointCommand("serve")).toBe("serve");
    expect(entrypointCommand("hash-password")).toBe("hash-password");
    expect(entrypointCommand("create-network")).toBe("create-network");
    expect(entrypointCommand("create-networks")).toBeNull();
  });

  it("lists create-network in the usage line", () => {
    expect(ENTRYPOINT_USAGE).toMatch(/serve \| hash-password \| create-network/u);
  });

  it("runs the bundled backend's create-network with the container's Controller settings", () => {
    const config = dockerConfigFromEnv({ ZT_HOST: "http://127.0.0.1:18993", ZT_TOKEN_FILE: "/run/zt", APP_DIR: "/srv/app" });
    const command = createNetworkCommand(config, ARGS, {
      PATH: "/usr/bin",
      SESSION_SECRET: "s".repeat(48),
      ADMIN_PASSWORD_HASH: HASH,
      UPSTREAM_TIMEOUT_SECONDS: "7",
      NWID: "deadbeef00c0ffee",
    });

    expect(command.file).toBe("python3");
    expect(command.args).toEqual(["/srv/app/api/zt_auth_api.py", "create-network", ...ARGS]);
    expect(command.env).toEqual({
      PATH: "/usr/bin",
      UPSTREAM_TIMEOUT_SECONDS: "7",
      ZT_HOST: "http://127.0.0.1:18993",
      ZT_TOKEN_FILE: "/run/zt",
    });
  });
});

describe("create-network through the entrypoint", () => {
  let directory: string;
  let record: string;
  let python: string;

  beforeEach(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), "qm-entrypoint-"));
    record = path.join(directory, "record.txt");
    python = path.join(directory, "python3");
    backendExiting(0);
  });

  // Stands in for the bundled backend: records what it was run with, then exits with `code`.
  function backendExiting(code: number) {
    writeFileSync(
      python,
      `#!/bin/sh\n{ printf '%s\\n' "$@"; echo "ZT_HOST=$ZT_HOST"; echo "ZT_TOKEN_FILE=$ZT_TOKEN_FILE"; echo "SESSION_SECRET=$SESSION_SECRET"; } > "${record}"\nexit ${code}\n`,
    );
    chmodSync(python, 0o755);
  }

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  function containerEnv(extra: Record<string, string> = {}) {
    return {
      PATH: process.env.PATH,
      PYTHON: python,
      APP_DIR: "/srv/app",
      ZT_HOST: "http://127.0.0.1:18993",
      ZT_TOKEN_FILE: "/run/zt",
      SESSION_SECRET: "s".repeat(48),
      ...extra,
    };
  }

  it("runs the backend with the container's Controller settings and the given arguments", async () => {
    const code = await runCreateNetwork(ARGS, containerEnv(), () => {});

    expect(code).toBe(0);
    expect(readFileSync(record, "utf8").split("\n")).toEqual([
      "/srv/app/api/zt_auth_api.py",
      "create-network",
      ...ARGS,
      "ZT_HOST=http://127.0.0.1:18993",
      "ZT_TOKEN_FILE=/run/zt",
      "SESSION_SECRET=",
      "",
    ]);
  });

  it("passes the backend's exit code through", async () => {
    backendExiting(3);

    expect(await runCreateNetwork(ARGS, containerEnv(), () => {})).toBe(3);
  });

  it("exits 1 and says so when the backend cannot be started", async () => {
    const log = vi.fn();

    const code = await runCreateNetwork(ARGS, containerEnv({ PYTHON: path.join(directory, "missing") }), log);

    expect(code).toBe(1);
    expect(log).toHaveBeenCalledWith("cannot start the backend for create-network");
  });
});
