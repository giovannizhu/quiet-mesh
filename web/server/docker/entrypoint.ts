// Commands of the Docker image's entrypoint (ADR-0003): `serve` (the default),
// `hash-password` and `create-network`. main.ts dispatches to them.
import { spawn } from "node:child_process";
import { dockerConfigFromEnv, PROCESS_PASSTHROUGH, type DockerConfig, type Environment } from "./config";

export type EntrypointCommand = "serve" | "hash-password" | "create-network";

export const ENTRYPOINT_USAGE =
  "usage: server.mjs [serve | hash-password | create-network --name <name> --subnet <ipv4-subnet>]";

/** The command named by the entrypoint's first argument, or null for an unknown one. */
export function entrypointCommand(argument: string | undefined): EntrypointCommand | null {
  if (argument === undefined || argument === "serve") return "serve";
  if (argument === "hash-password" || argument === "create-network") return argument;
  return null;
}

/**
 * `create-network`: the bundled backend's command of the same name, with only the
 * container's Controller settings (and the upstream timeout) in its environment.
 */
export function createNetworkCommand(
  config: DockerConfig,
  args: readonly string[],
  env: Environment,
): { file: string; args: string[]; env: Record<string, string> } {
  const result: Record<string, string> = {};
  for (const name of [...PROCESS_PASSTHROUGH, "UPSTREAM_TIMEOUT_SECONDS"]) {
    const passed = env[name];
    if (passed !== undefined) result[name] = passed;
  }
  return {
    file: config.python,
    args: [config.backendScript, "create-network", ...args],
    env: { ...result, ZT_HOST: config.ztHost, ZT_TOKEN_FILE: config.ztTokenFile },
  };
}

/** Runs `create-network` against the container's Controller; the backend's exit code. */
export function runCreateNetwork(
  args: readonly string[],
  env: Environment,
  log: (message: string) => void,
): Promise<number> {
  const command = createNetworkCommand(dockerConfigFromEnv(env), args, env);
  const child = spawn(command.file, command.args, { env: command.env as NodeJS.ProcessEnv, stdio: "inherit" });
  return new Promise<number>((resolve) => {
    child.on("error", () => {
      log("cannot start the backend for create-network");
      resolve(1);
    });
    child.on("exit", (exitCode) => resolve(exitCode ?? 1));
  });
}
