// SESSION_SECRET for the Docker deployment: the environment wins; otherwise a random secret
// is generated on first start and kept on the data volume, so sessions survive restarts.
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Environment } from "./config";

export const SESSION_SECRET_FILE = "session-secret";
const MIN_LENGTH = 32;

export interface ResolvedSessionSecret {
  secret: string;
  source: "environment" | "stored" | "generated";
}

function readStored(file: string): string | null {
  try {
    return readFileSync(file, "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function resolveSessionSecret(env: Environment, dataDir: string): ResolvedSessionSecret {
  const configured = env.SESSION_SECRET?.trim();
  if (configured) {
    if (configured.length < MIN_LENGTH) throw new Error("SESSION_SECRET must be at least 32 random characters (or unset to generate one)");
    return { secret: configured, source: "environment" };
  }
  const file = path.join(dataDir, SESSION_SECRET_FILE);
  const stored = readStored(file);
  if (stored !== null) {
    if (stored.length < MIN_LENGTH) throw new Error(`${file} is not a usable session secret; delete it to generate a new one`);
    return { secret: stored, source: "stored" };
  }
  const secret = randomBytes(48).toString("base64url");
  // `wx` never overwrites: two starts racing on one volume cannot end up with two secrets.
  try {
    writeFileSync(file, `${secret}\n`, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return resolveSessionSecret(env, dataDir);
    throw error;
  }
  return { secret, source: "generated" };
}
