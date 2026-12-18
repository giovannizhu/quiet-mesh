# Architecture

This page describes how Quiet Mesh is put together and where its security boundaries are. Terms in **bold** are defined in the [glossary](../GLOSSARY.md); the decisions behind the layout are recorded in [docs/adr](adr/). Examples use the documentation values `deadbeef00c0ffee` (Network ID), `deadbeef00` (Controller), `192.0.2.0/24` and `example.com`.

## The idea

ZeroTier's private Networks already contain a join-request workflow. When a device joins a private Network, the **Controller** creates a **Member** record with `authorized=false` and the device waits in `ACCESS_DENIED`. Quiet Mesh does not add a separate request system: a **Pending member** is a Member the Controller has not authorized yet. Approving one sets `authorized=true` on the Controller, and rejecting one deletes the Member. The Controller stays the only source of truth for Members, authorizations, managed IPs, names, routes and DNS.

## Components

```text
browser
  │  HTTPS, session cookie only
  ▼
UI + BFF                          Registry
  static Next.js export            Networks, owners, Setup links, Registry Audit events
  /api/* handlers (TypeScript)     (D1, or SQLite in Docker)
  │  fixed route map, bearer, X-ZT-Network-ID
  ▼
backend (zt_auth_api.py, Python standard library)
  Controller rules, Audit events, notifications, Online since   ── state.sqlite3
  │  loopback HTTP, authtoken.secret
  ▼
zerotier-one Controller (127.0.0.1:9993)
```

- **UI.** A static export. It talks only to its own origin's `/api/*` and never sees a bearer, a Controller token or a backend address. A mock client implements the same API for development and is excluded from production builds.
- **BFF.** The TypeScript request handlers in `web/functions` and `web/server/pages`. They own sessions, the **Registry**, **Setup links**, same-origin checks, rate limiting and the choice of backend for each Network. The same modules run on Cloudflare Pages Functions and, bundled with esbuild, in the Docker deployment's Node server.
- **Backend.** One Python file with no dependencies. It is the only component that holds the Controller's `authtoken.secret` and the only one that talks to the Controller. It enforces the Controller-facing rules (the **Protected member**, IP validation, the Network binding) and owns operational state: **Audit events** for Members, Network config and Notification channels, **Notification channels**, **Online since** periods, and the record of which Pending members were already announced ([ADR-0002](adr/0002-backend-owns-operational-state.md)).
- **Controller.** The host's own zerotier-one. Quiet Mesh never bundles or replaces it, and its management API stays on loopback.

## Two deployments

| | Docker deployment | Cloudflare deployment |
|---|---|---|
| UI and BFF | Node server in the container | Cloudflare Pages |
| Registry | `/data/registry.sqlite` behind a D1-shaped adapter | D1 |
| Backend | one, supervised by the Node server, `NETWORK_SCOPE=all` | one per Network, next to its Controller, `NETWORK_SCOPE=single` |
| BFF to backend | loopback, a bearer generated at every start and never stored | Cloudflare Tunnel, a per-Network bearer stored encrypted in D1 |
| Backend state | `/data/backend/state.sqlite3` | systemd `StateDirectory` (`/var/lib/zt-auth-api/state.sqlite3`) |

Both deployments run the same BFF and the same backend code, so every security rule exists once ([ADR-0001](adr/0001-two-deployments-different-network-binding.md), [ADR-0003](adr/0003-docker-container-runs-node-bff-and-python-backend.md)).

In the Cloudflare deployment each backend is a remote, separately credentialed origin, so each is **strictly bound to one Network**. The binding limits what a leaked bearer can reach. In the Docker deployment the backend sits next to the Controller and already holds its `authtoken.secret`, so binding it to one Network would add operational cost without adding isolation. One backend therefore serves every Network on that Controller, and the Registry records a local-backend marker instead of an encrypted origin and bearer.

## Roles and pages

- **Admin.** One per deployment. Manages the Registry lifecycle: add, label, disable and delete Networks; issue claim, reset and rebind Setup links; read Registry Audit events. The Admin session **cannot** call any Member API.
- **Network owner.** One password per Network. Manages that Network's Members, Network config and Notification channels. An owner session is bound to exactly one Network ID.

| Path | Purpose |
|---|---|
| `/` | Network directory: active Networks by **Public ref** with masked Network IDs (or a plain sign-in entry when `PUBLIC_DIRECTORY=false`) |
| `/access/<publicRef>` | Owner sign-in by Public ref; the full Network ID is revealed only after a correct password |
| `/network/<networkId>` | Owner sign-in and console for one Network |
| `/admin/login/`, `/admin/` | Admin sign-in and Registry management |
| `/setup/#token=…` | One-time claim, reset or rebind; the token sits in the URL fragment and is removed from the address bar as soon as the page reads it |
| `/admin/setup/#token=…` | One-time Admin Setup link (Docker deployment without `ADMIN_PASSWORD_HASH`) |

All Member operations go through `/api/network/<networkId>/*`. The browser can never choose an upstream origin, a bearer or a proxy path.

## Registry

The Registry is the only store for:

- Network state (`pending_claim`, `active`, `disabled`), the random Public ref, and the Admin's private label;
- the owner's PBKDF2-SHA-256 password verifier (100,000 iterations) and a password version;
- the per-Network backend origin and bearer, as AES-256-GCM ciphertext (Cloudflare deployment);
- Setup link hashes (SHA-256 only, never the token);
- Registry Audit events, without passwords, bearers, tokens, request bodies, Physical IPs or unmasked Network IDs;
- rate-limit counters, and in the Docker deployment the Admin password verifier when `ADMIN_PASSWORD_HASH` is unset.

D1 is used directly, with no cache in front: disabling a Network, changing a password version and consuming a one-time Setup link all need immediate, conditional writes. A state change and its Audit event are written in one atomic batch.

## Security boundaries

### Browser to BFF

- Separate cookies for the two roles: `__Host-zt_admin` and `__Host-zt_network`, with `HttpOnly`, `Secure` and `SameSite=Strict`. The HMAC signature covers the cookie name, the role and a strict payload, so renaming one cookie cannot turn it into the other. Sessions last at most 8 hours. With `INSECURE_HTTP=true` (Docker only) the cookies lose the `__Host-` prefix and `Secure`, and every page shows a warning.
- An owner session carries its Network ID and password version. Disabling, deleting or resetting the Network, or changing its password, invalidates existing sessions on their next request.
- Every mutating request must pass a same-origin `Origin` check. JSON bodies are streamed and capped at 8 KiB.
- Sign-in, Setup link inspection and use, and re-authentication are rate-limited to 10 attempts per 60 seconds for each route and caller. The caller address is stored only as an HMAC keyed with `SESSION_SECRET`. If the limiter's store is unavailable, those routes fail closed.
- Setup links are single-use: claim links last 24 hours, reset and rebind links 30 minutes, and Admin Setup links 30 minutes. A new link for the same Network and purpose revokes the previous one, and a conditional batch lets at most one concurrent use succeed.
- API responses carry `Cache-Control: no-store`.

### BFF to backend

- The BFF has a fixed allowlist of methods and paths. It is not a general proxy, and it rejects upstream redirects.
- A Network's backend origin must be a canonical HTTPS origin on port 443 whose hostname matches the operator's `UPSTREAM_HOST_SUFFIXES`. IP literals, `localhost`, `.local`, `.localhost` and `.internal` names are always refused, so a Network owner cannot point the BFF at arbitrary hosts.
- Origin and bearer are encrypted with AES-256-GCM before they reach D1. The additional authenticated data binds `APP_ENV` and the Network ID, so ciphertext cannot be moved between Networks or between Production and Preview. `NETWORK_CONFIG_KEY_V2` and `NETWORK_CONFIG_WRITE_VERSION` allow key rotation.
- Every upstream request carries `Authorization: Bearer …`, `User-Agent: zt-pages-backend/1.0`, `X-Caller: pages-backend`, `X-Request-ID` and `X-ZT-Network-ID`; a write from an owner route or the claim purge also carries `X-Actor: owner`, and the Admin delete purge `X-Actor: admin` (a role, not a person), for the backend Audit event. A successful response must echo the same `X-ZT-Network-ID`; a missing or different identity fails closed.
- Claim and rebind first call `GET /v1/network` and accept the backend only if it reports the expected Network ID. The Controller Node ID and usable IP range it reports are stored with the Network.

### Backend to Controller

- The backend binds only to loopback and calls the Controller only through a loopback `ZT_HOST`. It compares the bearer in constant time and requires at least 32 bytes.
- Scoped requests carry `X-ZT-Network-ID`. A request for a Network outside the backend's scope is rejected before any Controller call, and `REQUIRE_NETWORK_ID_HEADER=true` (always on in the multi-Network scopes) also rejects a missing header.
- The Member that is the Controller itself is the Protected member. It cannot be deauthorized, renamed away or deleted, and it is always shown as online.
- A fixed IP must lie in the Network's usable range and must not already be held by another Member. Node IDs, names and Network config fields are validated before any write.
- Telemetry (Online, **Direct / Relayed**, last handshake, **Physical IP**) comes from the Controller's peer table, cached for at most 5 seconds. Physical IPs are shown to the owner but never stored or logged.

### Backend to the outside world

- The backend's only outbound calls besides the Controller are notifications: webhooks, which may carry an HMAC-SHA256 signature, and the Telegram Bot API. A webhook target must be public HTTPS unless `NOTIFY_ALLOW_PRIVATE_TARGETS=true`. The name is resolved and checked before connecting, and redirects are not followed.
- Webhook URLs, signing keys and bot tokens never leave the backend. The API returns them masked or not at all, and they never reach the Registry or the browser.
- In the Cloudflare deployment the systemd unit adds a second layer: `DynamicUser`, `ProtectSystem=strict`, no capabilities, a system-call filter and an `IPAddressDeny=` list for private ranges. The host opens no inbound port, and the Tunnel connector uses a token scoped to its own tunnel.
- In the Docker deployment the container runs with a read-only root filesystem, `cap_drop: ALL` and `no-new-privileges`, mounts the authtoken read-only, and listens on `127.0.0.1` by default.

## What is never stored where

| Secret | Lives in | Never in |
|---|---|---|
| Controller `authtoken.secret` | Controller host, read by the backend only | BFF, Registry, browser |
| Backend bearer | backend host; D1 as ciphertext (Cloudflare) or process memory (Docker) | browser, logs |
| Owner and Admin passwords | nowhere; only PBKDF2 verifiers are kept | Registry plaintext, logs |
| Setup link tokens | the link itself | Registry (hash only), server logs (fragment) |
| Notification channel secrets | backend state database | Registry, browser, Audit events |

## Further reading

- [API contract](../api/api-contract.md): every backend endpoint and capability.
- [Cloudflare deployment](cloudflare-deployment.md): Pages, D1, Tunnel and the backend unit.
- [README](../README.md#security-model): the security model in short, and the Docker deployment.
