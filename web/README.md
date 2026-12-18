# Quiet Mesh

Quiet Mesh is a bilingual, multi-network ZeroTier administration console. Next.js App Router exports the static UI to `out/`; Cloudflare Pages Functions provide same-origin sessions and an allowlisted BFF; Cloudflare D1 is the authority for the network registry and per-network security state.

This directory is used by both deployments: Cloudflare Pages runs the BFF as Pages Functions, and the Docker deployment bundles the same handlers into `server/docker` (see [ADR-0003](../docs/adr/0003-docker-container-runs-node-bff-and-python-backend.md)). Deployment steps are in the [README](../README.md) and the [Cloudflare deployment guide](../docs/cloudflare-deployment.md).

## Routes

| Route | Purpose |
|---|---|
| `/` | Public directory of active networks. It returns masked Network IDs and opaque public references only. |
| `/access/{publicRef}` | Network-owner login without exposing the full Network ID in the public directory URL. |
| `/network/{networkId}` | Password-scoped member console for one network. |
| `/admin/login/` | Global administrator login. |
| `/admin/` | Private registry for adding, labeling, enabling, disabling, deleting, and issuing setup links for networks. |
| `/setup/#token=…` | One-time claim, password-reset, or backend-rebind flow. The token stays in the URL fragment and is submitted explicitly by the client. |
| `/login` | Compatibility redirect to `/admin/login/`. |

Member APIs are scoped under `/api/network/{networkId}/*`. The Pages BFF sends the selected Network ID to the backend as `X-ZT-Network-ID` and rejects a response whose network identity does not match.

Optional features follow the backend's `capabilities` list from `GET /v1/network`. `GET /api/network/{networkId}/capabilities` reports it to the console (an older backend without the field reports `[]`). `GET /api/network/{networkId}/audit` accepts only the whitelisted `type`, `since`, `until`, `nodeId`, `cursor` and `limit` parameters and returns one newest-first timeline: member events from `/v1/audit` (read only when the backend declares `audit`) merged with this Network's owner-relevant Registry events. The `cursor` is opaque and keyset-based per source, so events recorded between pages never shift later pages. `memberAudit` is `available`, `unsupported` (no `audit` capability) or `unavailable` (backend unreachable or malformed); in the last two cases the page still carries the Registry events. Notification channel events from the backend (`channel.*`) come through the same member stream with `source: "channel"`, their `channelId` and, for a failed delivery, a `reason`; their `nodeId` is null unless a Pending member was not announced. Channel types are never forwarded to a backend that does not declare `notifications`. Both routes accept only that network's owner session, so an administrator session gets `401`. `GET`/`POST /api/network/{networkId}/notifications`, `PATCH`/`DELETE /api/network/{networkId}/notifications/{channelId}` and `POST .../{channelId}/test` (owner session only, `notifications` capability required) whitelist the channel fields and proxy to `/v1/notifications/channels`; the backend never returns a webhook URL or signing key, only `urlSummary` and `hmacKeySet`. `GET /api/admin/audit` (Admin session only; an owner session gets `401`) lists Registry events across every Network with `type`, `since`, `until`, `cursor` and `limit`, never calling a backend.

## Data and secret boundaries

D1 stores:

- network lifecycle state and private administrator labels;
- network-owner password verifiers;
- one-time setup grant hashes and expiry;
- encrypted upstream origin and BFF bearer configuration;
- masked audit references and authentication rate-limit counters.

The upstream origin and bearer are encrypted with AES-256-GCM before they enter D1. Additional authenticated data binds each ciphertext to its application environment and Network ID. The encryption key remains a Pages secret; the browser never receives the plaintext configuration.

Production and Preview each require these encrypted Pages secrets (the full list of settings is in the [Cloudflare deployment guide](../docs/cloudflare-deployment.md#pages-settings)):

- `ADMIN_PASSWORD_HASH`
- `NETWORK_CONFIG_KEY_V1`
- `SESSION_SECRET`

Optional plain variables: `PUBLIC_DIRECTORY` (default `true`; `false` makes the home page a sign-in entry and `/api/public/networks` return 404). `INSECURE_HTTP` applies only to the Docker deployment and is ignored here.

Do not place secret values in `wrangler.toml`, `.env`, client bundles, logs, or documentation. Local Pages development uses an uncommitted `.dev.vars`.

## Local development

Install dependencies and run the contract-faithful mock UI:

```bash
pnpm install
pnpm dev
```

The mock mode includes multi-network directory, administrator, setup, and member-management flows without contacting any backend.

For the complete local Pages runtime, configure an uncommitted `.dev.vars`, initialize the local D1 database, build the static export, and start Pages:

```bash
pnpm exec wrangler d1 migrations apply NETWORKS_DB --local
pnpm build
pnpm pages:dev:https
```

`pnpm dev:live` selects the live HTTP client, but it is useful only when Pages Functions are available at the same origin.

## Verification

Run the full frontend verification and browser suite:

```bash
pnpm verify
pnpm test:e2e
pnpm exec wrangler pages functions build
```

`pnpm verify` runs ESLint, TypeScript, unit/component/Functions tests, the production static build, export assertions, and the client secret scan.

## Deployment

Apply D1 migrations before deploying code that depends on them:

```bash
pnpm exec wrangler d1 migrations apply NETWORKS_DB --remote
pnpm exec wrangler d1 migrations apply NETWORKS_DB --env preview --remote
```

Build once, deploy a Preview branch, run authenticated smoke tests, and then promote the same source state to the production branch:

```bash
pnpm build
pnpm exec wrangler pages deploy out --project-name quiet-mesh --branch preview
pnpm exec wrangler pages deploy out --project-name quiet-mesh --branch main
```

Pages chooses Production or Preview bindings from the deployment environment. Keep the three required secrets independently configured in both environments.

Visual design decisions live in `DESIGN.md`. The architecture and security boundaries are described in [docs/architecture.md](../docs/architecture.md).
