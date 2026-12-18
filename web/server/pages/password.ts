import { decodeBase64Url, encodeBase64Url, timingSafeEqual, utf8 } from "./crypto";
import type { NetworkRecord } from "./types";

interface PasswordVerifier {
  iterations: number;
  salt: Uint8Array;
  digest: Uint8Array;
}

const PBKDF2_ITERATIONS = 100_000;

function parseVerifier(value: string): PasswordVerifier | null {
  const parts = value.split("$");
  if (parts.length !== 5 || parts[0] !== "pbkdf2-sha256") return null;
  const version = parts[1] === "1" || parts[1] === "v=1";
  const iterationsText = parts[2]!.startsWith("i=") ? parts[2]!.slice(2) : parts[2]!;
  const iterations = Number(iterationsText);
  const salt = decodeBase64Url(parts[3]!);
  const digest = decodeBase64Url(parts[4]!);
  if (!version || iterations !== PBKDF2_ITERATIONS) return null;
  if (!salt || salt.length < 16 || !digest || digest.length !== 32) return null;
  return { iterations, salt, digest };
}

export async function verifyPassword(password: string, encodedVerifier: string): Promise<boolean> {
  const verifier = parseVerifier(encodedVerifier);
  if (!verifier) return false;
  try {
    const key = await crypto.subtle.importKey("raw", utf8(password) as BufferSource, "PBKDF2", false, ["deriveBits"]);
    const derived = new Uint8Array(await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt: verifier.salt as BufferSource, iterations: verifier.iterations },
      key,
      256,
    ));
    return timingSafeEqual(derived, verifier.digest);
  } catch {
    return false;
  }
}

export async function createPasswordVerifier(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", utf8(password) as BufferSource, "PBKDF2", false, ["deriveBits"]);
  const digest = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations: PBKDF2_ITERATIONS },
    key,
    256,
  ));
  return `pbkdf2-sha256$v=1$i=${PBKDF2_ITERATIONS}$${encodeBase64Url(salt)}$${encodeBase64Url(digest)}`;
}

/** The length rule for every console password: the Admin password and each Network password. */
export function isValidPassword(password: string): boolean {
  return Array.from(password).length >= 12 && Array.from(password).length <= 128;
}

/** A well-formed verifier no password matches; checked in place of a missing one. */
const DUMMY_PASSWORD_VERIFIER = "pbkdf2-sha256$v=1$i=100000$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const MAX_OWNER_PASSWORD_CODE_POINTS = 128;

function ownerPasswordInput(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const length = Array.from(raw).length;
  return length >= 1 && length <= MAX_OWNER_PASSWORD_CODE_POINTS ? raw : null;
}

/**
 * The one owner password check: the record when `raw` is its Network's password and the
 * Network is active, else null. It always derives exactly one PBKDF2 key (against a dummy
 * verifier when there is no Network, no verifier or no usable password), so a miss takes
 * as long as a hit and does not reveal which Networks or Setup links exist.
 */
export async function verifyOwnerPassword(record: NetworkRecord | null, raw: unknown): Promise<NetworkRecord | null> {
  const password = ownerPasswordInput(raw);
  const verifier = password !== null && record?.passwordVerifier ? record.passwordVerifier : DUMMY_PASSWORD_VERIFIER;
  const valid = await verifyPassword(password ?? "timing-padding", verifier);
  return valid && password !== null && record?.status === "active" ? record : null;
}
