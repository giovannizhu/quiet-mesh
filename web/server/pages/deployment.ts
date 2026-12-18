// Deployment-wide access settings shared by both deployments' BFF.
import type { PagesEnv } from "./types";

function flag(value: string | undefined): boolean | null {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  return null;
}

export function isDockerDeployment(env: PagesEnv): boolean {
  return Boolean(env.LOCAL_BACKEND);
}

/** PUBLIC_DIRECTORY: the anonymous Network directory. Off by default in Docker, on in Cloudflare. */
export function publicDirectoryEnabled(env: PagesEnv): boolean {
  return flag(env.PUBLIC_DIRECTORY) ?? !isDockerDeployment(env);
}

/**
 * INSECURE_HTTP: session cookies without the `__Host-` prefix and `Secure`, for a console
 * reached only over the ZeroTier Network by plain HTTP. Docker deployment only; the
 * Cloudflare deployment always serves HTTPS and ignores it.
 */
export function insecureHttpEnabled(env: PagesEnv): boolean {
  return isDockerDeployment(env) && flag(env.INSECURE_HTTP) === true;
}
