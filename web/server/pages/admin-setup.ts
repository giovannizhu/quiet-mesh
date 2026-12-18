// The Admin's password verifier and the one-time Admin Setup link (Docker deployment first
// run). ADMIN_PASSWORD_HASH, when set, always wins; otherwise the verifier is the one chosen
// through the Admin Setup link and kept in the Registry database. The link's token is kept
// only as a SHA-256 hash, expires after 30 minutes, and works once.
import { openRegistry } from "./network-registry";
import { createOpaqueToken, sha256Base64Url } from "./network-security";
import type { PagesEnv } from "./types";

export const ADMIN_SETUP_TTL_MS = 30 * 60 * 1000;
export const ADMIN_SETUP_PATH = "/admin/setup/";

/** The Admin password verifier: ADMIN_PASSWORD_HASH, else the one chosen at first run. */
export async function adminPasswordVerifier(env: PagesEnv): Promise<string | null> {
  if (env.ADMIN_PASSWORD_HASH) return env.ADMIN_PASSWORD_HASH;
  if (!env.NETWORKS_DB) return null;
  try {
    return await openRegistry(env).adminVerifier();
  } catch {
    // A Registry without the admin_credentials table (a Cloudflare deployment that has not
    // applied migration 0004) has no stored Admin.
    return null;
  }
}

/**
 * Issues a fresh Admin Setup link unless the Admin is already set up (by ADMIN_PASSWORD_HASH
 * or by an earlier link). A new link replaces any earlier unused one, whose token the server
 * could not print again anyway. Returns null when no link is needed.
 */
export async function issueAdminSetupLink(
  env: PagesEnv,
  origin: string,
  now = Date.now(),
): Promise<{ setupUrl: string; expiresAt: number } | null> {
  if (env.ADMIN_PASSWORD_HASH) return null;
  if (!env.NETWORKS_DB) throw new Error("network_registry_unavailable");
  const token = createOpaqueToken();
  const expiresAt = now + ADMIN_SETUP_TTL_MS;
  const issued = await openRegistry(env, { now: () => now })
    .issueAdminSetup(await sha256Base64Url(token), expiresAt);
  if (!issued) return null;
  const setupUrl = new URL(ADMIN_SETUP_PATH, origin);
  setupUrl.hash = `token=${token}`;
  return { setupUrl: setupUrl.toString(), expiresAt };
}

/** Consumes an Admin Setup link and stores the chosen verifier; false when the link is unusable. */
export async function consumeAdminSetupLink(
  env: PagesEnv,
  token: string,
  passwordVerifier: string,
  now = Date.now(),
): Promise<boolean> {
  if (env.ADMIN_PASSWORD_HASH || !env.NETWORKS_DB) return false;
  try {
    return await openRegistry(env, { now: () => now })
      .completeAdminSetup(await sha256Base64Url(token), passwordVerifier);
  } catch {
    return false;
  }
}
