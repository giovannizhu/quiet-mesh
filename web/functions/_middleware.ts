import { apiError } from "../server/pages/responses";
import { authRateLimitAllowed } from "../server/pages/rate-limit";
import { isMutation, validateOrigin } from "../server/pages/security";
import type { PagesEnv } from "../server/pages/types";
import { rateBucket } from "../server/routes";

function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export const onRequest: PagesFunction<PagesEnv> = async (context) => {
  const { request, env } = context;
  const pathname = new URL(request.url).pathname;
  if (isMutation(request.method)) {
    const originError = validateOrigin(request);
    if (originError) return originError;
  }
  const authBucket = rateBucket(request.method, pathname);
  if (authBucket && (env.APP_ENV || env.NETWORKS_DB)) {
    try {
      if (!await authRateLimitAllowed(request, env, authBucket)) {
        return withSecurityHeaders(apiError(request, 429, "rate_limited", "请求过于频繁，请稍后再试"));
      }
    } catch {
      return withSecurityHeaders(apiError(
        request,
        503,
        "rate_limit_unavailable",
        "登录保护暂不可用",
      ));
    }
  }
  return withSecurityHeaders(await context.next());
};
