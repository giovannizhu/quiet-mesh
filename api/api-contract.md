# ZeroTier Auth API v1

The backend of Quiet Mesh. It listens only on loopback (`BIND_HOST`/`BIND_PORT`, default
`127.0.0.1:8090`) and is called only by the BFF: through a Cloudflare Tunnel in the
Cloudflare deployment, over loopback in the Docker deployment. Browser CORS is
deliberately absent. New endpoints are only ever added; optional features are announced
through `capabilities` in `GET /v1/network`.

## Authentication and common response rules

- `GET /healthz` is unauthenticated and proves only that the process is serving HTTP.
- Every `/v1/*` request requires `Authorization: Bearer <token>`.
- Callers send `X-ZT-Network-ID: <networkId>`. With `REQUIRE_NETWORK_ID_HEADER=false`
  (the default in the single scope) a missing header is accepted, but a supplied value
  must always exactly match this service's configured `NWID`. Set the option to
  `true` to make the header mandatory; the multi-Network scopes always require it.
- JSON responses use UTF-8, `Cache-Control: no-store`, and contain `requestId`.
- Every successful `/v1/*` response contains `X-ZT-Network-ID` with the configured
  network ID. Error responses deliberately do not disclose the network identity.
- A valid `X-Request-ID` (`[A-Za-z0-9._-]`, 1–64 characters) is preserved; otherwise a
  random request ID is generated.
- On a write, the BFF states who made the change in `X-Actor`: `owner`, `admin` or
  `system`. The backend records it as the Audit event's `actor` (see Audit events). A
  missing or unknown value is recorded as `null` and never refuses the request.
- Errors have the shape below and never include exception, token, or peer-path details.

```json
{"error":{"code":"machine_readable_code","message":"safe summary"},"requestId":"..."}
```

Write requests use `application/json`, require `Content-Length`, and are limited to
8192 bytes. `reject` and `deauthorize` accept the empty JSON object `{}`. `DELETE`
accepts no body. Chunked request bodies are rejected.

## Endpoints

| Method | Path | Request | Result |
|---|---|---|---|
| `GET` | `/healthz` | — | `{"status":"ok"}` |
| `GET` | `/v1/network` | — | Network identity and managed-address policy |
| `GET` | `/v1/networks` | — | Served Networks; multi-Network scopes only (see below) |
| `GET` | `/v1/ready` | — | Controller readiness and `peerTelemetry.status` |
| `GET` | `/v1/members` | — | Deterministically ordered member snapshot |
| `GET` | `/v1/peers` | — | This Network's Member Peers (Direct / Relayed, latency, version) and the Controller's Roots |
| `GET` | `/v1/network/config` | — | This Network's Network config and its `revision` |
| `PATCH` | `/v1/network/config` | `{"expectedRevision":string, ...editable fields}` | Changes whitelisted Network config fields, verified by read-back |
| `GET` | `/v1/audit` | query string (below) | One page of this Network's persisted Audit events |
| `POST` | `/v1/members/{nodeId}/approve` | `{"name"?:string,"ip"?:string|null}` | Idempotently authorizes and optionally updates name/fixed IP |
| `POST` | `/v1/members/{nodeId}/reject` | `{}` | Dismisses a pending request by deauthorizing and deleting it |
| `POST` | `/v1/members/{nodeId}/deauthorize` | `{}` | Idempotently makes an unprotected member unauthorized |
| `PATCH` | `/v1/members/{nodeId}` | `{"name"?:string,"ip"?:string|null}` | Updates at least one supplied field; `null`/empty IP clears assignments |
| `DELETE` | `/v1/members/{nodeId}` | — | Idempotently deletes an unprotected member |
| `GET` | `/v1/notifications/channels` | — | This Network's Notification channels, secrets redacted |
| `POST` | `/v1/notifications/channels` | channel (below) | Creates a channel; `201` |
| `PATCH` | `/v1/notifications/channels/{channelId}` | partial channel | Updates the supplied fields |
| `DELETE` | `/v1/notifications/channels` | empty or `{"reason": ...}` | Purges every channel of this Network (Registry delete or claim) |
| `DELETE` | `/v1/notifications/channels/{channelId}` | — | Deletes the channel |
| `POST` | `/v1/notifications/channels/{channelId}/test` | `{}` or empty | Sends one test message now |

`nodeId` is exactly ten hexadecimal characters and is normalized to lowercase. Names
are trimmed, may be an empty string, cannot contain control characters, and are at most
64 UTF-8 bytes. Unknown fields are rejected.

## Network discovery

`GET /v1/network` is an authenticated binding check used before a Pages registration
can route member operations to this service:

```json
{
  "apiVersion": 1,
  "networkId": "deadbeef00c0ffee",
  "controllerNodeId": "deadbeef00",
  "managedSubnet": "192.0.2.0/24",
  "usableIpRange": {
    "first": "192.0.2.1",
    "last": "192.0.2.254"
  },
  "capabilities": ["audit", "memberTelemetry", "networkConfig", "notifications", "peers"],
  "requestId": "..."
}
```

`capabilities` lists the optional features this backend offers; callers enable a
feature only when it is listed, and treat a missing field as an empty list (an older
backend). This release declares `audit`, `memberTelemetry` (the member fields
`onlineSinceMs` and `pathType`), `networkConfig`, `notifications` and `peers`
(`GET /v1/peers`).

`networkId` is the configured canonical 16-character lowercase hexadecimal `NWID`;
`controllerNodeId` is exactly its first ten characters. `managedSubnet` is a canonical
IPv4 CIDR with at least two usable host addresses. Both range endpoints are inside the
subnet, exclude the network and broadcast addresses, and `first <= last`.

## Multi-Network scope (Docker deployment)

Everything above describes the default `NETWORK_SCOPE=single`, used by the Cloudflare
deployment, and is unchanged. With `NETWORK_SCOPE=all` (every Network on the
co-located Controller) or `NETWORK_SCOPE=<id>,<id>,...` (only the listed Networks of
one Controller), one service serves several Networks (ADR 0001):

- Every `/v1/*` request except `GET /v1/networks` must carry exactly one
  `X-ZT-Network-ID` naming a served Network, written as 16 lowercase hexadecimal
  characters. A missing header is `400 network_id_required`; a malformed or unserved
  value is `400 network_id_mismatch`. Both are rejected before any member or network
  data is read from, or written to, the Controller. (`all` checks the Controller's
  network list to decide what is served.)
- `/v1/network`, `/v1/network/config`, `/v1/ready`, `/v1/members` and all member mutations act only on that
  Network, and successful responses echo it in `X-ZT-Network-ID`.
- The protected member is that Network's controller node (`networkId[0:10]`).
- `managedSubnet` and `usableIpRange` come from the Network's Controller routes: among
  IPv4 routes without `via` holding at least two usable hosts, the first that contains
  the first IPv4 `ipAssignmentPool`; with no IPv4 pool, the only such route. Otherwise
  the Network has no unambiguous managed subnet: `GET /v1/network` and any write that
  sets an IP return `503 managed_subnet_unavailable` without writing.
- Mutation audit events also carry `networkId`; `GET /v1/audit` returns only the
  requested Network's events, and retention limits apply to each Network separately.

`GET /v1/networks` (bearer required, `X-ZT-Network-ID` not required and not echoed)
lists the served Networks for automatic discovery. It exists only in multi-Network
scopes; with `NETWORK_SCOPE=single` it is `404 not_found`.

```json
{
  "apiVersion": 1,
  "networks": [
    {"networkId": "deadbeef00c0ffee", "controllerNodeId": "deadbeef00"},
    {"networkId": "deadbeef00facade", "controllerNodeId": "deadbeef00"}
  ],
  "requestId": "..."
}
```

## Network config

`GET /v1/network/config` returns the scoped Network's Controller-side Network config,
projected onto a fixed set of fields. Anything else the Controller stores (auth tokens,
`revision`, `creationTime`, trace targets, ...) is never returned.

```json
{
  "networkId": "deadbeef00c0ffee",
  "revision": "3f1c...64 lowercase hex...",
  "config": {
    "name": "example-lab",
    "private": true,
    "enableBroadcast": true,
    "mtu": 2800,
    "multicastLimit": 32,
    "v4AssignMode": {"zt": true},
    "v6AssignMode": {"zt": false, "6plane": false, "rfc4193": false},
    "routes": [{"target": "192.0.2.0/24", "via": null}],
    "ipAssignmentPools": [{"ipRangeStart": "192.0.2.1", "ipRangeEnd": "192.0.2.254"}],
    "dns": {"domain": "lab.example.com", "servers": ["192.0.2.53"]},
    "rules": [{"type": "ACTION_ACCEPT"}],
    "capabilities": [],
    "tags": []
  },
  "requestId": "..."
}
```

- `dns` is `null` when unset (the Controller reports that as `[]` or as an empty domain
  with no servers). A route without a gateway has `"via": null`.
- `rules`, `capabilities` and `tags` are the Controller's JSON, passed through as
  read-only data. `private` is reported but is not editable through this API.
- Missing list fields (an older Controller) read as `[]`, a missing `dns` as `null`
  and a missing assignment-mode flag as `false`; any other malformed or missing field
  is `502 controller_invalid_response`.
- `revision` is an opaque string: the SHA-256 of the canonical JSON (sorted keys, no
  whitespace) of `config` above. It changes whenever any returned field changes and
  ignores the Controller's own bookkeeping, so a later write can require the
  `revision` the caller last read. Callers must compare it only for equality.

### Editing

`PATCH /v1/network/config` changes some of the editable fields: `name`, `mtu`,
`multicastLimit`, `enableBroadcast`, `v4AssignMode`, `v6AssignMode`, `routes`,
`ipAssignmentPools` and `dns`. Each supplied field replaces the whole value and uses the
shape `GET` returns (`dns: null` clears DNS). `expectedRevision` is required and must be
the `revision` last read:

```json
{"expectedRevision": "3f1c...", "name": "example-lab", "dns": {"domain": "lab.example.com", "servers": ["192.0.2.53"]}}
```

The success response is the new snapshot plus the names of the fields that actually
changed (`[]` for a no-op, which writes nothing):

```json
{"networkId": "deadbeef00c0ffee", "revision": "9a0b...", "config": {"...": "..."}, "changedFields": ["dns"], "requestId": "..."}
```

The revision check, the Controller write and the read-back run under the service's
single write lock. Errors carry `error.field` (and `error.index` for a list entry) so a
caller can point at the offending input:

| Status | Code | Meaning |
|---|---|---|
| 400 | `invalid_expected_revision` | `expectedRevision` is missing or not a revision |
| 400 | `read_only_field` | `rules`, `capabilities`, `tags` or `private` was supplied |
| 400 | `unknown_field` | Any other non-editable field |
| 400 | `empty_patch` | No editable field supplied |
| 400 | `invalid_config_field` | A malformed value: `name` over 127 UTF-8 bytes or with control characters; `mtu` outside 1280–10000; `multicastLimit` outside 0–65535; an assignment-mode object without exactly its flags; a route target that is not a canonical network, a `via` of another address family, a duplicate entry, more than 64 routes; a pool whose start is after its end or of mixed families, more than 32 pools; a DNS domain that is not a domain name or more than 4 servers |
| 409 | `revision_conflict` | The config changed since `expectedRevision` was read; nothing is written |
| 422 | `managed_route_removed` | The route without `via` whose target is the managed subnet would be removed |
| 422 | `pool_outside_routes` | An IP pool (`index`) would not lie inside one route without `via` |
| 422 | `dns_incomplete` | DNS sets a domain without servers or servers without a domain |
| 422 | `members_outside_routes` | An authorized Member's managed IP covered by a route now would be covered by none; `error.members` lists `{"nodeId", "ips"}` |
| 502 | `controller_state_mismatch` | The Controller's config read back does not hold the requested values |

The members rule only considers addresses that a route covers before the change, so a
Member already outside every route does not block unrelated edits. In a multi-Network
scope the managed subnet is the one derived from the Network's current routes and pools.

## Audit events

Every member mutation and Network config edit that changes the Controller
(`changedFields` non-empty) stores one Audit event in the backend state database, in addition to the stdout audit line.
Idempotent no-ops and failed or denied attempts are not stored; they remain in the
stdout log. Events are kept per Network and survive member deletion.

`GET /v1/audit` returns the scoped Network's events, newest first:

```json
{
  "events": [
    {
      "id": 42,
      "type": "member.approved",
      "timestampMs": 1700000000000,
      "nodeId": "aaaaaaaaaa",
      "changedFields": ["authorized", "ipAssignments", "name"],
      "requestId": "...",
      "actor": "owner"
    }
  ],
  "nextCursor": "42",
  "requestId": "..."
}
```

| Parameter | Meaning |
|---|---|
| `type` | Comma-separated types: `member.approved`, `member.rejected`, `member.updated` (rename and/or IP change, see `changedFields`), `member.deauthorized`, `member.deleted`, `config.updated` (Network config edit; `nodeId` is `null`), and the channel types below |
| `since` | Epoch milliseconds, inclusive lower bound |
| `until` | Epoch milliseconds, exclusive upper bound |
| `nodeId` | Ten lowercase hexadecimal characters; only that Member's events |
| `limit` | 1–200, default 50 |
| `cursor` | `nextCursor` from the previous page; `null` means there is no further page |

Each parameter may appear at most once; anything else is `400 invalid_query`. The
cursor is the last returned event's `id`, so events recorded between page requests do
not shift later pages. Events contain only the field names that changed, never names,
IP addresses, Physical IP, credentials, or request bodies. `/v1/audit` is the only
route that accepts a query string; every other route with one is `404 not_found`.

`actor` says who made the change. It is a role, not a person: a Network has one shared
owner password, and a deployment one Admin. The values are:

- `owner`: changes made from the owner's session (member changes, config edits, channel
  changes), and the purge that follows a claim (`reason` `network_claimed`).
- `admin`: the purge that follows an Admin's Registry delete (`reason` `network_removed`).
- `system`: the backend's own poller, which writes `channel.delivery_failed`.

The value comes from the request's `X-Actor` header. Only those three values are
recorded. A missing or unknown header is stored as `null`, and so are events written
before the field existed (state migration 4). Consumers should show `null` as unknown.
Registry Audit events, which the BFF merges into the owner timeline, are not stored here:
the BFF derives their `actor` from the role the Registry already records with each event,
so Registry events written before this field still have an actor.

Notification channel changes are Audit events too: `channel.created`,
`channel.updated` (`changedFields` from `name`, `enabled`, `locale`, `url`,
`hmacKey`, `botToken`, `chatId`), `channel.deleted` and `channel.delivery_failed`. These carry
`channelId`, and `reason` (`null` except on `channel.delivery_failed`, and
`network_removed` or `network_claimed` on a `channel.deleted` written by a purge);
their `nodeId` is `null`, except on `channel.delivery_failed`, where it is the
pending Member that could not be announced. They never contain the webhook URL,
HMAC key or Telegram bot token. Member events carry neither `channelId` nor `reason`.

Retention: per Network, events older than 180 days or beyond the newest 5000 are
deleted, whichever limit is reached first (checked on every write and excluded from
every read).

## Notifications

With the `notifications` capability the backend alerts a Network's Notification
channels when a new Pending member appears. There are two channel types, `webhook` and
`telegram`; a channel carries the settings object of its own type only.

```json
{
  "channel": {
    "id": "0123456789abcdef",
    "type": "webhook",
    "name": "Ops chat",
    "enabled": true,
    "locale": "en",
    "createdMs": 1700000000000,
    "updatedMs": 1700000000000,
    "lastResult": {"atMs": 1700000030000, "ok": false, "reason": "http_status_500"},
    "webhook": {"urlSummary": "https://hooks.example.com/…", "hmacKeySet": true}
  },
  "requestId": "..."
}
```

`GET` returns `{"channels": [...]}` in creation order. `POST` takes `type`
(`webhook`), `name` (1-64 characters, trimmed, no control characters), `locale`
(`en` or `zh`, the language of its messages), optional `enabled` (default `true`) and
the settings of its type: `webhook: {"url": string, "hmacKey"?: string}` or
`telegram: {"botToken": string, "chatId": string}`. `PATCH` takes any of `name`,
`enabled`, `locale` and the settings of the channel's type (`webhook`: `url` and/or
`hmacKey`, `hmacKey: null` removes the key; `telegram`: `botToken` and/or `chatId`); the
type itself cannot change. Unknown fields, and the other type's settings, are `400`. The
webhook URL, HMAC key and bot token are write-only: reads show only the URL's scheme and
host, whether a key is set, and `"telegram": {"chatId": "-1001234567890", "botTokenSet":
true}`. `lastResult` is `null` until the first
delivery. A Network holds at most 10 channels (`409 channel_limit_reached`). A channel
of another Network, or an unknown one, is `404 channel_not_found`. `DELETE` returns
`{"deleted": true, "channelId": "..."}`; `POST .../test` returns
`{"result": {"ok": bool, "reason": string|null}}`, records `lastResult`, and writes no
Audit event.

**Purge.** `DELETE /v1/notifications/channels` removes every channel of the
scoped Network together with its alert state (watched Members, open alerts, cooldowns),
and returns `{"purged": n, "channelIds": [...]}`. The body is empty or
`{"reason": "network_removed" | "network_claimed"}`; no body means `network_removed`.
Any other reason is `400 invalid_reason`, any other field `400 unknown_field`. The BFF
calls it with `network_removed` after a Registry delete succeeds (a delete that loses a
revision race purges nothing), and with `network_claimed` after a claim is saved, so a
claimed Network starts with no channels even if an earlier delete could not purge them
(reset and rebind purge nothing). Both are best effort with a 5 second cap: a failed
purge never fails the delete or the claim, whose response then carries
`"warning": "notification_channels_may_remain"`. Each removed channel writes a
`channel.deleted` Audit event with that `reason`; purging a Network with no channels
changes nothing and writes nothing, so the call is safe to repeat. A pass already delivering when the purge
lands skips the removed channels. Channels added later start from a fresh baseline,
exactly as for a Network never watched before.

**Targets.** By default a webhook URL must be `https://`, must not name `localhost`
or a non-public IP literal (`400 target_not_allowed`), and every address its host
resolves to at send time must be public; the connection is pinned to the vetted address,
no proxy is used, and redirects are never followed (`redirect_rejected`).
`NOTIFY_ALLOW_PRIVATE_TARGETS=true` allows `http://` and private, loopback and
link-local targets, for self-hosted receivers on a LAN.

**Request.** One `POST` with a 5 second timeout:

```json
{
  "text": "New member waiting for approval on example-lab\nNode ID: aaaaaaaaaa\n...",
  "content": "(same as text)",
  "allowed_mentions": {"parse": []},
  "event": {
    "type": "member.pending",
    "networkId": "deadbeef00c0ffee",
    "networkName": "example-lab",
    "nodeId": "aaaaaaaaaa",
    "clientVersion": "1.14.2",
    "firstSeenMs": 1700000000000,
    "url": "https://mesh.example.com/network/deadbeef00c0ffee"
  }
}
```

`text` (Slack-style) and `content` (Discord-style) hold the same plain-text message in
the channel's locale. `clientVersion` may be `null`; `url` is `null` unless `PUBLIC_URL`
is set, and the message then has no link. A test message has `event.type` `test` with
only `networkId` and `networkName`. Messages never contain Physical IP, managed IPs or
member names. Headers: `Content-Type: application/json; charset=utf-8`,
`User-Agent: quiet-mesh-notifier/1`, and, when an HMAC key is set,
`X-Quiet-Mesh-Timestamp` (Unix seconds) and
`X-Quiet-Mesh-Signature: sha256=<hex HMAC-SHA256(key, timestamp + "." + raw body)>`.
Any `2xx` is success; anything else fails with a `reason` such as `http_status_500`,
`redirect_rejected`, `timeout`, `tls_failed`, `connection_failed`, `dns_failed` or
`target_not_allowed`.

**Telegram.** A `telegram` channel sends the same plain-text message (same language,
same fields, never Physical IP) through the Bot API: one `POST
https://api.telegram.org/bot<botToken>/sendMessage` with a 5 second timeout and body
`{"chat_id": chatId, "text": message, "link_preview_options": {"is_disabled": true}}`,
no `parse_mode`. `botToken` is the token from BotFather (`<digits>:<20-100 of
A-Z a-z 0-9 _ ->`, `400 invalid_telegram_bot_token` otherwise); `chatId` is a numeric
chat ID (negative for groups and channels) or a public `@channelname`
(`400 invalid_telegram_chat_id`). The Bot API address is fixed; only the test suite
injects a local stand-in. The token appears only in that request path: never in
responses, Audit events, logs or messages. Bot API errors become `reason` codes:
`telegram_invalid_token` (401 or 404), `telegram_chat_not_found` (400 "chat not
found"), `telegram_forbidden` (403: the bot was blocked, removed or is not a member of
the chat), `telegram_rate_limited` (429), `telegram_bad_request` (any other 400), and
otherwise the same codes as webhooks (`http_status_502`, `timeout`, ...). Telegram's
own error text is not kept.

**When alerts are sent.** Each poller pass (and each member snapshot) compares the
Network's Members with the previous pass. A Node ID that newly appears unauthorized is
announced once to every enabled channel. The same Node ID is not announced again within
`NOTIFY_COOLDOWN_SECONDS` (default 3600). When a Network goes from no enabled channel to
at least one, the first pass only records the Members already present: nothing that was
pending before is announced. A channel only receives alerts opened after it was created.
There is no retry queue: a failed delivery is retried on later passes while the Member
is still pending and the cooldown has not run out. The first failure for each alert and
channel writes a `channel.delivery_failed` Audit event; later failures are only logged.

## State database

The state database is `state.sqlite3` in `STATE_DIR` (default `/var/lib/zt-auth-api`,
created by the unit's `StateDirectory=`). Start-up, including `--check-config`, applies
pending schema migrations in order. A database whose schema version is newer than the
running code supports is never modified: the process exits with an explicit error
instead, so a downgrade cannot corrupt data.

## Member representation

```json
{
  "nodeId": "aaaaaaaaaa",
  "authorized": true,
  "name": "laptop",
  "ipAssignments": ["192.0.2.20"],
  "clientVersion": "1.16.2",
  "creationTime": 1700000000000,
  "deviceInfo": {
    "virtualMac": null,
    "physicalIp": "203.0.113.10",
    "os": null,
    "architecture": null
  },
  "controller": false,
  "protected": false,
  "online": true,
  "lastSeenMs": 1700000000000,
  "lastSeenAgoMs": 1200,
  "latency": 18,
  "pathType": "direct",
  "onlineSinceMs": 1699999000000
}
```

`clientVersion`, `creationTime`, `lastSeenMs`, `lastSeenAgoMs`, `latency`, `pathType`
and `onlineSinceMs` are nullable. `deviceInfo` and all four of its keys are always present; every value inside
it is nullable. `/v1/members` also returns:

```json
{
  "observedAtMs": 1700000001200,
  "onlineWindowMs": 120000,
  "peerTelemetry": {"status":"ok"},
  "members": []
}
```

Member details come from the embedded controller. Peer telemetry is fetched once per
snapshot from `/peer` and cached for at most five seconds. A member joins a peer only
when `member.nodeId == peer.address`. `lastSeenMs` is the maximum valid
`paths[].lastReceive`. Small future clock skew is clamped to zero and negative latency
becomes `null`.

`online` is `true` for a Member that is a Peer in the Controller's `/peer` table and
either has `pathType="direct"` with `observedAtMs - lastSeenMs < onlineWindowMs`, or has
`pathType="relayed"`. ZeroTier keeps a non-Root Peer in its table only while it has
received something from it, direct or relayed, within its activity timeout (500 s), and
a relayed Peer's paths carry no fresh receive time, so being in the table is the signal.
Consequence: a relayed Member that goes away keeps reading online until ZeroTier drops
it from the peer table, which can take several minutes (ZeroTier's activity timeout is about 500 s), while a direct one reads offline once the online window passes. The same rule
gives `online` in `GET /v1/peers`, the online counts and the Direct / Relayed ratio.

- `deviceInfo.physicalIp` is the IP portion of one matching peer path address, without
  its transport port. Selection prefers `active=true` with `expired=false`, then
  `preferred=true`, then the latest integer `lastReceive`, then the path address in
  lexical order. Both IPv4 and IPv6 are accepted; malformed addresses are ignored.
- Failed peer telemetry, no matching peer, or no usable path produces
  `deviceInfo.physicalIp=null` and does not affect member administration.
- `deviceInfo.virtualMac` is populated only for the local controller from
  `/network/{networkId}.mac`. Invalid or unavailable local network data produces
  `null`; ordinary remote members remain `null`.
- `deviceInfo.os` and `deviceInfo.architecture` are currently always `null`; the
  service does not infer them.
- Device information is diagnostic only. Physical IP values are not included in
  mutation audit events or verification output.
- Successful `/peer` with no matching peer: `online=false`; timestamps/latency `null`.
- Failed, timed-out, or malformed `/peer`: `peerTelemetry.status="unavailable"` and all
  telemetry fields for ordinary members, including `online`, are `null`. Member
  administration remains available and `/v1/ready` reports `status="degraded"`.
- `pathType` is `"direct"` when the matching peer has a path with `preferred=true`
  that is not `expired=true` (nor `active=false`), and `"relayed"` when the peer is in
  the peer table without such a path (its traffic goes through a Root). It is `null`
  without a matching peer, when peer telemetry is unavailable, for the local
  controller, and in mutation responses.
- `onlineSinceMs` is set only when `online=true`: the time this process first observed
  the Member's current unbroken online period. Every `/v1/members` snapshot and every
  poller pass is an observation; seeing the Member offline (`online=false`) or no longer
  a Member ends the period, while unknown telemetry (`online=null`) leaves it as is.
  Switching between direct and relayed does not end a period.
  Periods are kept in the state database but reset at start-up, so a Member online
  across a restart counts from the restart. Deleting or rejecting a Member ends its
  period; a later rejoin starts a new one. Mutation responses carry `null`.
- The local controller is identified by the first ten hexadecimal characters of the
  network ID. Because a successful snapshot is served by that controller and it does
  not appear as its own `/peer`, its member has `controller=true`, `protected=true`,
  and `online=true`; unavailable peer-only fields remain `null`.

## Peers and Roots

`GET /v1/peers` serves the connectivity panel:

```json
{
  "networkId": "deadbeef00c0ffee",
  "observedAtMs": 1700000001200,
  "peerTelemetry": {"status": "ok"},
  "peers": [
    {"nodeId": "aaaaaaaaaa", "name": "laptop", "pathType": "direct",
     "latency": 12, "version": "1.14.2", "online": true},
    {"nodeId": "bbbbbbbbbb", "name": "phone", "pathType": "relayed",
     "latency": null, "version": "1.16.0", "online": true}
  ],
  "roots": [
    {"nodeId": "1111111111", "role": "planet", "endpoints": ["203.0.113.1/9993"],
     "latency": 80, "version": "1.14.2", "reachable": true}
  ],
  "requestId": "..."
}
```

- `peers` holds only Peers (entries of the Controller's `/peer` table) whose address is
  a Member of this Network, ordered by `nodeId`. Peers of other Networks and unrelated
  leaves are never returned, and member Peers carry no transport address (no Physical
  IP). The local controller is not its own Peer and is absent.
- `pathType` is derived as in the member representation. ZeroTier reports `latency`
  only for the preferred direct path, so a relayed Peer has `latency=null`.
- `online` is the same value as the Member's `online` in `/v1/members` (direct with a
  path receive inside the online window, or relayed).
- `roots` lists the `/peer` entries with role `PLANET` or `MOON`, planets first, then by
  `nodeId`. `endpoints` are the Root's path addresses (`ip/port`, ZeroTier's order,
  deduplicated); ZeroTier only accepts a Root's paths on the IPs of its stable
  endpoints, so these are public infrastructure addresses. `reachable` means the Root
  has a preferred live path. Roots are the Controller's, so every Network sees the same
  list.
- `version` is `major.minor.rev`, or `null` while ZeroTier does not know it (`-1`).
- Failed, timed-out, or malformed `/peer`: `peerTelemetry.status="unavailable"` and
  `peers`/`roots` are empty.

## State and safety policy

- A fixed assignment may use any usable address in the configured managed subnet
  (`SUBNET`, currently `192.0.2.0/24`) that is not assigned to another controller
  member.
- The ZeroTier automatic pool may overlap the manually selected address. The controller
  treats member `ipAssignments` as allocated and skips them during later automatic
  allocation; the wrapper still performs an explicit conflict check before every write.
- “Unused” means absent from controller member assignments; the service does not infer
  availability from online state or an ICMP/ARP probe.
- Only the controller node (`networkId[0:10]`, currently `deadbeef00`) is protected.
  It cannot be rejected, deauthorized, deleted, cleared, or assigned a different IP.
  Renaming and authorization are allowed.
- Writes are serialized in-process and controller state is read before and after a
  mutation. Direct out-of-band controller writes remain an external race boundary.
- Rejecting or deleting an absent member is an idempotent success. Rejecting an already
  authorized member is `409 state_conflict`.
- Rejection is not a denylist. A requesting online node may reappear as pending.

Typical status codes: `200`, `400`, `401`, `403`, `404`, `409`, `411`, `413`, `415`,
`502`, `503`, and `504`. Every attempted mutation emits one redacted structured audit
event containing timestamp, request ID, caller label, action, node ID, outcome, HTTP
status, and changed field names—never names, IP values, credentials, or request bodies.
