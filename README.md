# Quiet Mesh (静域)

[![CI](https://github.com/giovannizhu/quiet-mesh/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/giovannizhu/quiet-mesh/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/tag/giovannizhu/quiet-mesh?sort=semver&label=release)](https://github.com/giovannizhu/quiet-mesh/pkgs/container/quiet-mesh)

[简体中文](README.zh-CN.md)

A console for self-hosted ZeroTier controllers. Devices join a private Network, the Network owner approves them, and the console shows who is connected and how.

![Member console with a Pending member, online state, Online since and path type](docs/screenshots/members.png)

## Contents

- [Why Quiet Mesh](#why-quiet-mesh)
- [Features](#features)
- [Two deployments](#two-deployments)
- [How it works](#how-it-works)
- [Requirements and compatibility](#requirements-and-compatibility)
- [Quick start (Docker)](#quick-start-docker)
- [Walkthrough: the first hour](#walkthrough-the-first-hour)
- [Configuration](#configuration)
- [Backup and restore](#backup-and-restore)
- [Security model](#security-model)
- [FAQ and troubleshooting](#faq-and-troubleshooting)
- [Roadmap](#roadmap)
- [Contributing](#contributing)
- [Reporting a vulnerability](#reporting-a-vulnerability)
- [License](#license)

## Why Quiet Mesh

When you run your own ZeroTier Controller, Members are managed through its local JSON API on the Controller host, usually with `curl` and the `authtoken.secret`. That token controls every Network on the Controller, so it cannot be handed to the people who run each Network, and nothing records who approved or changed what. Quiet Mesh puts a web console in front of the Controller. One Admin decides which Networks the console manages. Each Network gets its own Network owner with a separate password, who approves Pending members, edits the Network config and receives alerts, without ever seeing the Controller token or the other Networks. The Controller stays the only source of truth: the console does not create Networks or keep a second copy of Members, and losing its state never disconnects a device.

## Features

### For a Network owner

- **Member table.** Approve or reject Pending members, which wait in their own queue at the top; rename Members, pin a managed IP, deauthorize or delete them. Every column sorts, search covers name, Node ID and IP, and a status filter shows online, offline or unknown Members. The table refreshes every 15 seconds while the tab is visible, keeps your sort, filter and scroll position, and auto-refresh can be switched off. An **Add device** sheet shows the `zerotier-cli join` command for the Network.
- **Detail drawer.** Clicking a Member row in the table—or a Member's name in Connectivity, Audit or Network config—opens a drawer with its Node ID, managed IP, authorization and join time; its status, Online since, last seen, latency, Direct/Relayed path and client version; the manage actions, with an inline confirmation before deauthorizing or deleting (authorizing a Pending member from the drawer also applies any unsaved name or fixed-IP edits); and its 20 most recent Audit events. The Member's Physical IP appears only in a Diagnostics section that stays collapsed until you open it.
- **Online since.** When a Member's current unbroken online period began, as seen by the backend's own polling every 30 seconds. It is shown in the table, the drawer and the CSV, and restarts from the next backend start.
- **Network config.** View and edit IP pools, routes, DNS, IPv4 and IPv6 assignment modes, MTU, multicast limit, broadcast and the Network name. **Review changes** shows a diff before saving, the save is rejected if someone else changed the config in the meantime, and the Controller is read back afterwards. Edits that would drop the managed subnet's route, put a pool outside every route, leave DNS incomplete or strand an authorized Member's IP are refused, and the affected Members are listed. Flow rules, capabilities and tags are shown read-only.
- **Connectivity.** Which Members reach the Controller directly and which are relayed through a Root, as a Direct/Relayed ratio of online Members and per Member with latency and client version, plus the Roots (Planets and Moons) the Controller uses, with their endpoints, latency and whether they are reachable. It shares the last-updated timestamp and auto-refresh switch with the Member table, and clicking any Member's name opens its detail drawer.
- **Notifications.** When a new Pending member appears, every enabled Notification channel gets a plain-text message with the Network name, Node ID, client version and first-seen time, plus a link to the console when `PUBLIC_URL` is set. A channel is either a webhook (Slack, Discord or any HTTP receiver, optionally signed with an `X-Quiet-Mesh-Signature` HMAC-SHA256 header) or a Telegram chat through your own bot. Up to 10 channels per Network, each with its own message language, an on/off switch, a **Send test message** button and the result of its last delivery. Messages never contain Physical IPs, managed IPs or Member names.
- **Audit.** The **Audit** console tab opens the Network's history: Member changes, Network config edits, Notification channel changes and failed deliveries, merged with the Registry events that concern the owner (password changed, claim, reset or rebind link used). Each row says **By** whom: Owner, Admin or System. That is a role, not a person, since a Network has one shared owner password. Filter by grouped event type and by the last 24 hours, 7 days, 30 days or all time; clicking a Member's name opens its detail drawer. Member events are kept for 180 days or 5000 per Network. Events record only the names of changed fields, never names, IPs or secrets.
- **CSV export.** Exports the filtered, sorted rows: name, Node ID, managed IP, state, authorized, last seen, latency, client version and, when the backend provides it, Online since. Values are machine-readable, the headers follow the UI language, and cells are guarded against spreadsheet formula injection. Physical IP is never exported.
- **Owner settings.** Change the Network password, which signs out every other session of that Network. In the Cloudflare deployment, rotate the backend bearer.
- **Navigation and safeguards.** Underlined console tabs switch between Members, Audit, Network config, Connectivity and Notifications. Outside text inputs and dialogs, `/` focuses Member search, `r` refreshes and `1`–`5` switch tabs. Switching tabs with unsaved Network config or Notification channel edits asks before discarding them, and signing out asks for confirmation.

### For the Admin

- **Registry.** In the Docker deployment every Network on the Controller is listed, and the ones the console does not manage yet show **Not enabled**. In the Cloudflare deployment the Admin adds a Network by its ID. Each Network can carry a private label that only the Admin sees, and can be disabled, enabled again or deleted (after typing the full Network ID). Search by Network ID or private label and filter by status (active, pending claim, disabled or not enabled), with aligned desktop column headers and separated destructive actions. Deleting also removes the Network's Notification channels from its backend.
- **Setup links.** One-time links for the Network owner: claim (24 hours), reset a lost owner password (30 minutes) and, in the Cloudflare deployment, rebind a moved backend (30 minutes). A link is shown once with a copy button (visible confirmation and a plain-HTTP fallback when the Clipboard API is unavailable), a new link revokes the previous unused one, and an unused link can be revoked. Issuing a link and deleting a Network both ask for the Admin password again. In the Docker deployment, **Claim it myself** opens the claim page in the Admin's own browser.
- **Registry audit.** `/admin/audit/` lists Registry lifecycle and Setup link events across all Networks, each marked with who did it (Owner, Admin or System), with the same filters. The Admin never sees Members or Network config.
- **Public directory.** With `PUBLIC_DIRECTORY=true` the home page lists the enabled Networks under a random Public ref with masked Network IDs. Otherwise it is a sign-in page where the Network ID is typed.

### For everyone

- Chinese and English text, switchable from the page header; system, light and dark themes; password visibility toggles; responsive layouts down to 360px phones, with wrapping console tabs, compact member rows and a middle-truncated Network ID in the top bar that preserves both the Controller prefix and the unique trailing hex digits.

| | |
|---|---|
| ![Member detail drawer](docs/screenshots/member-drawer.png) | ![Connectivity panel with Direct/Relayed ratio and Roots](docs/screenshots/connectivity.png) |
| ![Network config view](docs/screenshots/network-config.png) | ![Member console in the dark theme](docs/screenshots/members-dark.png) |

Screenshots come from the built-in mock mode and show only documentation values.

## Two deployments

| | Docker deployment | Cloudflare deployment |
|---|---|---|
| Runs | One container next to zerotier-one | Cloudflare Pages + D1, and one backend per Network behind a Cloudflare Tunnel |
| Networks | Every Network on the co-located Controller, discovered automatically | One backend strictly bound to each Network |
| Registry | SQLite on the `data` volume | D1 |
| Guide | [Quick start](#quick-start-docker) below | [docs/cloudflare-deployment.md](docs/cloudflare-deployment.md) |

Both run the same UI, the same BFF handlers and the same backend, and keep the same roles: one **Admin** who manages the Registry, and a **Network owner** per Network who manages its Members. How the pieces fit together, and where the security boundaries are, is in [docs/architecture.md](docs/architecture.md). Vocabulary lives in [GLOSSARY.md](GLOSSARY.md).

## How it works

ZeroTier's private Networks already have a join-request workflow: a device that joins becomes a Member with `authorized=false` and waits. A Pending member is exactly that Member. Approving it sets `authorized=true` on the Controller, and rejecting it deletes the Member. Quiet Mesh adds no request system and no copy of the Member list of its own.

Both deployments have the same four components. The browser talks only to the BFF on its own origin. The BFF owns sessions, the Registry and Setup links, and forwards a fixed list of routes to the backend. The backend is the only component that holds the Controller's `authtoken.secret` and the only one that talks to the Controller. The diagrams show where each boundary sits; [docs/architecture.md](docs/architecture.md) describes them in full.

### Docker deployment

```mermaid
flowchart TB
  browser["Browser<br/>holds only a session cookie"]
  subgraph host["Controller host"]
    subgraph container["quiet-mesh container: host networking, read-only root filesystem, no capabilities"]
      bff["UI + BFF, Node.js<br/>127.0.0.1:8380 by default"]
      registry[("Registry<br/>/data/registry.sqlite")]
      backend["backend, zt_auth_api.py<br/>NETWORK_SCOPE=all, 127.0.0.1:8381 by default"]
      bstate[("backend state<br/>/data/backend/state.sqlite3")]
    end
    zt["zerotier-one Controller<br/>127.0.0.1:9993"]
  end
  targets["webhook receivers, Telegram Bot API"]
  browser -->|"session cookie, same-origin writes"| bff
  bff --- registry
  bff -->|"loopback, fixed route list,<br/>bearer generated at every start, X-ZT-Network-ID"| backend
  backend --- bstate
  backend -->|"loopback HTTP, authtoken.secret mounted read-only"| zt
  backend -.->|"notifications only"| targets
```

One backend serves every Network on the co-located Controller, but each request is still scoped to one Network ID, checked before the Controller is touched ([ADR-0001](docs/adr/0001-two-deployments-different-network-binding.md)). The Node server supervises the backend: if the backend exits, the Node server exits too and the container's restart policy brings both back ([ADR-0003](docs/adr/0003-docker-container-runs-node-bff-and-python-backend.md)).

### Cloudflare deployment

```mermaid
flowchart TB
  browser["Browser<br/>holds only a session cookie"]
  subgraph cf["Cloudflare"]
    pages["Cloudflare Pages<br/>UI + BFF"]
    d1[("D1 Registry<br/>backend origin and bearer encrypted with AES-256-GCM")]
    tunnel["Cloudflare Tunnel"]
  end
  subgraph host["Controller host, one per Network"]
    backend["backend, zt_auth_api.py<br/>NETWORK_SCOPE=single, 127.0.0.1:8090<br/>systemd DynamicUser"]
    bstate[("backend state<br/>/var/lib/zt-auth-api/state.sqlite3")]
    zt["zerotier-one Controller<br/>127.0.0.1:9993"]
  end
  targets["webhook receivers, Telegram Bot API"]
  browser -->|"HTTPS, session cookie"| pages
  pages --- d1
  pages -->|"HTTPS, per-Network bearer,<br/>X-ZT-Network-ID echoed in every response"| tunnel
  tunnel -->|"cloudflared on the host, no inbound port"| backend
  backend --- bstate
  backend -->|"loopback HTTP, authtoken.secret"| zt
  backend -.->|"notifications only"| targets
```

Each backend is a remote, separately credentialed origin, so it is strictly bound to one Network: it serves only its configured Network ID, and the BFF fails closed when a response carries a different one. Setup is in [docs/cloudflare-deployment.md](docs/cloudflare-deployment.md).

## Requirements and compatibility

| | |
|---|---|
| **Docker deployment** | A Linux host running zerotier-one as the Controller of at least one Network (or the optional `zerotier` Compose profile), and Docker with Compose v2. [docs/controller-setup.md](docs/controller-setup.md) sets up the Controller and its first Network. The container uses host networking. Running a published image through `compose.override.yaml` needs Compose 2.24 or later for `!reset`. |
| **Image architectures** | `linux/amd64` and `linux/arm64`. The release workflow smoke-tests the amd64 image against a fake Controller before publishing; the arm64 image is built but not run in CI. |
| **Inside the image** | Node.js 24 for the UI and BFF, Python 3.12 for the backend. zerotier-one is not included. |
| **Cloudflare deployment** | A Cloudflare account with Pages and D1. Each backend host needs Linux with systemd, Python 3.11 or newer (standard library only), zerotier-one as the Network's Controller ([docs/controller-setup.md](docs/controller-setup.md)) and `cloudflared` at `/usr/bin/cloudflared`. Building the console needs Node.js 24 and pnpm 10. |
| **ZeroTier** | Quiet Mesh uses zerotier-one's local API on `127.0.0.1:9993`. Reading the peer table (Direct/Relayed, latency, Roots) was checked against the peer JSON of ZeroTierOne 1.16, and the backend tests use peer data with 1.14 and 1.16 version numbers. The optional `zerotier` profile runs `zerotier/zerotier:1.14.2`. Other versions have not been tested. |
| **Browsers** | The browser tests (`pnpm test:e2e`, run locally, not in CI) use Chromium at desktop, tablet and phone widths, with axe accessibility checks. Other browsers are not tested. Session cookies need HTTPS or `localhost` unless `INSECURE_HTTP=true`. |

## Quick start (Docker)

You need a Linux host running zerotier-one with at least one Network created on its Controller (the console manages Networks, it does not create them), and Docker with Compose v2. No Controller yet? The [Controller setup guide](docs/controller-setup.md) takes you from a bare host to a Network with its first device, including the `create-network` command and backing up the Controller identity. zerotier-one is not in the image: the container uses host networking, reaches the Controller's local API at `127.0.0.1:9993`, and needs only its `authtoken.secret`, mounted read-only.

```bash
git clone <this repository> quiet-mesh && cd quiet-mesh
docker compose up -d --build
docker compose logs quiet-mesh      # shows the one-time Admin Setup link
```

1. **Admin Setup link.** On first start the container logs a one-time link, valid for 30 minutes, where you choose the Admin password. An unused link is replaced on every restart; once used, no link is ever generated again. To provision the password instead, set `ADMIN_PASSWORD_HASH` (see [Configuration](#configuration)).
2. **Reach the console.** It listens on `127.0.0.1:8380`. Session cookies are `Secure`, so browsers keep them only over HTTPS or on `localhost`: put a TLS reverse proxy in front and set `PUBLIC_URL` to its origin, or open an SSH tunnel (`ssh -L 8380:127.0.0.1:8380 host`) and browse `http://localhost:8380`. If you reach the console only over your ZeroTier Network, `INSECURE_HTTP=true` makes plain HTTP work and shows a permanent warning banner.
3. **Enable a Network.** Every Network on the Controller is listed as not enabled (未启用). Enabling one issues a Setup link for its Network owner, who only chooses a password. If you are the owner too, follow claim it myself (由我认领); the Admin and owner passwords stay separate.

No Controller on the host yet? `docker compose --profile zerotier up -d --build` also runs the official `zerotier/zerotier` image; set `ZT_AUTHTOKEN=./zerotier-one/authtoken.secret` in `.env` first. A Controller without a Network gets one with `docker compose exec quiet-mesh node /app/server.mjs create-network --name <name> --subnet <ipv4-subnet>` ([details](docs/controller-setup.md#4-creating-a-network)).

**Released images.** Tagged releases are published for `linux/amd64` and `linux/arm64` as `ghcr.io/giovannizhu/quiet-mesh`, tagged `1.0.0`, `1.0`, `1` and `latest`. To run one instead of building, add a `compose.override.yaml` (Compose 2.24 or later):

```yaml
services:
  quiet-mesh:
    image: ghcr.io/giovannizhu/quiet-mesh:1
    build: !reset null
```

**Upgrades.** Pull or rebuild and `docker compose up -d`. The Registry and backend state databases migrate automatically on start; a database written by a newer release makes the container refuse to start rather than downgrade it.

## Walkthrough: the first hour

This walks through the Docker deployment from an empty `data` volume. To look around first without a Controller, run the console in mock mode (`cd web && pnpm install && pnpm dev`, see [CONTRIBUTING.md](CONTRIBUTING.md#run-the-console-in-mock-mode)).

**The Admin**

1. **Start the container** with `docker compose up -d --build`, then read the Admin Setup link from `docker compose logs quiet-mesh`. Without `PUBLIC_URL` the link points at `http://127.0.0.1:8380`; replace the host and port with the address you actually use.
2. **Set the Admin password** (12 to 128 characters) on that page within 30 minutes. Afterwards sign in at `/admin/login/`.
3. **Enable a Network.** The Registry lists every Network on the Controller as **Not enabled**. **Enable** registers one and offers a claim Setup link, valid for 24 hours and shown only once.
4. **Hand over the Setup link** to the Network owner through a private channel. If you are the owner yourself, use **Claim it myself**, and choose an owner password that differs from the Admin password.

**The Network owner**

5. **Claim the Network.** Open the Setup link and choose the Network password. In the Docker deployment that is all a claim asks for. The console then opens at `/network/deadbeef00c0ffee`, and later sign-ins go there (or through the home page when `PUBLIC_DIRECTORY=true`).
6. **Approve a Pending member.** **Add device** shows `zerotier-cli join deadbeef00c0ffee`. Run it on the device, and the device appears in the **Pending approval** queue. **Approve** it, optionally with a name and a fixed IP from the managed subnet, or **Reject** it, which deletes the Member (it can join again; rejecting is not a block).
7. **Add a notification channel.** Under **Notifications**, use **Add webhook** (a public HTTPS URL and an optional signing key) or **Add Telegram** (a bot token from BotFather and a chat ID), then **Send test message**. Set `PUBLIC_URL` if the messages should link to the console.
8. **Edit the Network config.** Under **Network config**, choose **Edit**, change for example the DNS servers or an IP pool in `192.0.2.0/24`, check the diff in **Review changes**, and save.
9. **Check the Audit view.** The approval, the new channel and the config edit are all listed, each marked **By: Owner**.

From here: [Configuration](#configuration) for TLS and settings, [Backup and restore](#backup-and-restore) before you rely on it, and [docs/cloudflare-deployment.md](docs/cloudflare-deployment.md) for the Cloudflare deployment, where a claim also asks for the backend origin and bearer.

## Configuration

Every setting is optional. Put the ones you change in `.env` next to `compose.yaml` (`.env.example` lists them). Settings marked *override* are read by the container but not forwarded by `compose.yaml`; set them under `services.quiet-mesh.environment` in a `compose.override.yaml`.

| Setting | Default | Meaning |
|---|---|---|
| `PUBLIC_URL` | unset | The console's external origin, such as `https://mesh.example.com`. Used for the logged Admin Setup link and for the link in notification messages (unset: messages carry no link). Origin only: no path, query or credentials. |
| `PUBLIC_DIRECTORY` | `false` | `true` lists enabled Networks (with masked Network IDs) on the anonymous home page. Off, the home page is a sign-in entry where the Network ID is typed. |
| `INSECURE_HTTP` | `false` | `true` drops the `Secure` attribute and the `__Host-` prefix from session cookies so login works over plain HTTP, and shows a warning on every page. Passwords and sessions then cross the network in clear text: use it only over a trusted Network. |
| `TRUSTED_PROXIES` | unset | Comma-separated IP addresses of your reverse proxies, such as `127.0.0.1`. Only for a request whose socket peer is one of them, the sign-in rate limit keys on the right-most `X-Forwarded-For` entry that is not itself a listed proxy. Unset, it keys on the socket peer, so behind a proxy every client shares one limit. List only proxies that overwrite or append `X-Forwarded-For`. |
| `ADMIN_PASSWORD_HASH` | unset | The Admin password verifier; set, it replaces the Admin Setup link. Generate it with `docker run --rm -i quiet-mesh:local hash-password` (type the password, 12 to 128 characters, then Ctrl-D) and keep the single quotes in `.env`, since the value contains `$`. |
| `SESSION_SECRET` | generated | Signs session cookies, at least 32 characters. Unset, one is generated on first start and kept at `/data/session-secret`. |
| `SESSION_TTL_SECONDS` | `28800` | Session lifetime in seconds, at most 8 hours (larger or invalid values fall back to 8 hours). *override* |
| `LISTEN_HOST` | `127.0.0.1` | Address the console binds on the host (host networking). |
| `PORT` | `8380` | Console port. |
| `BACKEND_PORT` | `8381` | Loopback port of the co-located backend; change it if the host already uses 8381. Must differ from `PORT`. |
| `ZT_HOST` | `http://127.0.0.1:9993` | The Controller's local API; must be a loopback HTTP URL. |
| `ZT_AUTHTOKEN` | `/var/lib/zerotier-one/authtoken.secret` | Host path of the Controller's `authtoken.secret`, mounted read-only (compose only). |
| `NOTIFY_ALLOW_PRIVATE_TARGETS` | `false` | `true` allows `http://` and private, loopback and link-local webhook targets, for receivers on your LAN (Home Assistant, ntfy). Off, targets must be public HTTPS, every resolved address must be public, and redirects are refused. |
| `NOTIFY_COOLDOWN_SECONDS` | `3600` | The same Node ID is not announced again within this many seconds (60 to 604800). |
| `POLL_INTERVAL_SECONDS` | `30` | Seconds between backend polls that detect new Pending members and track Online since (5 to 3600). *override* |
| `ONLINE_WINDOW_MS` | `120000` | A Direct Member counts as online while its last received packet is newer than this (1000 to 3600000). *override* |
| `PEER_CACHE_MS` | `5000` | How long one read of the Controller's peer table is reused (0 to 5000). *override* |
| `CLOCK_SKEW_TOLERANCE_MS` | `5000` | Peer timestamps up to this far in the future are accepted as now (0 to 60000). *override* |
| `UPSTREAM_TIMEOUT_SECONDS` | `5` | Timeout of each backend call to the Controller (1 to 30). *override* |
| `CLIENT_TIMEOUT_SECONDS` | `10` | Socket timeout for connections to the backend (1 to 60). *override* |

The Cloudflare deployment has its own settings, including the upstream allowlist `UPSTREAM_HOST_SUFFIXES` (which backend hostnames a Network may be bound to), `PUBLIC_DIRECTORY` (on by default there), and the backend's `PUBLIC_URL` and `NOTIFY_ALLOW_PRIVATE_TARGETS`; `INSECURE_HTTP` does not apply. See [docs/cloudflare-deployment.md](docs/cloudflare-deployment.md#pages-settings).

## Backup and restore

Quiet Mesh keeps its own state next to, not inside, the ZeroTier Controller. Losing it **never affects the ZeroTier Network itself**: the Controller keeps every Network, Member, authorization, managed IP, name, route and DNS setting in its own directory (`/var/lib/zerotier-one`), devices stay connected, and the console shows them again as soon as it is set up anew. Back up zerotier-one's directory separately; that is the Controller's state, not Quiet Mesh's, and it holds the Controller identity, which nothing can replace. [Backing up the Controller identity](docs/controller-setup.md#3-backing-up-the-controller-identity) lists the files and how to restore them.

In the Docker deployment everything lives on the `data` volume:

| File | Holds |
|---|---|
| `registry.sqlite` | The Registry: which Networks are enabled, Network owner password verifiers, public refs and private labels, pending Setup links, Registry Audit events, and the Admin password verifier when it was set through the Admin Setup link |
| `backend/state.sqlite3` | Member, Network config and Notification channel Audit events (180 days or 5000 per Network), Notification channels **including webhook URLs, HMAC keys and Telegram bot tokens**, Online since periods, and which Pending members were already announced |
| `session-secret` | The generated `SESSION_SECRET` |

Losing the volume loses all of that: the **Registry** (every Network is back to not enabled and owners must claim again with new Setup links; the Admin password must be set again through a new Admin Setup link unless you use `ADMIN_PASSWORD_HASH`), the **Audit** history, the **Notification channels** (recreate them; Members already pending then are not re-announced), and **Online since** (which restarts from the next start anyway), and everyone is signed out.

Back up by copying the volume while the container is stopped. Treat the archive as a secret.

```bash
docker compose stop quiet-mesh
docker run --rm -v quiet-mesh_data:/data:ro -v "$PWD":/backup debian:trixie-slim \
  tar -czf /backup/quiet-mesh-data.tar.gz -C /data .
docker compose start quiet-mesh
```

`quiet-mesh_data` is `<compose project>_data`; `docker volume ls` shows the exact name. To restore, replace the volume's contents with the archive while the container is stopped:

```bash
docker compose stop quiet-mesh
docker run --rm -v quiet-mesh_data:/data -v "$PWD":/backup:ro debian:trixie-slim \
  sh -c 'find /data -mindepth 1 -delete && tar -xzf /backup/quiet-mesh-data.tar.gz -C /data'
docker compose start quiet-mesh
```

A backup from an older release is migrated forward on start; one from a newer release is refused.

**Claiming clears a Network's notification config.** Each claim starts the Network from a clean slate: once the claim is saved, the console deletes every Notification channel its backend still holds for that Network (Audit `channel.deleted`, reason `network_claimed`). Restoring a Registry older than the backend state, or moving a backend to another console and claiming its Networks there, therefore removes their existing channels; recreate them after the claim. Reset and rebind keep the channels. If the backend cannot confirm the purge within 5 seconds, the claim still succeeds and the owner is warned that old channels may remain.

For the Cloudflare deployment, see [Backup and restore](docs/cloudflare-deployment.md#backup-and-restore) in its guide: the backend state lives in the unit's `StateDirectory` and the Registry in D1.

## Security model

- **The browser holds only a session cookie.** The Controller's `authtoken.secret` never leaves the host; the backend bearer stays inside the BFF (encrypted in D1 in the Cloudflare deployment, generated per start in Docker). The BFF serves a fixed list of routes, never an arbitrary proxy, and refuses redirects.
- **Two separate roles.** The Admin manages the Registry and cannot read or change Members or Network config; a Network owner manages exactly one Network. They use different cookies, and each is refused by the other's endpoints (`401`). Changing, resetting or disabling a Network invalidates its owner sessions immediately.
- **Network binding.** In the Cloudflare deployment each backend serves exactly one Network and every response must echo its Network ID. In the Docker deployment one backend serves the whole co-located Controller, but every request is still scoped to one Network ID that is checked before the Controller is touched ([ADR-0001](docs/adr/0001-two-deployments-different-network-binding.md)).
- **Loopback only.** The backend refuses to bind anything but loopback and to reach a Controller anywhere but loopback.
- **The Controller cannot lock itself out.** The Protected member (the Controller's own node) cannot be deauthorized, deleted or renumbered. Network config edits that would drop the managed subnet's route, put a pool outside every route, or strand an authorized Member's IP are refused. Flow rules and the private/public switch are not editable.
- **Physical IP stays out of sight.** A Member's transport address appears only in the collapsed diagnostics of the detail drawer: never in the table, search, CSV, connectivity panel, notifications or Audit events.
- **Secrets are write-only.** Webhook URLs, HMAC keys and Telegram bot tokens are never returned once saved. Audit events record only changed field names, never names, IPs, passwords, tokens or request bodies.
- **No SSRF by default.** Webhooks go only to public HTTPS addresses, pinned to the vetted IP, with no proxy and no redirects, unless `NOTIFY_ALLOW_PRIVATE_TARGETS=true`.
- **Request hygiene.** Every mutation must come from the same origin; JSON bodies are capped at 8 KiB; login and Setup link endpoints are rate-limited (10 attempts per minute per caller). Setup links are one-time and stored only as hashes: 24 hours for a claim, 30 minutes for reset, rebind and the Admin Setup link.
- **Container.** Read-only root filesystem, every capability dropped and `no-new-privileges`. It runs as root inside the container only so it can read the root-owned `authtoken.secret`.

Found a vulnerability? See [Reporting a vulnerability](#reporting-a-vulnerability).

## FAQ and troubleshooting

### Sign-in does not stick over plain HTTP

Session cookies are `Secure` and use the `__Host-` prefix, so browsers keep them only over HTTPS or on `localhost`. Put a TLS reverse proxy in front and set `PUBLIC_URL` to its origin, or open an SSH tunnel (`ssh -L 8380:127.0.0.1:8380 host`) and browse `http://localhost:8380`. If you reach the console only over a trusted Network, `INSECURE_HTTP=true` (Docker deployment only) makes plain HTTP work, sends passwords and sessions in clear text, and shows a warning on every page.

### Webhook deliveries fail with `dns_failed`

This happens in the Cloudflare deployment when `/etc/resolv.conf` on the backend host names a private DNS resolver directly (a LAN router, a cloud VPC resolver). The backend's systemd unit blocks private address ranges with `IPAddressDeny=`, which also blocks that resolver. Add a drop-in with `sudo systemctl edit zt-auth-api.service` containing `IPAddressAllow=<resolver>` under `[Service]`. The systemd-resolved stub at `127.0.0.53` is loopback and works as is. A webhook receiver on a private address needs the same drop-in for its own address, in addition to `NOTIFY_ALLOW_PRIVATE_TARGETS=true`. The Docker deployment has no such address filter and is not affected. Details are in [docs/cloudflare-deployment.md](docs/cloudflare-deployment.md#1-backend-on-the-controller-host).

### A relayed Member still shows online for a few minutes after it disconnects

A Direct Member counts as online while the last packet received on its direct path is newer than `ONLINE_WINDOW_MS` (2 minutes by default). A Relayed Member has no direct path to time, so it counts as online for as long as it is in the Controller's peer table. ZeroTier removes a Peer from that table only after its paths expire, which can take several minutes. The drawer's Direct/Relayed row tells you which rule applies to a Member.

### The Controller's own node cannot be deauthorized

The Member whose Node ID is the Controller (the first 10 hex digits of the Network ID, `deadbeef00` for `deadbeef00c0ffee`) is the Protected member. The backend refuses to deauthorize, delete or renumber it so the Controller cannot lock itself out of its own Network, and the drawer shows those actions disabled. It can still be renamed, and it is always shown as online.

### What do I lose without a backup?

Never the ZeroTier Network itself, which lives in the Controller's own directory. Losing the `data` volume loses the Registry, the Audit history, the Notification channels and Online since, and signs everyone out. See [Backup and restore](#backup-and-restore) for the full list and the commands.

### Behind a reverse proxy, everyone hits the sign-in limit together

Sign-in and Setup link endpoints allow 10 attempts per minute per caller. Behind a proxy every request comes from the proxy's address, so all clients share one limit. Set `TRUSTED_PROXIES` to the proxy's address, such as `127.0.0.1`, and for requests from that proxy the limit keys on the right-most `X-Forwarded-For` entry that is not itself a listed proxy. List only proxies that overwrite or append that header.

### Notification channels disappeared after a claim

Claiming a Network deletes every Notification channel its backend still holds for it, so each claim starts from a clean slate. This matters when you restore an older Registry or move a backend to another console. Recreate the channels after the claim. Reset and rebind keep them. See [Backup and restore](#backup-and-restore).

### The Admin password is lost

In the Docker deployment, generate a verifier with `docker run --rm -i quiet-mesh:local hash-password`, put it in `.env` as `ADMIN_PASSWORD_HASH` and run `docker compose up -d`. A set `ADMIN_PASSWORD_HASH` always takes precedence over the password chosen through the Admin Setup link.

### A Network owner lost their password

The Admin issues a reset Setup link for that Network (valid for 30 minutes). The owner chooses a new password, and every old session of that Network ends.

## Roadmap

Known open follow-ups, in no particular order and without dates:

- **Declared Root endpoints.** The Connectivity panel shows each Root's current path addresses, not the stable endpoints declared for it.
- **Per-person audit identity.** An Audit event records a role (Owner, Admin or System), because a Network has one shared owner password and a deployment one Admin.
- **An arm64 smoke test** in the release workflow, which today runs only the amd64 image before publishing both.
- **Chinese translations** of the deeper docs: [docs/architecture.md](docs/architecture.md), [docs/cloudflare-deployment.md](docs/cloudflare-deployment.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers the repository layout, developing against the mock mode (no Controller, backend or Cloudflare account needed) and running both test suites. The backend API contract is [api/api-contract.md](api/api-contract.md).

Before opening a pull request, run at least:

```bash
cd api && python3 -m unittest discover -s tests -v     # backend
cd web && pnpm verify                                   # lint, typecheck, Vitest, build
python3 -m unittest discover -s scripts/tests -v        # release workflow and docs
```

CI runs these together with the Docker smoke test and the real-value scan. Use the [GLOSSARY.md](GLOSSARY.md) terms, put UI text in both Chinese and English (`web/src/i18n/messages.ts`), document every new setting in both READMEs (a test fails otherwise), and use only documentation values such as `deadbeef00c0ffee`, `192.0.2.0/24` and `example.com` in code, tests and screenshots.

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it privately through GitHub's private vulnerability reporting: on the repository's **Security** tab choose **Report a vulnerability**, or open [github.com/giovannizhu/quiet-mesh/security/advisories/new](https://github.com/giovannizhu/quiet-mesh/security/advisories/new). Include the deployment (Docker or Cloudflare), the version or commit, and the steps to reproduce. Use documentation values instead of real Network IDs, tokens or addresses. The [Security model](#security-model) describes what Quiet Mesh is meant to protect.

## License

Quiet Mesh is released under the [MIT License](LICENSE). ZeroTier is not part of it: zerotier-one and the optional `zerotier/zerotier` image are separate software under ZeroTier's own license.
