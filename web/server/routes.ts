// The one list of the console's server routes. Cloudflare Pages routes by file name, so each
// entry has a committed one-line file under functions/ (functionFileSource gives its text;
// tests/functions/routes.test.ts fails when a file and the list disagree). The Docker server
// dispatches from this list (ADR-0003), and the root middleware takes each route's sign-in
// rate bucket from it.
import {
  handleAdminAudit,
  handleAdminGrant,
  handleAdminNetwork,
  handleAdminNetworks,
  handleAdminSession,
  handleAdminSetup,
  handleAliasSession,
  handleDeploymentInfo,
  handleNetworkAudit,
  handleNetworkCapabilities,
  handleNetworkConfig,
  handleNetworkMembers,
  handleNetworkNotifications,
  handleNetworkPeers,
  handleNetworkSession,
  handleNetworkSetting,
  handlePublicNetworks,
  handleSetup,
} from "./pages/multi-handlers";
import { accessShell, adminShell, legacyLoginRedirect, networkShell, setupShell } from "./pages/page-shells";
import type { PagesEnv } from "./pages/types";

export type PagesHandler = PagesFunction<PagesEnv>;

/**
 * The attempt budget a request draws on (10 a minute per client): one per kind of secret
 * that a request checks with an expensive hash or a one-time token.
 */
export type RateBucket =
  | "admin-login"
  | "alias-login"
  | "network-login"
  | "setup"
  | "network-settings"
  | "admin-reauth";

export interface RouteSpec {
  /** The Pages file route: `[param]` is one segment, `[[param]]` zero or more. */
  route: string;
  handle: PagesHandler;
  /** The methods that check a password or a Setup link token, and the bucket each draws on. */
  rateLimit?: Partial<Record<string, RateBucket>>;
}

const param = (params: Record<string, string | string[]>, name: string) => String(params[name]);

export const ROUTES: readonly RouteSpec[] = [
  { route: "/access/[publicRef]", handle: accessShell },
  { route: "/admin/[[path]]", handle: adminShell },
  { route: "/login/[[path]]", handle: legacyLoginRedirect },
  { route: "/network/[networkId]", handle: networkShell },
  { route: "/setup/[[path]]", handle: setupShell },

  { route: "/api/public/deployment", handle: ({ request, env }) => handleDeploymentInfo(request, env) },
  { route: "/api/public/networks", handle: ({ request, env }) => handlePublicNetworks(request, env) },

  {
    route: "/api/admin/session",
    handle: ({ request, env }) => handleAdminSession(request, env),
    rateLimit: { POST: "admin-login" },
  },
  {
    route: "/api/admin/setup",
    handle: ({ request, env }) => handleAdminSetup(request, env),
    rateLimit: { POST: "setup" },
  },
  { route: "/api/admin/audit", handle: ({ request, env }) => handleAdminAudit(request, env) },
  { route: "/api/admin/networks", handle: ({ request, env }) => handleAdminNetworks(request, env) },
  {
    route: "/api/admin/networks/[networkId]",
    handle: ({ request, env, params }) => handleAdminNetwork(request, env, param(params, "networkId")),
    rateLimit: { DELETE: "admin-reauth" },
  },
  {
    route: "/api/admin/networks/[networkId]/disable",
    handle: ({ request, env, params }) => handleAdminNetwork(request, env, param(params, "networkId"), "disable"),
  },
  {
    route: "/api/admin/networks/[networkId]/enable",
    handle: ({ request, env, params }) => handleAdminNetwork(request, env, param(params, "networkId"), "enable"),
  },
  {
    route: "/api/admin/networks/[networkId]/grants",
    handle: ({ request, env, params }) => handleAdminGrant(request, env, param(params, "networkId")),
    rateLimit: { POST: "admin-reauth" },
  },
  {
    route: "/api/admin/networks/[networkId]/grants/[grantId]",
    handle: ({ request, env, params }) => handleAdminGrant(
      request,
      env,
      param(params, "networkId"),
      param(params, "grantId"),
    ),
  },

  {
    route: "/api/setup/inspect",
    handle: ({ request, env }) => handleSetup(request, env, "inspect"),
    rateLimit: { POST: "setup" },
  },
  {
    route: "/api/setup/claim",
    handle: ({ request, env }) => handleSetup(request, env, "claim"),
    rateLimit: { POST: "setup" },
  },
  {
    route: "/api/setup/reset",
    handle: ({ request, env }) => handleSetup(request, env, "reset"),
    rateLimit: { POST: "setup" },
  },
  {
    route: "/api/setup/rebind",
    handle: ({ request, env }) => handleSetup(request, env, "rebind"),
    rateLimit: { POST: "setup" },
  },

  {
    route: "/api/access/[publicRef]/session",
    handle: ({ request, env, params }) => handleAliasSession(request, env, param(params, "publicRef")),
    rateLimit: { POST: "alias-login" },
  },
  {
    route: "/api/network/[networkId]/session",
    handle: ({ request, env, params }) => handleNetworkSession(request, env, param(params, "networkId")),
    rateLimit: { POST: "network-login" },
  },
  {
    route: "/api/network/[networkId]/settings/password",
    handle: ({ request, env, params }) => handleNetworkSetting(request, env, param(params, "networkId"), "password"),
    rateLimit: { PUT: "network-settings" },
  },
  {
    route: "/api/network/[networkId]/settings/bff-bearer",
    handle: ({ request, env, params }) => handleNetworkSetting(request, env, param(params, "networkId"), "bff-bearer"),
    rateLimit: { PUT: "network-settings" },
  },
  {
    route: "/api/network/[networkId]/audit",
    handle: ({ request, env, params }) => handleNetworkAudit(request, env, param(params, "networkId")),
  },
  {
    route: "/api/network/[networkId]/capabilities",
    handle: ({ request, env, params }) => handleNetworkCapabilities(request, env, param(params, "networkId")),
  },
  {
    route: "/api/network/[networkId]/config",
    handle: ({ request, env, params }) => handleNetworkConfig(request, env, param(params, "networkId")),
  },
  {
    route: "/api/network/[networkId]/peers",
    handle: ({ request, env, params }) => handleNetworkPeers(request, env, param(params, "networkId")),
  },
  {
    route: "/api/network/[networkId]/members",
    handle: ({ request, env, params }) => handleNetworkMembers(request, env, param(params, "networkId")),
  },
  {
    route: "/api/network/[networkId]/members/[nodeId]",
    handle: ({ request, env, params }) => handleNetworkMembers(
      request,
      env,
      param(params, "networkId"),
      param(params, "nodeId"),
    ),
  },
  ...(["approve", "reject", "deauthorize"] as const).map((action): RouteSpec => ({
    route: `/api/network/[networkId]/members/[nodeId]/${action}`,
    handle: ({ request, env, params }) => handleNetworkMembers(
      request,
      env,
      param(params, "networkId"),
      param(params, "nodeId"),
      action,
    ),
  })),
  {
    route: "/api/network/[networkId]/notifications",
    handle: ({ request, env, params }) => handleNetworkNotifications(request, env, param(params, "networkId")),
  },
  {
    route: "/api/network/[networkId]/notifications/[channelId]",
    handle: ({ request, env, params }) => handleNetworkNotifications(
      request,
      env,
      param(params, "networkId"),
      param(params, "channelId"),
    ),
  },
  {
    route: "/api/network/[networkId]/notifications/[channelId]/test",
    handle: ({ request, env, params }) => handleNetworkNotifications(
      request,
      env,
      param(params, "networkId"),
      param(params, "channelId"),
      "test",
    ),
  },
];

/** The handler a committed Pages Function file exports for its route. */
export function pagesFunction(route: string): PagesHandler {
  const spec = ROUTES.find((entry) => entry.route === route);
  if (!spec) throw new Error(`no route ${route} in server/routes.ts`);
  return spec.handle;
}

/**
 * The exact text of the Pages Function file for `route`, `depth` path components below
 * functions/ (`api/admin/session.ts` is 3).
 */
export function functionFileSource(route: string, depth: number): string {
  return [
    "// Generated from server/routes.ts; tests/functions/routes.test.ts checks it.",
    `import { pagesFunction } from "${"../".repeat(depth)}server/routes";`,
    "",
    `export const onRequest = pagesFunction(${JSON.stringify(route)});`,
    "",
  ].join("\n");
}

type Segment = { kind: "static"; value: string } | { kind: "param"; name: string } | { kind: "rest"; name: string };

function parse(route: string): Segment[] {
  return route.split("/").filter(Boolean).map((part) => {
    const rest = /^\[\[([A-Za-z0-9_]+)\]\]$/u.exec(part);
    if (rest) return { kind: "rest", name: rest[1]! };
    const named = /^\[([A-Za-z0-9_]+)\]$/u.exec(part);
    if (named) return { kind: "param", name: named[1]! };
    return { kind: "static", value: part };
  });
}

const RANK = { static: 0, param: 1, rest: 2 } as const;

/** Pages precedence: static segments beat `[param]`, which beats `[[rest]]`. */
function moreSpecificFirst(a: Segment[], b: Segment[]): number {
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const left = a[index];
    const right = b[index];
    if (!left) return 1;
    if (!right) return -1;
    if (RANK[left.kind] !== RANK[right.kind]) return RANK[left.kind] - RANK[right.kind];
  }
  return 0;
}

const COMPILED = ROUTES
  .map((route) => ({ route, segments: parse(route.route) }))
  .sort((a, b) => moreSpecificFirst(a.segments, b.segments));

function matchSegments(segments: Segment[], parts: string[]): Record<string, string | string[]> | null {
  const params: Record<string, string | string[]> = {};
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (segment.kind === "rest") {
      params[segment.name] = parts.slice(index);
      return params;
    }
    const part = parts[index];
    if (part === undefined) return null;
    if (segment.kind === "static" && segment.value !== part) return null;
    if (segment.kind === "param") params[segment.name] = part;
  }
  return parts.length === segments.length ? params : null;
}

type RouteMatch = { route: RouteSpec; params: Record<string, string | string[]> };

function matchParts(parts: string[]): RouteMatch | null {
  for (const { route, segments } of COMPILED) {
    const params = matchSegments(segments, parts);
    if (params) return { route, params };
  }
  return null;
}

function decodedParts(parts: string[]): string[] | null {
  try {
    return parts.map((part) => decodeURIComponent(part));
  } catch {
    return null;
  }
}

/** The route a request path reaches, with its decoded params, as Pages routes it. */
export function matchRoute(pathname: string): RouteMatch | null {
  const parts = decodedParts(pathname.split("/").filter(Boolean));
  return parts ? matchParts(parts) : null;
}

/**
 * The rate bucket a request draws on, or null. Matched on the path as sent and as decoded,
 * so no spelling of a sign-in route escapes its bucket.
 */
export function rateBucket(method: string, pathname: string): RateBucket | null {
  const raw = pathname.split("/").filter(Boolean);
  const decoded = decodedParts(raw);
  for (const parts of decoded ? [raw, decoded] : [raw]) {
    const bucket = matchParts(parts)?.route.rateLimit?.[method];
    if (bucket) return bucket;
  }
  return null;
}
