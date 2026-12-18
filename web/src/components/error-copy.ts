import { ApiError } from "@/domain";
import type { MessageKey } from "@/i18n/messages";

export function describeApiError(error: unknown): { key: MessageKey; requestId: string } {
  if (!(error instanceof ApiError)) return { key: "error.unknown", requestId: "" };
  if (error.status === 401) return { key: "error.sessionExpired", requestId: error.requestId };
  if (error.code === "ip_conflict") return { key: "error.ipConflict", requestId: error.requestId };
  if (error.status === 409) return { key: "error.conflict", requestId: error.requestId };
  if (error.status === 429) return { key: "error.rateLimited", requestId: error.requestId };
  if (error.code === "protected_member") return { key: "error.protected", requestId: error.requestId };
  if (error.status >= 500 || error.status === 0) return { key: "error.service", requestId: error.requestId };
  return { key: "error.validation", requestId: error.requestId };
}

/**
 * Errors from the Admin pages. Re-entering the Admin password for a Setup link or a delete
 * fails as 403 `reauthentication_failed` (the BFF) or 401 `invalid_credentials` (the mock);
 * either is a wrong password, not an expired session.
 */
export function describeAdminError(error: unknown): { key: MessageKey; requestId: string } {
  if (error instanceof ApiError && (error.code === "reauthentication_failed" || error.code === "invalid_credentials")) {
    return { key: "admin.passwordWrong", requestId: error.requestId };
  }
  return describeApiError(error);
}
