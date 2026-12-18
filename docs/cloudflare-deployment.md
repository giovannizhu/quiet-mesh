# Cloudflare deployment

The advanced deployment: the console and BFF run on Cloudflare Pages with the Registry in D1, and every Network has its own backend next to its Controller, reached through a Cloudflare Tunnel. Choose it when you want the console on Cloudflare's edge, or when your Networks live on Controllers on different hosts. For a single Controller host, the [Docker deployment](../README.md#quick-start-docker) is simpler.

```text
browser ──HTTPS──> Cloudflare Pages (UI + BFF, D1 Registry)
                      │ HTTPS + per-Network bearer, X-ZT-Network-ID
                      ▼
                   Cloudflare Tunnel ──> backend on 127.0.0.1:8090 (one per Network)
                                            │ loopback
                                            ▼
                                         zerotier-one Controller on 127.0.0.1:9993
```

Each backend is strictly bound to one Network ([ADR-0001](adr/0001-two-deployments-different-network-binding.md)): it serves only its configured Network ID and the BFF checks that every response echoes it. The BFF stores each Network's backend origin and bearer encrypted in D1. See [architecture.md](architecture.md) for the full picture.

Examples below use the documentation values `deadbeef00c0ffee` (Network ID), `192.0.2.0/24` (managed subnet), `zt-api.example.com` (backend hostname) and `quiet-mesh` (Pages project). Replace them with yours.

## 1. Backend on the Controller host

Requirements: a Linux host with systemd, Python 3.11 or newer (standard library only), zerotier-one acting as the Controller of the Network, and `cloudflared` at `/usr/bin/cloudflared`. To install zerotier-one, back up the Controller identity and create the Network (which gives you `NWID` and `SUBNET`), follow [controller-setup.md](controller-setup.md) first.

Write the backend's configuration before installing, so the service never starts with the example Network ID:

```bash
sudo install -d -m 0755 /etc/zt-auth-api
sudo install -m 0644 api/deploy/config.env.example /etc/zt-auth-api/config.env
sudoedit /etc/zt-auth-api/config.env    # set NWID, SUBNET, PUBLIC_URL (see Backend settings)
sudo api/scripts/deploy.sh
```

`deploy.sh` (run as root from a checkout of this repository):

- installs `zt_auth_api.py` to `/opt/zt-auth-api/` and the units `zt-auth-api.service` and `cloudflared-zt-api.service`;
- generates the backend bearer at `/etc/zt-auth-api/credentials/api-token` (mode `0600`) unless one exists; the unit passes it and the Controller's `authtoken.secret` to the service with `LoadCredential=`;
- enables and restarts `zt-auth-api`, and also `cloudflared-zt-api` once a Tunnel token is present;
- snapshots everything it replaces under `/var/backups/zt-auth-api/deploy-<timestamp>`, for `api/scripts/rollback.sh <snapshot>`;
- never changes zerotier-one, its Networks, Members, firewall, SSH or DNS.

The unit runs with `DynamicUser=yes`, `ProtectSystem=strict`, no capabilities, a system-call filter, and `StateDirectory=zt-auth-api`: systemd creates `/var/lib/zt-auth-api` (stored at `/var/lib/private/zt-auth-api`) for the dynamic user, and the backend keeps its state database `state.sqlite3` there. It binds only to loopback. Its `IPAddressDeny=` list blocks private, shared, link-local and multicast ranges in both directions while allowing loopback and public addresses (for webhooks and `api.telegram.org`). Two consequences:

- A webhook receiver on a private address stays unreachable, even with `NOTIFY_ALLOW_PRIVATE_TARGETS=true`, until you add a drop-in with `IPAddressAllow=<target>`.
- If `/etc/resolv.conf` names a private DNS resolver directly (a LAN router, a cloud VPC resolver), add `IPAddressAllow=<resolver>` in a drop-in, or deliveries fail with `dns_failed`. The systemd-resolved stub at `127.0.0.53` is loopback and works.

```bash
sudo systemctl edit zt-auth-api.service
# [Service]
# IPAddressAllow=192.0.2.53
```

Check the result read-only (it refuses to pass unless the backend is loopback-only and the Controller's management API rejects the host's public address):

```bash
sudo NWID=deadbeef00c0ffee ZT_PUBLIC_HOST=http://198.51.100.10:9993 api/scripts/verify_readonly.sh
```

### Tunnel

Create a remotely managed tunnel in the Cloudflare dashboard (Zero Trust, Networks, Tunnels) and give it one public hostname:

```text
zt-api.example.com -> http://127.0.0.1:8090
fallback           -> http_status:404
```

Put the connector token in `/etc/zt-auth-api/credentials/tunnel-token` (mode `0600`) and run `sudo api/scripts/deploy.sh` again; it then enables `cloudflared-zt-api.service`, which reads the token with `--token-file`. No account-wide Cloudflare credential is installed on the host and no inbound port is opened.

### More than one Network

One backend serves one Network. For Networks on different hosts, repeat this section on each host, each with its own Tunnel hostname. For a second Network on the same Controller, run a second instance by hand: copy both units under new names (for example `zt-auth-api-lab.service`) with their own `EnvironmentFile=`, `LoadCredential=api-token:` file, `StateDirectory=` and `BIND_PORT`, and give the second Tunnel hostname that port. `deploy.sh`, `verify_readonly.sh` and `rollback.sh` handle only the default instance.

## 2. Pages and D1

From `web/`, with a Cloudflare account and `pnpm install` done:

```bash
cp wrangler.toml.example wrangler.toml        # gitignored; never commit account identifiers
pnpm exec wrangler d1 create quiet-mesh-production
pnpm exec wrangler d1 create quiet-mesh-preview
# paste each database_id into wrangler.toml; set UPSTREAM_HOST_SUFFIXES (for example "example.com")
pnpm exec wrangler d1 migrations apply NETWORKS_DB --remote
pnpm exec wrangler d1 migrations apply NETWORKS_DB --env preview --remote
pnpm exec wrangler pages project create quiet-mesh --production-branch main
```

Generate the secrets and store them as encrypted Pages secrets, separately for Production and Preview (dashboard: the Pages project's variables and secrets, or `pnpm exec wrangler pages secret put <NAME> --project-name quiet-mesh`):

```bash
openssl rand -base64 48                                   # SESSION_SECRET
openssl rand -base64 32 | tr '+/' '-_' | tr -d '='        # NETWORK_CONFIG_KEY_V1
```

For `ADMIN_PASSWORD_HASH`, generate the verifier without storing the password anywhere: `pnpm build:docker && node dist/server.mjs hash-password` in `web/` (or `docker run --rm -i <image> hash-password`), type the password (12 to 128 characters), then Ctrl-D.

Build once and deploy:

```bash
pnpm build
pnpm exec wrangler pages deploy out --project-name quiet-mesh --branch main
```

A deploy to another branch goes to Preview, which uses the `env.preview` bindings and its own secrets; try a change there first. Add a custom domain to the Pages project if you want one, and use that origin as the backends' `PUBLIC_URL`.

### Deploying from GitHub Actions

`.github/workflows/deploy-pages.yml` builds and deploys the same way after CI passes on a push to `main`, and on demand to any Pages branch (Actions > Deploy Pages > Run workflow; `main` is Production, any other name a Preview). It does nothing until you configure it on your repository:

- variable `CLOUDFLARE_PAGES_PROJECT`: the Pages project, for example `quiet-mesh`;
- variable `CLOUDFLARE_ACCOUNT_ID`: your Cloudflare account ID;
- secret `CLOUDFLARE_API_TOKEN`: an API token with only Account > Cloudflare Pages: Edit.

The project's bindings, variables and secrets stay in the Pages project settings (set them once, as above, or by the first `wrangler pages deploy` with your local `wrangler.toml`); the workflow commits no account identifiers. It does not apply D1 migrations: apply them by hand before merging code that needs them (see [Upgrades](#upgrades)).

## 3. Register and claim a Network

1. Sign in at `/admin/login/` with the Admin password, add the Network ID with a private label, and issue a claim Setup link (valid 24 hours).
2. The Network owner opens it and enters a new owner password, the backend origin (`https://zt-api.example.com`) and the backend bearer (the content of `/etc/zt-auth-api/credentials/api-token`).
3. The BFF accepts the origin only if it is HTTPS on port 443 and its hostname matches `UPSTREAM_HOST_SUFFIXES`, then calls `GET /v1/network` and activates the Network only if the backend reports that exact Network ID. Origin and bearer are encrypted (AES-256-GCM, bound to `APP_ENV` and the Network ID) before they reach D1.

4. Once the claim is saved, the BFF asks the backend to delete every Notification channel it still holds for that Network (`DELETE /v1/notifications/channels`, reason `network_claimed`), so a claim always starts without channels. A backend you move here from another console therefore loses that Network's existing channels on claim; recreate them afterwards. If the purge fails or takes longer than 5 seconds, the claim still succeeds and the owner is warned.

A lost owner password needs a reset Setup link; a moved backend or a new bearer needs a rebind Setup link (both valid 30 minutes) from the Admin page. Reset and rebind keep the Network's Notification channels.

## Pages settings

| Setting | Kind | Meaning |
|---|---|---|
| `NETWORKS_DB` | D1 binding | The Registry database. Set in `wrangler.toml`, one database per environment. |
| `ADMIN_PASSWORD_HASH` | secret, required | The Admin password verifier (`pbkdf2-sha256$v=1$i=100000$...`). |
| `SESSION_SECRET` | secret, required | Signs both session cookies and keys the rate limiter's caller hashes. Changing it signs everyone out. |
| `NETWORK_CONFIG_KEY_V1` | secret, required | 32 random bytes, base64url without padding. Encrypts each Network's backend origin and bearer in D1. Losing it makes every bound Network unusable until it is rebound. |
| `NETWORK_CONFIG_KEY_V2` | secret, optional | A second key for rotation. |
| `NETWORK_CONFIG_WRITE_VERSION` | variable | `2` encrypts new and rebound Network configs with `NETWORK_CONFIG_KEY_V2`; anything else uses V1. Keep V1 set while any Network was written with it. |
| `APP_ENV` | variable | `production` or `preview` (unset reads as `preview`). Part of the encryption context: ciphertext written under one value cannot be read under another, so never change it once Networks are claimed. |
| `UPSTREAM_HOST_SUFFIXES` | variable | Comma-separated hostname suffixes a Network's backend origin may use; `example.com` allows `https://zt-api.example.com`. Unset, no backend can be bound. IP literals, `localhost`, `.local` and `.internal` names are always refused. |
| `SESSION_TTL_SECONDS` | variable | Session lifetime, at most and by default 28800 (8 hours). |
| `PUBLIC_DIRECTORY` | variable | Default `true`: the home page lists active Networks with masked IDs. `false` makes it a sign-in entry and `/api/public/networks` return 404. |
| `INSECURE_HTTP` | variable | Docker deployment only; ignored here (Pages always serves HTTPS). |

Never put a secret in `wrangler.toml`, `.env`, the repository or a log. For local Pages development, use an uncommitted `web/.dev.vars`.

## Backend settings

Set in `/etc/zt-auth-api/config.env`; the unit provides the two credential files. `api/deploy/config.env.example` has the defaults below.

| Setting | Default | Meaning |
|---|---|---|
| `NETWORK_SCOPE` | `single` | Keep `single` here. `all` or a comma-separated list of Network IDs serves several Networks and is what the Docker deployment uses. |
| `NWID` | required | The 16-hex-digit Network ID this backend is bound to (`single` scope only). |
| `SUBNET` | `192.0.2.0/24` | The managed IPv4 subnet in which fixed IPs may be assigned (`single` scope only). |
| `REQUIRE_NETWORK_ID_HEADER` | `false` | `true` rejects requests without `X-ZT-Network-ID`. The current BFF always sends it, so set `true` once no older caller remains. A wrong header is always rejected. |
| `BIND_HOST` | `127.0.0.1` | Listening address; only `127.0.0.1` or `::1` are accepted. |
| `BIND_PORT` | `8090` | Listening port; the Tunnel ingress points here. |
| `ZT_HOST` | `http://127.0.0.1:9993` | The Controller's local API; must be a loopback HTTP URL. |
| `API_TOKEN_FILE` | `/run/credentials/zt-auth-api.service/api-token` | File holding the bearer the BFF must send (at least 32 bytes); provided by `LoadCredential=`. |
| `ZT_TOKEN_FILE` | `/run/credentials/zt-auth-api.service/zt-token` | File holding the Controller's `authtoken.secret`; provided by `LoadCredential=`. |
| `STATE_DIR` | `/var/lib/zt-auth-api` | Directory of `state.sqlite3`; the unit's `StateDirectory=` creates it. Absolute path. |
| `PUBLIC_URL` | unset | The console's origin, such as `https://mesh.example.com`; notification messages link to `PUBLIC_URL/network/<Network ID>`. Unset, messages carry no link. |
| `NOTIFY_ALLOW_PRIVATE_TARGETS` | `false` | `true` allows `http://` and private, loopback and link-local webhook targets (the unit's address filter still applies, see above). |
| `NOTIFY_COOLDOWN_SECONDS` | `3600` | The same Node ID is not announced again within this many seconds (60 to 604800). |
| `POLL_INTERVAL_SECONDS` | `30` | Seconds between polls that detect new Pending members and track Online since (5 to 3600). |
| `ONLINE_WINDOW_MS` | `120000` | A Direct Member counts as online while its last received packet is newer than this (1000 to 3600000). |
| `PEER_CACHE_MS` | `5000` | How long one read of the Controller's peer table is reused (0 to 5000). |
| `CLOCK_SKEW_TOLERANCE_MS` | `5000` | Peer timestamps up to this far in the future are accepted as now (0 to 60000). |
| `UPSTREAM_TIMEOUT_SECONDS` | `5` | Timeout of each call to the Controller (1 to 30). |
| `CLIENT_TIMEOUT_SECONDS` | `10` | Socket timeout for incoming connections (1 to 60). |

`python3 /opt/zt-auth-api/zt_auth_api.py --check-config` (run by the unit before every start) validates them and applies pending state migrations.

## Upgrades

Upgrade the backends first, then Pages:

1. **Backend.** Pull the new release and run `sudo api/scripts/deploy.sh` (keeps `config.env` and the bearer). New endpoints are only ever added under `/v1`, so the running Pages build keeps working. The state database migrates on start; a database from a newer release stops the service instead of being downgraded.
2. **D1.** Apply new migrations (`wrangler d1 migrations apply NETWORKS_DB --remote`, and for Preview) before deploying code that needs them.
3. **Pages.** Build and deploy as above, or merge to `main` if you deploy from GitHub Actions.

The backend reports its `capabilities` in `GET /v1/network`; the console hides features (audit, Network config, connectivity, notifications, member telemetry) that a not-yet-upgraded backend does not declare, instead of showing errors.

## Backup and restore

State lives in two places:

| Where | Holds | Back up with |
|---|---|---|
| Backend `StateDirectory` (`/var/lib/private/zt-auth-api/state.sqlite3`) | Member, Network config and Notification channel Audit events (180 days or 5000 per Network), Notification channels **with webhook URLs, HMAC keys and Telegram bot tokens**, Online since periods, which Pending members were announced | a copy of the file while the service is stopped |
| D1 (`NETWORKS_DB`) | The Registry: Networks and their state, owner password verifiers, encrypted backend origins and bearers, Setup link hashes, Registry Audit events | D1's own backup tools (Time Travel, `wrangler d1 export`), plus the Pages secrets, without which the encrypted rows cannot be read |

```bash
sudo systemctl stop zt-auth-api
sudo cp -a /var/lib/private/zt-auth-api/state.sqlite3 /root/zt-auth-api-state.sqlite3
sudo systemctl start zt-auth-api
```

To restore, stop the service, copy the file back into `/var/lib/zt-auth-api/` and start it; systemd fixes the ownership for the dynamic user. A file from an older release is migrated forward; one from a newer release is refused. The copy contains Notification channel secrets: keep it as private as the bearer.

Losing the backend state loses that Network's **Audit** history (Registry Audit events in D1 remain), its **Notification channels** (recreate them; Members already pending then are not re-announced) and **Online since**, which restarts from the next start anyway. The Registry is untouched, so owners keep their passwords and nobody needs a new Setup link.

None of this touches the **ZeroTier Network itself**. The Controller keeps Networks, Members, authorizations, managed IPs, names, routes and DNS in `/var/lib/zerotier-one`; devices stay connected whatever happens to Quiet Mesh's state. Back that directory up separately: see [Backing up the Controller identity](controller-setup.md#3-backing-up-the-controller-identity).
