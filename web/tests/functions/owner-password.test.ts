import { webcrypto } from "node:crypto";
import { createPasswordVerifier, verifyOwnerPassword } from "@server/pages/password";
import type { NetworkRecord } from "@server/pages/types";

// The one owner password check: sign-in by Network ID or Public ref, the rebind link and
// the current-password check on owner settings all go through verifyOwnerPassword.

const PASSWORD = "owner-password-example";
let verifier: string;

beforeAll(async () => {
  vi.stubGlobal("crypto", webcrypto);
  verifier = await createPasswordVerifier(PASSWORD);
});

beforeEach(() => vi.stubGlobal("crypto", webcrypto));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function record(overrides: Partial<NetworkRecord> = {}): NetworkRecord {
  return {
    networkId: "deadbeef00c0ffee",
    publicRef: "R".repeat(22),
    status: "active",
    privateLabel: "",
    configKeyVersion: 1,
    configNonce: "nonce",
    configCiphertext: "ciphertext",
    passwordVerifier: verifier,
    passwordVersion: 1,
    revision: 3,
    controllerNodeId: "deadbeef00",
    managedSubnet: "192.0.2.0/24",
    usableIpFirst: "192.0.2.1",
    usableIpLast: "192.0.2.254",
    grantId: null,
    grantHash: null,
    grantPurpose: null,
    grantExpiresAt: null,
    grantProposedOrigin: null,
    lastOperationId: null,
    ...overrides,
  };
}

describe("verifyOwnerPassword", () => {
  it("returns the record for the right password on an active Network", async () => {
    const active = record();
    await expect(verifyOwnerPassword(active, PASSWORD)).resolves.toBe(active);
  });

  it.each([
    ["a wrong password", record(), "wrong-password-example"],
    ["no Network", null, PASSWORD],
    ["a disabled Network", record({ status: "disabled" }), PASSWORD],
    ["a Network awaiting its claim", record({ status: "pending_claim", passwordVerifier: null }), PASSWORD],
    ["a non-string password", record(), 12345],
    ["an empty password", record(), ""],
    ["a password over 128 code points", record(), "x".repeat(129)],
  ])("returns null for %s", async (_case, candidate, raw) => {
    await expect(verifyOwnerPassword(candidate, raw)).resolves.toBeNull();
  });

  it.each([
    ["no Network", null, PASSWORD],
    ["no verifier", record({ passwordVerifier: null }), PASSWORD],
    ["a malformed password", record(), { not: "a string" }],
  ])("still derives one PBKDF2 key for %s, so a miss takes as long as a hit", async (_case, candidate, raw) => {
    const deriveBits = vi.spyOn(crypto.subtle, "deriveBits");
    await verifyOwnerPassword(candidate, raw);
    expect(deriveBits).toHaveBeenCalledOnce();
  });
});
