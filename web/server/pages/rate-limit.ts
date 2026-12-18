import type { PagesEnv } from "./types";

const WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 10;

async function privateActorKey(request: Request, env: PagesEnv): Promise<string> {
  const actor = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.SESSION_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(actor),
  ));
  return Array.from(digest.slice(0, 12), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function authRateLimitAllowed(
  request: Request,
  env: PagesEnv,
  bucket: string,
  now = Date.now(),
): Promise<boolean> {
  if (!env.NETWORKS_DB) throw new Error("rate_limit_unavailable");
  const windowStart = Math.floor(now / WINDOW_MS) * WINDOW_MS;
  const expiresAt = windowStart + 2 * WINDOW_MS;
  const key = `${bucket}:${await privateActorKey(request, env)}`;
  const row = await env.NETWORKS_DB.prepare(`INSERT INTO auth_rate_limits (
      bucket_key, window_start, attempt_count, expires_at
    ) VALUES (?, ?, 1, ?)
    ON CONFLICT(bucket_key) DO UPDATE SET
      attempt_count = CASE
        WHEN auth_rate_limits.window_start < excluded.window_start THEN 1
        ELSE auth_rate_limits.attempt_count + 1
      END,
      window_start = CASE
        WHEN auth_rate_limits.window_start < excluded.window_start THEN excluded.window_start
        ELSE auth_rate_limits.window_start
      END,
      expires_at = excluded.expires_at
    RETURNING attempt_count`)
    .bind(key, windowStart, expiresAt)
    .first<{ attempt_count: number }>();
  if (!row || !Number.isInteger(row.attempt_count)) throw new Error("rate_limit_unavailable");

  if (row.attempt_count === 1) {
    await env.NETWORKS_DB.prepare("DELETE FROM auth_rate_limits WHERE expires_at < ?")
      .bind(windowStart)
      .run();
  }
  return row.attempt_count <= MAX_ATTEMPTS;
}
