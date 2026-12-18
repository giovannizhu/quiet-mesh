import type { IpRange, Member, MemberPatch } from "./types";

const NODE_ID = /^[0-9a-f]{10}$/i;
const NETWORK_ID = /^[0-9a-f]{16}$/;
/** A Notification channel ID as the backend issues it: 16 lowercase hex characters. */
export const CHANNEL_ID_PATTERN = /^[0-9a-f]{16}$/;
const PUBLIC_REF = /^[A-Za-z0-9_-]{22}$/;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/u;
const IPV4_PART = /^(0|[1-9]\d{0,2})$/;

export type MemberAction = "approve" | "rename" | "setIp" | "clearIp" | "reject" | "deauthorize" | "delete";

export function normalizeNodeId(value: string): string | null {
  const normalized = value.trim().toLowerCase();
  return NODE_ID.test(normalized) ? normalized : null;
}

export function validateMemberName(value: string): { valid: boolean; value: string; byteLength: number } {
  const normalized = value.trim();
  const byteLength = new TextEncoder().encode(normalized).byteLength;
  return { valid: !CONTROL_CHARACTER.test(normalized) && byteLength <= 64, value: normalized, byteLength };
}

function ipv4Number(value: string): number | null {
  const parts = value.split(".");
  if (parts.length !== 4 || !parts.every((part) => IPV4_PART.test(part))) return null;
  const octets = parts.map(Number);
  if (octets.some((octet) => octet > 255)) return null;
  return (((octets[0]! * 256 + octets[1]!) * 256 + octets[2]!) * 256 + octets[3]!) >>> 0;
}

export function validateManagedIp(value: string, range: IpRange): boolean {
  const candidate = ipv4Number(value.trim());
  const first = ipv4Number(range.first);
  const last = ipv4Number(range.last);
  return candidate !== null && first !== null && last !== null && first <= candidate && candidate <= last;
}

export function validateMemberPatch(patch: MemberPatch, range: IpRange): boolean {
  if (patch.name === undefined && patch.ip === undefined) return false;
  if (patch.name !== undefined && !validateMemberName(patch.name).valid) return false;
  return patch.ip === undefined || patch.ip === null || patch.ip.trim() === "" || validateManagedIp(patch.ip, range);
}

export function normalizeNetworkId(value: string): string | null {
  const normalized = value.trim().toLowerCase();
  return NETWORK_ID.test(normalized) ? normalized : null;
}

export function validatePublicRef(value: string): boolean {
  return PUBLIC_REF.test(value);
}

export function validateOwnerPassword(value: string): boolean {
  const length = Array.from(value).length;
  return length >= 12 && length <= 128;
}

export function normalizeCanonicalOrigin(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  const hostname = url.hostname.toLowerCase();
  if (
    url.protocol !== "https:"
    || url.username !== ""
    || url.password !== ""
    || (url.pathname !== "" && url.pathname !== "/")
    || url.search !== ""
    || url.hash !== ""
    || (url.port !== "" && url.port !== "443")
    || hostname === "localhost"
    || !hostname.includes(".")
    || hostname.endsWith(".local")
    || hostname.endsWith(".internal")
    || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)
    || hostname.includes(":")
  ) {
    return null;
  }
  return `https://${hostname}`;
}

export function canPerformMemberAction(
  member: Member,
  action: MemberAction,
): boolean {
  if (!member.protected) return true;
  if (action === "approve" || action === "rename") return true;
  return false;
}
