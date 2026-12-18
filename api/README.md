# Quiet Mesh backend

A pure Python standard-library service that runs next to a zerotier-one Controller and
is the only part of Quiet Mesh that holds the Controller's `authtoken.secret`. It adds
Protected member enforcement, fixed-IP validation, Network config editing, persisted
Audit events, peer online/last-handshake/latency enrichment, nullable diagnostic device
information and Pending member notifications. The examples use the documentation
Network ID `deadbeef00c0ffee`. For the whole system see
[docs/architecture.md](../docs/architecture.md); for installation see the
[Cloudflare deployment guide](../docs/cloudflare-deployment.md) (the Docker deployment
runs this backend inside its container).

## Layout

- `src/zt_auth_api.py` — application and local ZeroTier client
- `tests/` — unit and localhost integration tests with a fake ZeroTier service
- `deploy/` — hardened systemd units and non-secret configuration example
- `scripts/` — read-only snapshot, deployment, verification, and rollback tools
- `api-contract.md` — the HTTP contract (`/v1`, endpoints are only ever added)

No third-party Python package is required. Operational state (persisted member Audit
events, ADR 0002) lives in a standard-library SQLite file, `state.sqlite3`, inside
`STATE_DIR`.

## Local verification

```bash
python3 -m compileall -q src tests
python3 -m unittest discover -s tests -v
```

The application reads secrets from files rather than environment values:

```bash
export NWID=deadbeef00c0ffee
export API_TOKEN_FILE=/path/to/test-api-token
export ZT_TOKEN_FILE=/path/to/test-controller-token
export STATE_DIR=/path/to/writable-state-directory
python3 src/zt_auth_api.py --check-config
```

See `deploy/config.env.example` for all non-secret settings.

## Network scope

`NETWORK_SCOPE` selects how many Networks one backend serves (ADR 0001):

- `single` (default): strict binding to exactly one `NWID`, as described below. This is
  the Cloudflare deployment mode and its behavior is unchanged.
- `all`: serve every Network hosted by the co-located Controller (Docker deployment).
- `deadbeef00c0ffee,deadbeef00facade`: serve only the listed Networks, which must all
  belong to the same Controller.

In both multi-Network scopes `NWID` and `SUBNET` must be unset, every scoped `/v1/*`
request must carry `X-ZT-Network-ID`, and each Network's managed subnet comes from its
Controller routes. `GET /v1/networks` lists the served Networks. See `api-contract.md`.

## State

`STATE_DIR` (default `/var/lib/zt-auth-api`, provided by the unit's
`StateDirectory=zt-auth-api`; the Docker deployment uses its data volume) holds
`state.sqlite3`. Each start applies pending schema migrations automatically and
refuses to start against a database written by a newer release. Today the file holds
member Audit events, kept per Network for 180 days or 5000 events, whichever comes
first, the running Online since periods, and the Notification channels with their
webhook URLs, HMAC keys and Telegram bot tokens (so treat the file as a secret). Losing it loses that
history and the channels; Online since restarts from the next start anyway. Back it up by copying the file while the
service is stopped. `GET /v1/network` reports `capabilities` (currently `audit`,
`memberTelemetry`, `networkConfig`, `notifications` and `peers`).

## Poller

A built-in poller takes a member snapshot of every served Network once at start-up and
then every `POLL_INTERVAL_SECONDS` (default 30, 5-3600). Each snapshot, whether taken
by the poller or by a `GET /v1/members` request, records which Members are online, so
`onlineSinceMs` is when the backend first saw the current unbroken online period. A
restart does not trust the periods it did not watch: Members online at start-up count
from the start. Polling stops when the process exits.

## Notifications

Each poll also announces new Pending members to the Network's enabled Notification
channels (webhooks and Telegram chats, see `api-contract.md`). Settings:

- `PUBLIC_URL`: the console's public origin, for example `https://mesh.example.com`.
  Messages link to `PUBLIC_URL/network/<NWID>`; unset, messages carry no link.
- `NOTIFY_COOLDOWN_SECONDS` (default 3600, 60-604800): the same Node ID is not
  announced again within this window; failed deliveries are retried on later polls
  only inside it.
- `NOTIFY_ALLOW_PRIVATE_TARGETS` (default `false`): allow `http://` and private or
  loopback webhook targets. Leave it off unless the receiver lives on your LAN.

The systemd unit's `IPAddressDeny=`/`IPAddressAllow=localhost` filter applies to both
directions. Before notifications it denied everything but loopback; it now also lets the
service reach public addresses for webhooks and `api.telegram.org`, while private, shared (100.64/10),
link-local and multicast ranges stay denied. Every documented way in and out is still
loopback and keeps working: `BIND_HOST` must be a loopback address and `ZT_HOST` a
loopback URL (both enforced at start), and the Cloudflare Tunnel or reverse proxy
connects to that loopback listener from its own service, outside this filter. Two
consequences of the filter:

- Private webhook targets stay unreachable even with `NOTIFY_ALLOW_PRIVATE_TARGETS=true`
  unless you add a drop-in with `IPAddressAllow=<target>`.
- Webhook host names are resolved inside the service. With the systemd-resolved stub
  (`127.0.0.53`, the Debian/Ubuntu default) this is loopback and works. If
  `/etc/resolv.conf` names a private resolver directly (for example a LAN router or a
  cloud VPC resolver), add `IPAddressAllow=<resolver>` in a drop-in, or deliveries fail
  with the `dns_failed` reason.

## Multi-network binding (single scope)

Each deployed backend remains intentionally bound to exactly one `NWID`. Pages can
register multiple such backends and verifies the binding through authenticated
`GET /v1/network`. Pages should send the same network ID in `X-ZT-Network-ID` on every
`/v1/*` request and verify that header on every successful response.

`REQUIRE_NETWORK_ID_HEADER=false` is the default: callers without the header still
work, while an incorrect supplied header is always rejected. The Quiet Mesh BFF always
sends the header, so set it to `true` once no older caller remains. This setting does not change the bearer
authentication requirement.

## Server deployment

Run as root from this repository checkout:

```bash
scripts/snapshot_readonly.sh
scripts/deploy.sh
scripts/verify_readonly.sh
```

`deploy.sh` creates a strong API bearer on the server if one does not already exist,
installs the API service, and deliberately does **not** change the ZeroTier network,
members, automatic pool, firewall, SSH, DNS, or Tunnel. The API token remains at
`/etc/zt-auth-api/credentials/api-token` with mode `0600` and is exposed to the dynamic
service user only through systemd `LoadCredential`.

To enable the remotely managed Tunnel, place its connector token in
`/etc/zt-auth-api/credentials/tunnel-token` (mode `0600`) and rerun `deploy.sh`.
The origin uses `--token-file`; account-wide Cloudflare credentials are never installed
there. Configure the remote ingress as:

```text
zt-api.example.com -> http://127.0.0.1:8090
fallback               -> http_status:404
```

Rollback affects only `zt-auth-api` and `cloudflared-zt-api`; it never stops or
reconfigures `zerotier-one`:

```bash
scripts/rollback.sh /var/backups/zt-auth-api/<deployment-timestamp>
```

### ZeroTier TCP 9993 note

`ss` usually shows zerotier-one's TCP 9993 on wildcard addresses because that socket
also carries ZeroTier's TCP fallback traffic. This is not, by itself, evidence that the
management API is public: by default zerotier-one answers management requests only from
loopback. `scripts/verify_readonly.sh` checks that behaviorally (authenticated
`/status` on `127.0.0.1:9993` must return `200`, the same request to the host's public
address `ZT_PUBLIC_HOST` must not) without restarting or reconfiguring `zerotier-one`.
Leave UDP 9993 open: ZeroTier itself needs it.

The wrapper has a separate, strict invariant: every TCP 8090 listener must be a
loopback address. It is exposed only through the outbound Cloudflare Tunnel.

## Managed IP behavior

The automatic pool may stay as it is (for example `192.0.2.1–192.0.2.254`). Manual assignments follow
ZeroTier controller semantics: any usable address in `SUBNET` is allowed when it is not
already assigned to another controller member. Only the controller node derived from
the first ten characters of `NWID` is protected; no device protection list is
configured.
Run `scripts/verify_managed_ip_write.py` as root for a controlled set, duplicate
conflict, readback, clear, and cleanup exercise using temporary controller-only members.
