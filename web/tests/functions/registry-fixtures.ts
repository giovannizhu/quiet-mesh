import { openRegistry, type NetworkBinding } from "@server/pages/network-registry";
import { createOpaqueToken, encryptNetworkConfig } from "@server/pages/network-security";
import type { NetworkConfig, NetworkRecord, PagesEnv } from "@server/pages/types";

/** The documentation backend every BFF test talks to through its fake. */
export const EXAMPLE_UPSTREAM = "https://zt-api.example.test";

/** What a backend reports for a Network in GET /v1/network, in the documentation range. */
export function examplePolicy(networkId: string): NetworkBinding["policy"] {
  return {
    controllerNodeId: networkId.slice(0, 10),
    managedSubnet: "192.0.2.0/24",
    usableIpRange: { first: "192.0.2.1", last: "192.0.2.254" },
  };
}

export interface SeedOptions {
  /** Defaults to a fresh random one, as the console makes them. */
  publicRef?: string;
  /** When the Network was created and claimed; Registry Audit events carry this time. */
  at?: number;
  /** The saved upstream config, sealed with the env's key; defaults to the example backend. */
  config?: NetworkConfig;
  passwordVerifier?: string;
  policy?: NetworkBinding["policy"];
}

/**
 * A claimed, active Network, made the way the console makes one: created by the Admin, a
 * claim link issued, and the link consumed. Records network.created, grant.claim.issued
 * and grant.claim.consumed at `at`.
 */
export async function seedActiveNetwork(
  env: PagesEnv,
  networkId: string,
  options: SeedOptions = {},
): Promise<NetworkRecord> {
  const at = options.at ?? Date.now();
  const registry = openRegistry(env, { now: () => at });
  await registry.create({
    networkId,
    publicRef: options.publicRef ?? createOpaqueToken(16),
    privateLabel: "",
  });
  expect(await registry.issueLink((await registry.byId(networkId))!, {
    id: crypto.randomUUID(),
    hash: `claim-hash-${networkId}`,
    purpose: "claim",
    expiresAt: at + 60_000,
  })).toBe(true);
  const sealed = await encryptNetworkConfig(env, networkId, options.config ?? {
    upstreamOrigin: EXAMPLE_UPSTREAM,
    bffBearer: `bearer-${networkId}`,
  });
  expect(await registry.activate((await registry.byId(networkId))!, {
    binding: { sealed, policy: options.policy ?? examplePolicy(networkId) },
    passwordVerifier: options.passwordVerifier ?? `verifier-${networkId}`,
  })).toBe(true);
  return (await registry.byId(networkId))!;
}
