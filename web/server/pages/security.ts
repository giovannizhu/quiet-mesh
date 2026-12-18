import { apiError } from "./responses";

export function isMutation(method: string): boolean {
  return method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
}

export function validateOrigin(request: Request): Response | null {
  const origin = request.headers.get("Origin");
  if (!origin || origin === "null" || origin !== new URL(request.url).origin) {
    return apiError(request, 403, "csrf_rejected", "请求来源验证失败");
  }
  return null;
}

/** A Notification channel ID as the backend issues it: 16 lowercase hex characters. */
export const CHANNEL_ID = /^[0-9a-f]{16}$/u;

export function normalizeNodeId(value: string): string | null {
  return /^[0-9a-fA-F]{10}$/u.test(value) ? value.toLowerCase() : null;
}

