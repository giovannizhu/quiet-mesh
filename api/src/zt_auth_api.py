#!/usr/bin/env python3
"""Hardened, standard-library ZeroTier controller micro-API."""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import hmac
import ipaddress
import http.client
import json
import logging
import os
import re
import secrets
import socket
import sqlite3
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable, Iterator, Protocol


NODE_RE = re.compile(r"^[0-9a-f]{10}$")
NWID_RE = re.compile(r"^[0-9a-f]{16}$")
MAC_RE = re.compile(r"^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$")
REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
JSON_TYPE = "application/json"
MAX_JSON_BODY = 8 * 1024
MAX_UPSTREAM_BODY = 2 * 1024 * 1024
ALLOWED_CALLERS = frozenset({"pages-backend", "operator-test"})
# Features this backend offers, reported in GET /v1/network so callers can gate UI.
CAPABILITIES = ("audit", "memberTelemetry", "networkConfig", "notifications", "peers")
STATE_DB_NAME = "state.sqlite3"
AUDIT_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000
AUDIT_MAX_EVENTS = 5000
# Member mutation action -> persisted Audit event type.
MEMBER_EVENT_TYPES = {
    "approve": "member.approved",
    "reject": "member.rejected",
    "patch": "member.updated",
    "deauthorize": "member.deauthorized",
    "delete": "member.deleted",
}
# A successful Network config change; nodeId is null.
CONFIG_EVENT_TYPE = "config.updated"
# Notification channel changes and failed alert deliveries, also persisted.
CHANNEL_EVENT_TYPES = (
    "channel.created",
    "channel.updated",
    "channel.deleted",
    "channel.delivery_failed",
)
AUDIT_EVENT_TYPES = frozenset((*MEMBER_EVENT_TYPES.values(), CONFIG_EVENT_TYPE, *CHANNEL_EVENT_TYPES))
AUDIT_PAGE_DEFAULT = 50
# Who made a change: a role, not a person (one shared owner password per Network, one
# Admin per deployment). The BFF states it in ACTOR_HEADER; the poller records "system".
ACTOR_HEADER = "X-Actor"
AUDIT_ACTORS = frozenset({"owner", "admin", "system"})
AUDIT_PAGE_MAX = 200
MAX_NETWORK_NAME_BYTES = 127
# Controller limits for editable Network config lists.
MAX_ROUTES = 64
MAX_POOLS = 32
MAX_DNS_SERVERS = 4
DOMAIN_RE = re.compile(
    r"^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*"
    r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.?$"
)
POLL_INTERVAL_DEFAULT_S = 30
NOTIFY_COOLDOWN_DEFAULT_S = 3600
NOTIFY_TIMEOUT_S = 5
# Telegram channels always use the official Bot API; only tests inject another base.
TELEGRAM_API_BASE = "https://api.telegram.org"
CHANNEL_TYPES = ("telegram", "webhook")
# A bot token as BotFather issues it: "<bot id>:<secret>". Strict, since it goes in a URL path.
TELEGRAM_BOT_TOKEN_RE = re.compile(r"^[0-9]{1,20}:[A-Za-z0-9_-]{20,100}$")
# A numeric chat ID (groups and channels are negative) or a public "@channelname".
TELEGRAM_CHAT_ID_RE = re.compile(r"^(-?[0-9]{1,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$")
NOTIFY_LOCALES = ("en", "zh")
MAX_CHANNELS_PER_NETWORK = 10
CHANNEL_ID = r"[0-9a-f]{16}"  # one Notification channel ID: secrets.token_hex(8)
CHANNEL_ID_RE = re.compile(rf"^{CHANNEL_ID}$")
# Why a purge removed every channel of a Network: the Registry deleted it, or it was
# claimed (again) and the claim starts from a clean slate. The first is the default.
PURGE_REASONS = ("network_removed", "network_claimed")


class ApiError(Exception):
    """A safe, caller-visible API error."""

    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        details: dict[str, Any] | None = None,
    ):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        # Extra machine-readable keys sent inside "error" (e.g. the offending field).
        self.details = details or {}


class UpstreamError(Exception):
    """A sanitized local ZeroTier API error."""

    def __init__(
        self, status: int, code: str, message: str, upstream_status: int | None = None
    ):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        # The local API's own HTTP status, when it answered with an error.
        self.upstream_status = upstream_status


def _read_secret(path: str, label: str) -> str:
    try:
        with open(path, "r", encoding="utf-8") as handle:
            value = handle.read(4097)
    except OSError as exc:
        raise RuntimeError(f"cannot read {label} credential") from exc
    if len(value) > 4096:
        raise RuntimeError(f"{label} credential is too large")
    value = value.strip()
    if not value:
        raise RuntimeError(f"empty {label} credential")
    return value


def _env_int(name: str, default: int, minimum: int, maximum: int) -> int:
    raw = os.environ.get(name, str(default))
    try:
        value = int(raw)
    except ValueError as exc:
        raise RuntimeError(f"{name} must be an integer") from exc
    if not minimum <= value <= maximum:
        raise RuntimeError(f"{name} must be between {minimum} and {maximum}")
    return value


def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name, "true" if default else "false").strip().lower()
    if raw == "true":
        return True
    if raw == "false":
        return False
    raise RuntimeError(f"{name} must be true or false")


def _validate_local_url(raw: str) -> str:
    parsed = urllib.parse.urlsplit(raw.rstrip("/"))
    if parsed.scheme != "http" or parsed.username or parsed.password:
        raise RuntimeError("ZT_HOST must be an unauthenticated loopback HTTP URL")
    if parsed.path or parsed.query or parsed.fragment:
        raise RuntimeError("ZT_HOST must not contain a path, query, or fragment")
    if parsed.hostname not in {"127.0.0.1", "::1", "localhost"}:
        raise RuntimeError("ZT_HOST must use a loopback host")
    try:
        _ = parsed.port
    except ValueError as exc:
        raise RuntimeError("ZT_HOST contains an invalid port") from exc
    return raw.rstrip("/")


def _managed_subnet_setting(raw: str, label: str) -> ipaddress.IPv4Network:
    """A managed subnet as configured: a canonical IPv4 network with usable host addresses."""
    try:
        subnet = ipaddress.ip_network(raw, strict=True)
    except ValueError as exc:
        raise RuntimeError(f"{label} must be a canonical IPv4 network") from exc
    if not isinstance(subnet, ipaddress.IPv4Network):
        raise RuntimeError(f"{label} must be IPv4")
    if subnet.prefixlen > 30:
        raise RuntimeError(f"{label} must contain usable host addresses")
    return subnet


def _public_url_from_env() -> str | None:
    """PUBLIC_URL: the console's external base URL, used for links in notifications."""
    raw = os.environ.get("PUBLIC_URL", "").strip()
    if not raw:
        return None
    invalid = RuntimeError(
        "PUBLIC_URL must be an http(s) URL such as https://mesh.example.com, "
        "without credentials, query, or fragment"
    )
    try:
        parsed = urllib.parse.urlsplit(raw)
        _ = parsed.port
    except ValueError as exc:
        raise invalid from exc
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or any(char.isspace() or ord(char) < 32 for char in raw)
    ):
        raise invalid
    return raw.rstrip("/")


def _network_scope_from_env() -> tuple[str, tuple[str, ...]]:
    """Parse NETWORK_SCOPE: ``single`` (default), ``all``, or a list of Network IDs."""
    raw = os.environ.get("NETWORK_SCOPE", "").strip()
    if raw.lower() in {"", "single"}:
        return "single", ()
    if raw.lower() == "all":
        return "all", ()
    ids = [item.strip().lower() for item in raw.split(",")]
    if not ids or not all(NWID_RE.fullmatch(item) for item in ids):
        raise RuntimeError(
            "NETWORK_SCOPE must be single, all, or a comma-separated list of "
            "16-hexadecimal-character Network IDs"
        )
    if len({item[:10] for item in ids}) != 1:
        raise RuntimeError("NETWORK_SCOPE Network IDs must share the same Controller")
    return "list", tuple(sorted(set(ids)))


@dataclass(frozen=True)
class ControllerAccess:
    """The Controller's local API and token: all the Controller client needs."""

    zt_host: str
    zt_token: str
    upstream_timeout_s: int

    @classmethod
    def from_config(cls, config: "Config") -> "ControllerAccess":
        """The Controller access part of the backend's configuration."""
        return cls(config.zt_host, config.zt_token, config.upstream_timeout_s)


@dataclass(frozen=True)
class Config:
    # nwid and subnet apply to network_scope="single" only; multi-Network scopes
    # ("all" or "list") take each Network's subnet from its Controller routes.
    nwid: str | None
    bind_host: str
    bind_port: int
    zt_host: str
    api_token: str
    zt_token: str
    subnet: ipaddress.IPv4Network | None
    online_window_ms: int
    peer_cache_ms: int
    clock_skew_ms: int
    upstream_timeout_s: int
    client_timeout_s: int
    require_network_id_header: bool
    network_scope: str = "single"
    network_ids: tuple[str, ...] = ()
    # Directory holding the state database; None keeps state in memory (tests only).
    state_dir: str | None = None
    audit_max_age_ms: int = AUDIT_MAX_AGE_MS
    audit_max_events: int = AUDIT_MAX_EVENTS
    poll_interval_s: int = POLL_INTERVAL_DEFAULT_S
    # Console base URL for links in notifications; None sends messages without a link.
    public_url: str | None = None
    # Lets webhook targets be private addresses and plain HTTP (Docker on a LAN).
    notify_allow_private_targets: bool = False
    # A Node ID alerted once is not alerted again within this many seconds.
    notify_cooldown_s: int = NOTIFY_COOLDOWN_DEFAULT_S

    @classmethod
    def from_env(cls) -> "Config":
        network_scope, network_ids = _network_scope_from_env()
        nwid: str | None = None
        subnet: ipaddress.IPv4Network | None = None
        if network_scope != "single":
            for name in ("NWID", "SUBNET"):
                if os.environ.get(name, "").strip():
                    raise RuntimeError(
                        f"{name} applies only to NETWORK_SCOPE=single; multi-Network "
                        "scopes take each Network's subnet from its Controller routes"
                    )
        else:
            nwid = os.environ.get("NWID", "").strip().lower()
            if not NWID_RE.fullmatch(nwid):
                raise RuntimeError("NWID must be 16 hexadecimal characters")
            subnet = _managed_subnet_setting(
                os.environ.get("SUBNET", "192.0.2.0/24"), "SUBNET"
            )

        bind_host = os.environ.get("BIND_HOST", "127.0.0.1").strip()
        if bind_host not in {"127.0.0.1", "::1"}:
            raise RuntimeError("BIND_HOST must be a literal loopback address")
        api_token = _read_secret(
            os.environ.get(
                "API_TOKEN_FILE", "/run/credentials/zt-auth-api.service/api-token"
            ),
            "API bearer",
        )
        if len(api_token.encode("utf-8")) < 32:
            raise RuntimeError("API bearer credential must contain at least 32 bytes")
        zt_token = _read_secret(
            os.environ.get(
                "ZT_TOKEN_FILE", "/run/credentials/zt-auth-api.service/zt-token"
            ),
            "ZeroTier",
        )
        state_dir = os.environ.get("STATE_DIR", "/var/lib/zt-auth-api").strip()
        if not os.path.isabs(state_dir):
            raise RuntimeError("STATE_DIR must be an absolute directory path")

        return cls(
            nwid=nwid,
            bind_host=bind_host,
            bind_port=_env_int("BIND_PORT", 8090, 1, 65535),
            zt_host=_validate_local_url(
                os.environ.get("ZT_HOST", "http://127.0.0.1:9993")
            ),
            api_token=api_token,
            zt_token=zt_token,
            subnet=subnet,
            online_window_ms=_env_int("ONLINE_WINDOW_MS", 120000, 1000, 3600000),
            peer_cache_ms=_env_int("PEER_CACHE_MS", 5000, 0, 5000),
            clock_skew_ms=_env_int("CLOCK_SKEW_TOLERANCE_MS", 5000, 0, 60000),
            upstream_timeout_s=_env_int("UPSTREAM_TIMEOUT_SECONDS", 5, 1, 30),
            client_timeout_s=_env_int("CLIENT_TIMEOUT_SECONDS", 10, 1, 60),
            # Multi-Network scopes always require X-ZT-Network-ID.
            require_network_id_header=(
                _env_bool("REQUIRE_NETWORK_ID_HEADER", False)
                or network_scope != "single"
            ),
            network_scope=network_scope,
            network_ids=network_ids,
            state_dir=state_dir,
            poll_interval_s=_env_int(
                "POLL_INTERVAL_SECONDS", POLL_INTERVAL_DEFAULT_S, 5, 3600
            ),
            public_url=_public_url_from_env(),
            notify_allow_private_targets=_env_bool(
                "NOTIFY_ALLOW_PRIVATE_TARGETS", False
            ),
            notify_cooldown_s=_env_int(
                "NOTIFY_COOLDOWN_SECONDS", NOTIFY_COOLDOWN_DEFAULT_S, 60, 7 * 86400
            ),
        )


class ControllerClient:
    """Bounded client for the local ZeroTier controller and peer APIs.

    Member and network calls act on ``nwid``; ``for_network`` returns a client bound
    to another Network on the same Controller.
    """

    def __init__(
        self,
        access: ControllerAccess,
        nwid: str | None = None,
        opener: urllib.request.OpenerDirector | None = None,
    ):
        self.access = access
        self.nwid = nwid
        self._opener = opener or urllib.request.build_opener(
            urllib.request.ProxyHandler({})
        )

    def for_network(self, nwid: str) -> "ControllerClient":
        return ControllerClient(self.access, nwid, self._opener)

    def request(
        self, method: str, path: str, payload: dict[str, Any] | None = None
    ) -> Any:
        data = None
        headers = {"X-ZT1-Auth": self.access.zt_token, "Accept": JSON_TYPE}
        if payload is not None:
            data = json.dumps(payload, separators=(",", ":")).encode("utf-8")
            headers["Content-Type"] = JSON_TYPE
        request = urllib.request.Request(
            self.access.zt_host + path, data=data, method=method, headers=headers
        )
        try:
            with self._opener.open(
                request, timeout=self.access.upstream_timeout_s
            ) as response:
                raw = response.read(MAX_UPSTREAM_BODY + 1)
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                raise UpstreamError(
                    404, "member_not_found", "member not found", exc.code
                ) from exc
            if 400 <= exc.code < 500:
                raise UpstreamError(
                    502,
                    "controller_rejected",
                    "controller rejected the request",
                    exc.code,
                ) from exc
            raise UpstreamError(
                503, "controller_unavailable", "controller is unavailable"
            ) from exc
        except (TimeoutError, socket.timeout) as exc:
            raise UpstreamError(
                504, "controller_timeout", "controller request timed out"
            ) from exc
        except urllib.error.URLError as exc:
            if isinstance(exc.reason, (TimeoutError, socket.timeout)):
                raise UpstreamError(
                    504, "controller_timeout", "controller request timed out"
                ) from exc
            raise UpstreamError(
                503, "controller_unavailable", "controller is unavailable"
            ) from exc
        if len(raw) > MAX_UPSTREAM_BODY:
            raise UpstreamError(
                502, "controller_invalid_response", "controller response is too large"
            )
        if not raw and method == "DELETE":
            return None
        try:
            return json.loads(raw)
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise UpstreamError(
                502, "controller_invalid_response", "controller returned invalid data"
            ) from exc

    def network_ids(self) -> list[str]:
        """Every Network hosted by this Controller."""
        value = self.request("GET", "/controller/network")
        if not isinstance(value, list) or not all(
            isinstance(item, str) and NWID_RE.fullmatch(item.lower()) for item in value
        ):
            raise UpstreamError(
                502,
                "controller_invalid_response",
                "controller returned invalid network data",
            )
        return sorted({item.lower() for item in value})

    def controller_address(self) -> str:
        """The Controller's node ID, from its status API."""
        value = self.request("GET", "/status")
        address = value.get("address") if isinstance(value, dict) else None
        if not isinstance(address, str) or not NODE_RE.fullmatch(address.lower()):
            raise UpstreamError(
                502, "controller_invalid_response", "controller returned invalid status"
            )
        return address.lower()

    def create_network(self, address: str, payload: dict[str, Any]) -> str:
        """Create a Network with a Controller-generated ID under ``address``; its ID."""
        value = self.request("POST", f"/controller/network/{address}______", payload)
        nwid = value.get("id") if isinstance(value, dict) else None
        if (
            not isinstance(nwid, str)
            or not NWID_RE.fullmatch(nwid.lower())
            or not nwid.lower().startswith(address)
        ):
            raise UpstreamError(
                502,
                "controller_invalid_response",
                "controller returned invalid network data",
            )
        return nwid.lower()

    def member_ids(self) -> list[str]:
        value = self.request(
            "GET", f"/controller/network/{self.nwid}/member"
        )
        if not isinstance(value, dict):
            raise UpstreamError(
                502, "controller_invalid_response", "controller returned invalid member data"
            )
        node_ids: list[str] = []
        for raw_node in value:
            if not isinstance(raw_node, str):
                raise UpstreamError(
                    502,
                    "controller_invalid_response",
                    "controller returned invalid member data",
                )
            node = raw_node.lower()
            if not NODE_RE.fullmatch(node) or node in node_ids:
                raise UpstreamError(
                    502,
                    "controller_invalid_response",
                    "controller returned invalid member data",
                )
            node_ids.append(node)
        return sorted(node_ids)

    def member(self, node: str) -> dict[str, Any]:
        value = self.request(
            "GET", f"/controller/network/{self.nwid}/member/{node}"
        )
        if not isinstance(value, dict):
            raise UpstreamError(
                502, "controller_invalid_response", "controller returned invalid member data"
            )
        normalized = dict(value)
        returned_node = str(normalized.get("nodeId", node)).lower()
        if returned_node != node or not NODE_RE.fullmatch(returned_node):
            raise UpstreamError(
                502, "controller_invalid_response", "controller returned invalid member data"
            )
        normalized["nodeId"] = node
        return normalized

    def members(self) -> list[dict[str, Any]]:
        for attempt in range(2):
            try:
                return [self.member(node) for node in self.member_ids()]
            except UpstreamError as exc:
                if exc.status != 404 or attempt == 1:
                    if exc.status == 404:
                        raise UpstreamError(
                            503,
                            "controller_snapshot_unstable",
                            "controller member snapshot changed during read",
                        ) from exc
                    raise
        raise AssertionError("unreachable")

    def network(self) -> dict[str, Any]:
        value = self.request("GET", f"/network/{self.nwid}")
        if not isinstance(value, dict):
            raise UpstreamError(
                502,
                "controller_invalid_response",
                "controller returned invalid network data",
            )
        return value

    def network_config(self) -> dict[str, Any]:
        """The Controller-side Network config (routes, IP pools, ...)."""
        value = self.request("GET", f"/controller/network/{self.nwid}")
        if not isinstance(value, dict):
            raise UpstreamError(
                502,
                "controller_invalid_response",
                "controller returned invalid network data",
            )
        return value

    def update_network_config(self, payload: dict[str, Any]) -> None:
        """Apply a partial Network config; callers verify by reading it back."""
        value = self.request("POST", f"/controller/network/{self.nwid}", payload)
        if not isinstance(value, dict):
            raise _invalid_network_config()

    def update_member(self, node: str, payload: dict[str, Any]) -> dict[str, Any]:
        value = self.request(
            "POST", f"/controller/network/{self.nwid}/member/{node}", payload
        )
        if not isinstance(value, dict):
            raise UpstreamError(
                502, "controller_invalid_response", "controller returned invalid member data"
            )
        return self.member(node)

    def delete_member(self, node: str) -> None:
        self.request("DELETE", f"/controller/network/{self.nwid}/member/{node}")


class PeerCache:
    """A synchronized, single-flight peer snapshot cache."""

    def __init__(
        self,
        client: ControllerClient,
        ttl_ms: int,
        monotonic: Callable[[], float] = time.monotonic,
    ):
        self.client = client
        self.ttl_ms = ttl_ms
        self.monotonic = monotonic
        self._condition = threading.Condition()
        self._loading = False
        self._expires_at = 0.0
        self._value: tuple[str, dict[str, dict[str, Any]]] | None = None

    def get(self) -> tuple[str, dict[str, dict[str, Any]]]:
        now = self.monotonic()
        with self._condition:
            if self._value is not None and now < self._expires_at:
                return self._value
            while self._loading:
                self._condition.wait()
                now = self.monotonic()
                if self._value is not None and now < self._expires_at:
                    return self._value
            self._loading = True
        try:
            raw = self.client.request("GET", "/peer")
            peers = self._parse(raw)
            value = ("ok", peers)
        except Exception:
            value = ("unavailable", {})
        with self._condition:
            self._value = value
            self._expires_at = self.monotonic() + self.ttl_ms / 1000
            self._loading = False
            self._condition.notify_all()
        return value

    @staticmethod
    def _parse(raw: Any) -> dict[str, dict[str, Any]]:
        if not isinstance(raw, list):
            raise ValueError("peer table is not a list")
        peers: dict[str, dict[str, Any]] = {}
        for item in raw:
            if not isinstance(item, dict):
                raise ValueError("peer entry is not an object")
            node = str(item.get("address", "")).lower()
            if not NODE_RE.fullmatch(node) or node in peers:
                raise ValueError("peer address is invalid or duplicated")
            peers[node] = item
        return peers


def _integer(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _version(peer: dict[str, Any] | None, member: dict[str, Any]) -> str | None:
    candidates = (
        (peer, ("versionMajor", "versionMinor", "versionRev")),
        (member, ("vMajor", "vMinor", "vRev")),
    )
    for source, keys in candidates:
        if source and all(
            _integer(source.get(key)) is not None and source[key] >= 0 for key in keys
        ):
            return ".".join(str(source[key]) for key in keys)
    return None


def _path_ip(address: Any) -> str | None:
    if not isinstance(address, str):
        return None
    raw = address.strip()
    if not raw or len(raw) > 255:
        return None

    host = raw
    bracketed = re.fullmatch(r"\[([^\]]+)\](?:(?::|/)(\d{1,5}))?", raw)
    if bracketed:
        host = bracketed.group(1)
        port = bracketed.group(2)
        if port is not None and int(port) > 65535:
            return None
    elif "/" in raw:
        possible_host, port = raw.rsplit("/", 1)
        if not port.isdigit() or int(port) > 65535:
            return None
        host = possible_host
    elif raw.count(":") == 1 and "." in raw:
        possible_host, port = raw.rsplit(":", 1)
        if not port.isdigit() or int(port) > 65535:
            return None
        host = possible_host

    host = host.split("%", 1)[0]
    try:
        return str(ipaddress.ip_address(host))
    except ValueError:
        return None


def _managed_subnet(network_config: dict[str, Any]) -> ipaddress.IPv4Network | None:
    """Derive a Network's managed subnet from its Controller routes.

    Candidates are IPv4 routes without ``via`` that hold at least two usable
    hosts. With an IPv4 assignment pool, the first candidate containing the
    first such pool wins; without one, exactly one candidate must exist.
    """
    routes = network_config.get("routes")
    candidates: list[ipaddress.IPv4Network] = []
    for route in routes if isinstance(routes, list) else []:
        if not isinstance(route, dict) or route.get("via") not in (None, ""):
            continue
        try:
            target = ipaddress.ip_network(route.get("target"), strict=True)
        except (TypeError, ValueError):
            continue
        if isinstance(target, ipaddress.IPv4Network) and target.prefixlen <= 30:
            candidates.append(target)
    pools = network_config.get("ipAssignmentPools")
    for pool in pools if isinstance(pools, list) else []:
        if not isinstance(pool, dict):
            continue
        try:
            start = ipaddress.ip_address(pool.get("ipRangeStart"))
            end = ipaddress.ip_address(pool.get("ipRangeEnd"))
        except (TypeError, ValueError):
            continue
        if isinstance(start, ipaddress.IPv4Address) and isinstance(
            end, ipaddress.IPv4Address
        ):
            return next(
                (net for net in candidates if start in net and end in net), None
            )
    return candidates[0] if len(candidates) == 1 else None


def _path_type(peer: dict[str, Any]) -> str:
    """Direct / Relayed for a Peer in the Controller's peer table.

    ZeroTier marks the path it currently sends over as ``preferred``; with no
    preferred, unexpired path the Peer is reached through a Root.
    """
    paths = peer.get("paths")
    for path in paths if isinstance(paths, list) else []:
        if (
            isinstance(path, dict)
            and path.get("preferred") is True
            and path.get("expired") is not True
            and path.get("active") is not False
        ):
            return "direct"
    return "relayed"


def _online(path_type: str, last_seen_age_ms: int | None, window_ms: int) -> bool:
    """Online for a Peer in the Controller's peer table, for every view of a Member.

    A Direct Peer needs a path receive inside the online window. A Relayed Peer
    is online as long as it stays in the table: ZeroTier keeps a non-Root Peer
    there only while something, direct or relayed, was received from it within
    its activity timeout (500 s), and a relayed Peer's paths carry no fresh
    receive time. So a relayed Peer that goes away reads offline only once
    ZeroTier drops it from the table, up to several minutes later.
    """
    if path_type == "relayed":
        return True
    return last_seen_age_ms is not None and last_seen_age_ms < window_ms


# ZeroTier peer roles (GET /peer ``role``) that make a Peer one of the Controller's Roots.
ROOT_ROLES = {"PLANET": "planet", "MOON": "moon"}


def _root_endpoints(peer: dict[str, Any]) -> list[str]:
    """A Root's path addresses, in ZeroTier's order.

    ZeroTier only permits a Root's paths on the IPs of its stable endpoints
    (``Topology::isProhibitedEndpoint``), so these are public infrastructure.
    """
    endpoints: list[str] = []
    paths = peer.get("paths")
    for path in paths if isinstance(paths, list) else []:
        address = path.get("address") if isinstance(path, dict) else None
        if _path_ip(address) is not None and address not in endpoints:
            endpoints.append(address)
    return endpoints


def _physical_ip(peer: dict[str, Any] | None) -> str | None:
    if peer is None or not isinstance(peer.get("paths"), list):
        return None
    candidates: list[tuple[tuple[int, int, int, str], str]] = []
    for path in peer["paths"]:
        if not isinstance(path, dict):
            continue
        address = path.get("address")
        parsed = _path_ip(address)
        if parsed is None:
            continue
        last_receive = _integer(path.get("lastReceive"))
        candidates.append(
            (
                (
                    -int(path.get("active") is True and path.get("expired") is False),
                    -int(path.get("preferred") is True),
                    -(last_receive if last_receive is not None else -1),
                    address,
                ),
                parsed,
            )
        )
    if not candidates:
        return None
    return min(candidates, key=lambda item: item[0])[1]


def _invalid_network_config() -> UpstreamError:
    return UpstreamError(
        502, "controller_invalid_response", "controller returned invalid network config"
    )


def _config_ip(value: Any) -> str:
    if not isinstance(value, str):
        raise _invalid_network_config()
    try:
        ipaddress.ip_address(value)
    except ValueError as exc:
        raise _invalid_network_config() from exc
    return value


def _config_list(raw: dict[str, Any], name: str) -> list[Any]:
    """A list field; an older Controller that omits it has none."""
    value = raw.get(name, [])
    if not isinstance(value, list):
        raise _invalid_network_config()
    return value


def _config_bool(value: Any) -> bool:
    if not isinstance(value, bool):
        raise _invalid_network_config()
    return value


def _config_int(value: Any) -> int:
    if not isinstance(value, int) or isinstance(value, bool):
        raise _invalid_network_config()
    return value


def _config_modes(value: Any, names: tuple[str, ...]) -> dict[str, bool]:
    """An address assignment mode object; a flag the Controller omits is off."""
    if not isinstance(value, dict):
        raise _invalid_network_config()
    return {name: _config_bool(value.get(name, False)) for name in names}


def _config_route(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict) or not isinstance(value.get("target"), str):
        raise _invalid_network_config()
    try:
        ipaddress.ip_network(value["target"], strict=False)
    except ValueError as exc:
        raise _invalid_network_config() from exc
    via = value.get("via")
    return {"target": value["target"], "via": None if via in (None, "") else _config_ip(via)}


def _config_pool(value: Any) -> dict[str, str]:
    if not isinstance(value, dict):
        raise _invalid_network_config()
    return {
        "ipRangeStart": _config_ip(value.get("ipRangeStart")),
        "ipRangeEnd": _config_ip(value.get("ipRangeEnd")),
    }


def _config_dns(value: Any) -> dict[str, Any] | None:
    """The Controller reports unset DNS as an empty list (or empty fields); that is ``None``."""
    if value is None or value == []:
        return None
    if not isinstance(value, dict):
        raise _invalid_network_config()
    domain = value.get("domain", "")
    servers = value.get("servers", [])
    if not isinstance(domain, str) or not isinstance(servers, list):
        raise _invalid_network_config()
    if not domain and not servers:
        return None
    return {"domain": domain, "servers": [_config_ip(server) for server in servers]}


def _network_config_view(raw: dict[str, Any]) -> dict[str, Any]:
    """Project the Controller's Network config onto the fields the console exposes.

    Editable fields are validated and normalized; flow rules, capabilities and tags
    are passed through as read-only JSON. Anything else the Controller holds (tokens,
    bookkeeping) is dropped.
    """
    name = raw.get("name")
    if not isinstance(name, str):
        raise _invalid_network_config()
    return {
        "name": name,
        "private": _config_bool(raw.get("private")),
        "enableBroadcast": _config_bool(raw.get("enableBroadcast")),
        "mtu": _config_int(raw.get("mtu")),
        "multicastLimit": _config_int(raw.get("multicastLimit")),
        "v4AssignMode": _config_modes(raw.get("v4AssignMode"), ("zt",)),
        "v6AssignMode": _config_modes(raw.get("v6AssignMode"), ("zt", "6plane", "rfc4193")),
        "routes": [_config_route(item) for item in _config_list(raw, "routes")],
        "ipAssignmentPools": [
            _config_pool(item) for item in _config_list(raw, "ipAssignmentPools")
        ],
        "dns": _config_dns(raw.get("dns")),
        "rules": _config_list(raw, "rules"),
        "capabilities": _config_list(raw, "capabilities"),
        "tags": _config_list(raw, "tags"),
    }


def _pool_outside_routes(
    routes: list[dict[str, Any]], pools: list[dict[str, str]]
) -> int | None:
    """The index of the first IP pool not inside one route without a gateway, if any."""
    local = [
        ipaddress.ip_network(route["target"], strict=False)
        for route in routes
        if route["via"] is None
    ]
    for index, pool in enumerate(pools):
        start = ipaddress.ip_address(pool["ipRangeStart"])
        end = ipaddress.ip_address(pool["ipRangeEnd"])
        if not any(
            start.version == network.version and start in network and end in network
            for network in local
        ):
            return index
    return None


def _config_revision(view: dict[str, Any]) -> str:
    """Content hash of the exposed Network config: changes whenever any shown field does."""
    canonical = json.dumps(view, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


REVISION_RE = re.compile(r"^[0-9a-f]{64}$")
READ_ONLY_CONFIG_FIELDS = frozenset({"rules", "capabilities", "tags", "private"})


def _invalid_field(field: str, message: str, index: int | None = None) -> ApiError:
    details: dict[str, Any] = {"field": field}
    if index is not None:
        details["index"] = index
    return ApiError(400, "invalid_config_field", message, details)


def _edit_name(value: Any) -> str:
    if not isinstance(value, str):
        raise _invalid_field("name", "name must be a string")
    name = value.strip()
    if any(ord(character) < 32 or ord(character) == 127 for character in name):
        raise _invalid_field("name", "name must not contain control characters")
    if len(name.encode("utf-8")) > MAX_NETWORK_NAME_BYTES:
        raise _invalid_field("name", "name must be at most 127 UTF-8 bytes")
    return name


def _edit_int(field: str, minimum: int, maximum: int) -> Callable[[Any], int]:
    def parse(value: Any) -> int:
        if not isinstance(value, int) or isinstance(value, bool) or not minimum <= value <= maximum:
            raise _invalid_field(field, f"{field} must be an integer from {minimum} to {maximum}")
        return value

    return parse


def _edit_bool(value: Any) -> bool:
    if not isinstance(value, bool):
        raise _invalid_field("enableBroadcast", "enableBroadcast must be a boolean")
    return value


def _edit_modes(field: str, names: tuple[str, ...]) -> Callable[[Any], dict[str, bool]]:
    def parse(value: Any) -> dict[str, bool]:
        if (
            not isinstance(value, dict)
            or set(value) != set(names)
            or not all(isinstance(flag, bool) for flag in value.values())
        ):
            raise _invalid_field(field, f"{field} must set exactly {', '.join(names)}")
        return {name: value[name] for name in names}

    return parse


def _edit_ip(value: Any) -> ipaddress.IPv4Address | ipaddress.IPv6Address:
    if not isinstance(value, str):
        raise ValueError("not a string")
    return ipaddress.ip_address(value)


def _edit_list(
    field: str, maximum: int, item: Callable[[Any], dict[str, Any]]
) -> Callable[[Any], list[dict[str, Any]]]:
    def parse(value: Any) -> list[dict[str, Any]]:
        if not isinstance(value, list) or len(value) > maximum:
            raise _invalid_field(field, f"{field} must be a list of at most {maximum} entries")
        parsed: list[dict[str, Any]] = []
        for index, entry in enumerate(value):
            try:
                normalized = item(entry)
            except (TypeError, ValueError) as exc:
                raise _invalid_field(field, f"{field} entry is invalid", index) from exc
            if normalized in parsed:
                raise _invalid_field(field, f"{field} entry is a duplicate", index)
            parsed.append(normalized)
        return parsed

    return parse


def _edit_route(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict) or set(value) != {"target", "via"}:
        raise ValueError("route must have exactly target and via")
    if not isinstance(value["target"], str):
        raise ValueError("target must be a string")
    target = ipaddress.ip_network(value["target"], strict=True)
    if value["via"] is None:
        return {"target": str(target), "via": None}
    via = _edit_ip(value["via"])
    if via.version != target.version:
        raise ValueError("via must be in the target's address family")
    return {"target": str(target), "via": str(via)}


def _edit_pool(value: Any) -> dict[str, str]:
    if not isinstance(value, dict) or set(value) != {"ipRangeStart", "ipRangeEnd"}:
        raise ValueError("pool must have exactly ipRangeStart and ipRangeEnd")
    start = _edit_ip(value["ipRangeStart"])
    end = _edit_ip(value["ipRangeEnd"])
    if start.version != end.version or int(start) > int(end):
        raise ValueError("pool range is invalid")
    return {"ipRangeStart": str(start), "ipRangeEnd": str(end)}


def _edit_dns(value: Any) -> dict[str, Any] | None:
    """DNS as the read view shows it: ``None`` when unset. Half-set DNS is a policy check."""
    if value is None:
        return None
    if (
        not isinstance(value, dict)
        or set(value) != {"domain", "servers"}
        or not isinstance(value["domain"], str)
        or not isinstance(value["servers"], list)
        or len(value["servers"]) > MAX_DNS_SERVERS
    ):
        raise _invalid_field("dns", "dns must be null or {domain, servers}")
    domain = value["domain"].strip().lower()
    if domain and not DOMAIN_RE.fullmatch(domain):
        raise _invalid_field("dns", "dns domain is not a valid domain name")
    try:
        servers = [str(_edit_ip(server)) for server in value["servers"]]
    except ValueError as exc:
        raise _invalid_field("dns", "dns servers must be IP addresses") from exc
    if not domain and not servers:
        return None
    return {"domain": domain, "servers": servers}


# Editable Network config fields and the parser that validates and normalizes each.
CONFIG_EDITORS: dict[str, Callable[[Any], Any]] = {
    "name": _edit_name,
    "mtu": _edit_int("mtu", 1280, 10000),
    "multicastLimit": _edit_int("multicastLimit", 0, 65535),
    "enableBroadcast": _edit_bool,
    "v4AssignMode": _edit_modes("v4AssignMode", ("zt",)),
    "v6AssignMode": _edit_modes("v6AssignMode", ("zt", "6plane", "rfc4193")),
    "routes": _edit_list("routes", MAX_ROUTES, _edit_route),
    "ipAssignmentPools": _edit_list("ipAssignmentPools", MAX_POOLS, _edit_pool),
    "dns": _edit_dns,
}


def _comparable(field: str, value: Any) -> Any:
    """A config value with addresses canonicalized, to compare requested with read values."""
    if field == "routes":
        return [
            {
                "target": str(ipaddress.ip_network(route["target"], strict=False)),
                "via": None if route["via"] is None else str(ipaddress.ip_address(route["via"])),
            }
            for route in value
        ]
    if field == "ipAssignmentPools":
        return [
            {key: str(ipaddress.ip_address(address)) for key, address in pool.items()}
            for pool in value
        ]
    if field == "dns" and value is not None:
        return {
            "domain": value["domain"].lower(),
            "servers": [str(ipaddress.ip_address(server)) for server in value["servers"]],
        }
    return value


def _controller_value(field: str, value: Any) -> Any:
    """The Controller's write form: unset DNS is an empty domain with no servers."""
    if field == "dns" and value is None:
        return {"domain": "", "servers": []}
    return value


def _config_patch(body: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    """Validate a PATCH body: the expected revision and the normalized requested values."""
    revision = body.get("expectedRevision")
    if not isinstance(revision, str) or not REVISION_RE.fullmatch(revision):
        raise ApiError(
            400,
            "invalid_expected_revision",
            "expectedRevision must be the revision last read",
        )
    desired: dict[str, Any] = {}
    for field, value in body.items():
        if field == "expectedRevision":
            continue
        if field in READ_ONLY_CONFIG_FIELDS:
            raise ApiError(
                400, "read_only_field", f"{field} is read-only", {"field": field}
            )
        editor = CONFIG_EDITORS.get(field)
        if editor is None:
            raise ApiError(
                400, "unknown_field", "request contains an unknown field", {"field": field}
            )
        desired[field] = editor(value)
    if not desired:
        raise ApiError(400, "empty_patch", "patch must change at least one field")
    return revision, desired


@dataclass(frozen=True)
class NetworkScope:
    """The Network a request acts on, with its Controller client and address policy."""

    nwid: str
    client: ControllerClient
    subnet: ipaddress.IPv4Network | None

    @property
    def controller_node_id(self) -> str:
        return self.nwid[:10]


@dataclass(frozen=True)
class Change:
    """Who asked for one write and where; the handler builds it once per request.

    An unknown caller is recorded as ``pages-backend`` and an unknown or missing
    actor as null: neither is a reason to refuse the request.
    """

    scope: NetworkScope
    request_id: str
    caller: str = "pages-backend"
    actor: str | None = None

    def __post_init__(self) -> None:
        if self.caller not in ALLOWED_CALLERS:
            object.__setattr__(self, "caller", "pages-backend")
        if self.actor not in AUDIT_ACTORS:
            object.__setattr__(self, "actor", None)


# Incremental schema migrations; the database's PRAGMA user_version counts how
# many have been applied. Append only: never edit a released migration.
STATE_MIGRATIONS: tuple[tuple[str, ...], ...] = (
    (
        """CREATE TABLE audit_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            network_id TEXT NOT NULL,
            timestamp_ms INTEGER NOT NULL,
            type TEXT NOT NULL,
            node_id TEXT,
            changed_fields TEXT NOT NULL DEFAULT '[]',
            request_id TEXT NOT NULL
        )""",
        "CREATE INDEX audit_events_network_id ON audit_events (network_id, id)",
        """CREATE INDEX audit_events_network_time
            ON audit_events (network_id, timestamp_ms)""",
    ),
    (
        # One row per Member currently observed online: when that period began.
        """CREATE TABLE online_observations (
            network_id TEXT NOT NULL,
            node_id TEXT NOT NULL,
            online_since_ms INTEGER NOT NULL,
            PRIMARY KEY (network_id, node_id)
        ) WITHOUT ROWID""",
    ),
    (
        # Notification channel events name their channel; failures carry a reason code.
        "ALTER TABLE audit_events ADD COLUMN channel_id TEXT",
        "ALTER TABLE audit_events ADD COLUMN reason TEXT",
        # Secrets (webhook URL, HMAC key, bot token) live only here (ADR 0002).
        """CREATE TABLE notification_channels (
            id TEXT PRIMARY KEY,
            network_id TEXT NOT NULL,
            type TEXT NOT NULL,
            name TEXT NOT NULL,
            enabled INTEGER NOT NULL,
            locale TEXT NOT NULL,
            settings TEXT NOT NULL DEFAULT '{}',
            secrets TEXT NOT NULL,
            created_ms INTEGER NOT NULL,
            updated_ms INTEGER NOT NULL,
            last_result_ms INTEGER,
            last_result_ok INTEGER,
            last_result_reason TEXT
        )""",
        """CREATE INDEX notification_channels_network
            ON notification_channels (network_id, created_ms)""",
        # A watched Network (one with an enabled channel): its Members at the last poll.
        """CREATE TABLE notification_watch (
            network_id TEXT PRIMARY KEY,
            members TEXT NOT NULL
        ) WITHOUT ROWID""",
        # One alert per new Pending member. Open while channels still owe a
        # delivery; kept after closing until the cooldown has passed.
        """CREATE TABLE notification_alerts (
            network_id TEXT NOT NULL,
            node_id TEXT NOT NULL,
            alerted_ms INTEGER NOT NULL,
            first_seen_ms INTEGER NOT NULL,
            client_version TEXT,
            open INTEGER NOT NULL,
            delivered TEXT NOT NULL DEFAULT '[]',
            failed TEXT NOT NULL DEFAULT '[]',
            PRIMARY KEY (network_id, node_id)
        ) WITHOUT ROWID""",
    ),
    (
        # Who made the change (owner, admin or system); null for events written earlier.
        "ALTER TABLE audit_events ADD COLUMN actor TEXT",
    ),
)


class StateStore:
    """The backend's operational state (ADR 0002) in a standard-library SQLite file.

    Opening the store applies pending schema migrations and refuses a database
    written by a newer release.
    """

    def __init__(
        self,
        state_dir: str | None,
        max_age_ms: int = AUDIT_MAX_AGE_MS,
        max_events: int = AUDIT_MAX_EVENTS,
    ):
        self.max_age_ms = max_age_ms
        self.max_events = max_events
        self._lock = threading.Lock()
        if state_dir is None:
            path = ":memory:"
        else:
            if not os.path.isdir(state_dir):
                raise RuntimeError("STATE_DIR does not exist or is not a directory")
            path = os.path.join(state_dir, STATE_DB_NAME)
        try:
            self._db = sqlite3.connect(
                path, check_same_thread=False, isolation_level=None, timeout=5
            )
        except sqlite3.Error as exc:
            raise RuntimeError("cannot open the state database") from exc
        try:
            self._migrate()
        except BaseException:
            self._db.close()
            raise

    def _migrate(self) -> None:
        supported = len(STATE_MIGRATIONS)
        try:
            version = self._db.execute("PRAGMA user_version").fetchone()[0]
        except sqlite3.DatabaseError as exc:
            raise RuntimeError("the state database is unreadable") from exc
        if version > supported:
            raise RuntimeError(
                f"state database schema version {version} is newer than this "
                f"release supports ({supported}); refusing to start. Run the "
                "release that wrote it, or restore a backup taken before the upgrade"
            )
        for index in range(version, supported):
            with self._tx():
                for statement in STATE_MIGRATIONS[index]:
                    self._db.execute(statement)
                self._db.execute(f"PRAGMA user_version = {index + 1}")

    @contextlib.contextmanager
    def _tx(self) -> Iterator[None]:
        """One write transaction: committed when the block ends, rolled back if it raises.

        The caller holds ``self._lock`` (or is the constructor). A block that
        returns early, having written nothing, commits an empty transaction.
        """
        self._db.execute("BEGIN IMMEDIATE")
        try:
            yield
        except BaseException:
            self._db.execute("ROLLBACK")
            raise
        self._db.execute("COMMIT")

    def close(self) -> None:
        with self._lock:
            self._db.close()

    def record_audit_event(
        self,
        network_id: str,
        now_ms: int,
        event_type: str,
        node_id: str | None,
        changed_fields: list[str],
        request_id: str,
        *,
        channel_id: str | None = None,
        reason: str | None = None,
        actor: str | None = None,
    ) -> None:
        with self._lock, self._tx():
            self._db.execute(
                """INSERT INTO audit_events
                    (network_id, timestamp_ms, type, node_id, changed_fields,
                     request_id, channel_id, reason, actor)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    network_id,
                    now_ms,
                    event_type,
                    node_id,
                    json.dumps(sorted(changed_fields), separators=(",", ":")),
                    request_id,
                    channel_id,
                    reason,
                    actor if actor in AUDIT_ACTORS else None,
                ),
            )
            self._prune(network_id, now_ms)

    def _prune(self, network_id: str, now_ms: int) -> None:
        """Keep each Network's newest events within the age and count limits."""
        self._db.execute(
            "DELETE FROM audit_events WHERE network_id = ? AND timestamp_ms < ?",
            (network_id, now_ms - self.max_age_ms),
        )
        self._db.execute(
            """DELETE FROM audit_events WHERE network_id = ? AND id <= (
                SELECT id FROM audit_events WHERE network_id = ?
                ORDER BY id DESC LIMIT 1 OFFSET ?)""",
            (network_id, network_id, self.max_events),
        )

    def observe_online(
        self,
        network_id: str,
        observed_ms: int,
        online: set[str],
        offline: set[str],
        members: set[str],
    ) -> dict[str, int]:
        """Record one observation of a Network's Members; return their Online since.

        A Member seen online without a running period starts one at
        ``observed_ms``; one seen offline, or no longer a Member, ends it. Members
        in neither set (telemetry unknown) keep whatever period they had.
        """
        with self._lock:
            current = dict(
                self._db.execute(
                    "SELECT node_id, online_since_ms FROM online_observations "
                    "WHERE network_id = ?",
                    (network_id,),
                ).fetchall()
            )
            ended = [node for node in current if node in offline or node not in members]
            started = sorted(node for node in online if node not in current)
            if not ended and not started:
                return current
            # This connection is only used under self._lock, so nothing can
            # change the rows between the read above and this write.
            with self._tx():
                self._db.executemany(
                    "DELETE FROM online_observations WHERE network_id = ? AND node_id = ?",
                    [(network_id, node) for node in ended],
                )
                self._db.executemany(
                    """INSERT INTO online_observations
                        (network_id, node_id, online_since_ms) VALUES (?, ?, ?)""",
                    [(network_id, node, observed_ms) for node in started],
                )
        for node in ended:
            del current[node]
        current.update({node: observed_ms for node in started})
        return current

    def forget_online(self, network_id: str, node_id: str) -> None:
        with self._lock:
            self._db.execute(
                "DELETE FROM online_observations WHERE network_id = ? AND node_id = ?",
                (network_id, node_id),
            )

    def reset_online(self) -> None:
        """Drop every running period: a restarted process did not observe the gap."""
        with self._lock:
            self._db.execute("DELETE FROM online_observations")

    # Notification channels -------------------------------------------------

    _CHANNEL_COLUMNS = (
        "id, network_id, type, name, enabled, locale, settings, secrets, "
        "created_ms, updated_ms, last_result_ms, last_result_ok, last_result_reason"
    )

    @staticmethod
    def _channel(row: tuple[Any, ...]) -> dict[str, Any]:
        return {
            "id": row[0],
            "network_id": row[1],
            "type": row[2],
            "name": row[3],
            "enabled": bool(row[4]),
            "locale": row[5],
            "settings": json.loads(row[6]),
            "secrets": json.loads(row[7]),
            "created_ms": row[8],
            "updated_ms": row[9],
            "last_result": None
            if row[10] is None
            else {"atMs": row[10], "ok": bool(row[11]), "reason": row[12]},
        }

    def channels(
        self, network_id: str, *, enabled_only: bool = False
    ) -> list[dict[str, Any]]:
        clause = " AND enabled = 1" if enabled_only else ""
        with self._lock:
            rows = self._db.execute(
                f"SELECT {self._CHANNEL_COLUMNS} FROM notification_channels "
                f"WHERE network_id = ?{clause} ORDER BY created_ms, id",
                (network_id,),
            ).fetchall()
        return [self._channel(row) for row in rows]

    def channel(self, network_id: str, channel_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                f"SELECT {self._CHANNEL_COLUMNS} FROM notification_channels "
                "WHERE network_id = ? AND id = ?",
                (network_id, channel_id),
            ).fetchone()
        return None if row is None else self._channel(row)

    def insert_channel(self, channel: dict[str, Any], limit: int) -> bool:
        """Store a new channel; False when the Network already has ``limit``."""
        with self._lock, self._tx():
            count = self._db.execute(
                "SELECT COUNT(*) FROM notification_channels WHERE network_id = ?",
                (channel["network_id"],),
            ).fetchone()[0]
            if count >= limit:
                return False
            self._db.execute(
                """INSERT INTO notification_channels
                    (id, network_id, type, name, enabled, locale, settings,
                     secrets, created_ms, updated_ms)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    channel["id"],
                    channel["network_id"],
                    channel["type"],
                    channel["name"],
                    int(channel["enabled"]),
                    channel["locale"],
                    json.dumps(channel["settings"], separators=(",", ":")),
                    json.dumps(channel["secrets"], separators=(",", ":")),
                    channel["created_ms"],
                    channel["updated_ms"],
                ),
            )
        return True

    def update_channel(self, channel: dict[str, Any]) -> None:
        with self._lock:
            self._db.execute(
                """UPDATE notification_channels SET name = ?, enabled = ?, locale = ?,
                    settings = ?, secrets = ?, updated_ms = ?
                    WHERE network_id = ? AND id = ?""",
                (
                    channel["name"],
                    int(channel["enabled"]),
                    channel["locale"],
                    json.dumps(channel["settings"], separators=(",", ":")),
                    json.dumps(channel["secrets"], separators=(",", ":")),
                    channel["updated_ms"],
                    channel["network_id"],
                    channel["id"],
                ),
            )

    def delete_channel(self, network_id: str, channel_id: str) -> bool:
        with self._lock:
            cursor = self._db.execute(
                "DELETE FROM notification_channels WHERE network_id = ? AND id = ?",
                (network_id, channel_id),
            )
        return cursor.rowcount > 0

    def purge_channels(self, network_id: str) -> list[str]:
        """Remove every channel of a Network with its watch and alert state.

        Returns the removed channel IDs. Adding a channel later starts from a fresh
        baseline with no cooldowns carried over, as for a Network never seen before.
        """
        with self._lock, self._tx():
            rows = self._db.execute(
                "SELECT id FROM notification_channels WHERE network_id = ? "
                "ORDER BY created_ms, id",
                (network_id,),
            ).fetchall()
            for statement in (
                "DELETE FROM notification_channels WHERE network_id = ?",
                "DELETE FROM notification_watch WHERE network_id = ?",
                "DELETE FROM notification_alerts WHERE network_id = ?",
            ):
                self._db.execute(statement, (network_id,))
        return [row[0] for row in rows]

    def record_channel_result(
        self, channel_id: str, now_ms: int, ok: bool, reason: str | None
    ) -> None:
        with self._lock:
            self._db.execute(
                """UPDATE notification_channels SET last_result_ms = ?,
                    last_result_ok = ?, last_result_reason = ? WHERE id = ?""",
                (now_ms, int(ok), reason, channel_id),
            )

    # Pending member watch and alerts ----------------------------------------

    def watched_members(self, network_id: str) -> set[str] | None:
        """The Members seen at the Network's last watched poll; None before the first."""
        with self._lock:
            row = self._db.execute(
                "SELECT members FROM notification_watch WHERE network_id = ?",
                (network_id,),
            ).fetchone()
        return None if row is None else set(json.loads(row[0]))

    def watch(self, network_id: str, members: set[str]) -> None:
        with self._lock:
            self._db.execute(
                """INSERT INTO notification_watch (network_id, members) VALUES (?, ?)
                    ON CONFLICT (network_id) DO UPDATE SET members = excluded.members""",
                (network_id, json.dumps(sorted(members), separators=(",", ":"))),
            )

    def unwatch(self, network_id: str) -> None:
        """Stop watching: the next enable starts from a fresh baseline."""
        with self._lock, self._tx():
            self._db.execute(
                "DELETE FROM notification_watch WHERE network_id = ?", (network_id,)
            )
            self._db.execute(
                "UPDATE notification_alerts SET open = 0 WHERE network_id = ?",
                (network_id,),
            )

    def open_alert(
        self,
        network_id: str,
        node_id: str,
        now_ms: int,
        cooldown_ms: int,
        first_seen_ms: int,
        client_version: str | None,
    ) -> bool:
        """Open an alert unless this Node ID was alerted within the cooldown."""
        with self._lock, self._tx():
            row = self._db.execute(
                "SELECT alerted_ms FROM notification_alerts "
                "WHERE network_id = ? AND node_id = ?",
                (network_id, node_id),
            ).fetchone()
            if row is not None and now_ms - row[0] < cooldown_ms:
                return False
            self._db.execute(
                """INSERT OR REPLACE INTO notification_alerts
                    (network_id, node_id, alerted_ms, first_seen_ms,
                     client_version, open, delivered, failed)
                    VALUES (?, ?, ?, ?, ?, 1, '[]', '[]')""",
                (network_id, node_id, now_ms, first_seen_ms, client_version),
            )
        return True

    def alerts(self, network_id: str) -> list[dict[str, Any]]:
        """Every stored alert of the Network, open or closed, oldest first."""
        with self._lock:
            rows = self._db.execute(
                """SELECT node_id, alerted_ms, first_seen_ms, client_version,
                    open, delivered, failed FROM notification_alerts
                    WHERE network_id = ? ORDER BY alerted_ms, node_id""",
                (network_id,),
            ).fetchall()
        return [
            {
                "node_id": row[0],
                "alerted_ms": row[1],
                "first_seen_ms": row[2],
                "client_version": row[3],
                "open": bool(row[4]),
                "delivered": set(json.loads(row[5])),
                "failed": set(json.loads(row[6])),
            }
            for row in rows
        ]

    def save_alert(self, network_id: str, alert: dict[str, Any], *, still_open: bool) -> None:
        with self._lock:
            self._db.execute(
                """UPDATE notification_alerts SET open = ?, delivered = ?, failed = ?
                    WHERE network_id = ? AND node_id = ?""",
                (
                    int(still_open),
                    json.dumps(sorted(alert["delivered"]), separators=(",", ":")),
                    json.dumps(sorted(alert["failed"]), separators=(",", ":")),
                    network_id,
                    alert["node_id"],
                ),
            )

    def prune_alerts(self, network_id: str, before_ms: int) -> None:
        with self._lock:
            self._db.execute(
                "DELETE FROM notification_alerts "
                "WHERE network_id = ? AND open = 0 AND alerted_ms < ?",
                (network_id, before_ms),
            )

    def audit_events(
        self,
        network_id: str,
        now_ms: int,
        *,
        types: tuple[str, ...] = (),
        since_ms: int | None = None,
        until_ms: int | None = None,
        node_id: str | None = None,
        before_id: int | None = None,
        limit: int = AUDIT_PAGE_DEFAULT,
    ) -> tuple[list[dict[str, Any]], int | None]:
        """One page of a Network's events, newest first, and the next cursor."""
        clauses = ["network_id = ?", "timestamp_ms >= ?"]
        values: list[Any] = [network_id, now_ms - self.max_age_ms]
        if types:
            clauses.append(f"type IN ({','.join('?' for _ in types)})")
            values.extend(types)
        if since_ms is not None:
            clauses.append("timestamp_ms >= ?")
            values.append(since_ms)
        if until_ms is not None:
            clauses.append("timestamp_ms < ?")
            values.append(until_ms)
        if node_id is not None:
            clauses.append("node_id = ?")
            values.append(node_id)
        if before_id is not None:
            clauses.append("id < ?")
            values.append(before_id)
        with self._lock:
            rows = self._db.execute(
                "SELECT id, timestamp_ms, type, node_id, changed_fields, request_id, "
                f"channel_id, reason, actor FROM audit_events WHERE {' AND '.join(clauses)} "
                "ORDER BY id DESC LIMIT ?",
                (*values, limit + 1),
            ).fetchall()
        events = []
        for row in rows[:limit]:
            event = {
                "id": row[0],
                "timestampMs": row[1],
                "type": row[2],
                "nodeId": row[3],
                "changedFields": json.loads(row[4]),
                "requestId": row[5],
                "actor": row[8],
            }
            if row[2].startswith("channel."):
                event["channelId"] = row[6]
                event["reason"] = row[7]
            events.append(event)
        next_cursor = events[-1]["id"] if len(rows) > limit else None
        return events, next_cursor


def _audit_outcome(error: ApiError | UpstreamError) -> str:
    """A refused request is ``denied``; a server or Controller failure is an ``error``."""
    return "denied" if isinstance(error, ApiError) and error.status < 500 else "error"


class AuditTrail:
    """Every audit record of a write; nothing here ever fails the request.

    ``write`` wraps a member or Network config write: it logs one stdout audit
    line with the outcome and, when fields changed, records a durable Audit
    event. ``record`` records any other Audit event; a ``channel.*`` event also
    logs its own line. A state-store fault is logged and swallowed: the write
    itself already happened.
    """

    def __init__(
        self, state: StateStore, now_ms: Callable[[], int], *, multi_network: bool
    ):
        self.state = state
        self.now_ms = now_ms
        self.multi_network = multi_network
        self.logger = logging.getLogger("zt_auth_api.audit")
        self.notify_logger = logging.getLogger("zt_auth_api.notify")

    @contextlib.contextmanager
    def write(
        self, change: Change, kind: str, node: str | None = None
    ) -> Iterator[list[str]]:
        """Audit the block as one write; ``kind`` is a member action or ``"config"``.

        Yields the list the block fills with the names of the fields it changed.
        An ``ApiError`` or ``UpstreamError`` is logged with its outcome and
        re-raised; any other exception passes through unlogged.
        """
        changed: list[str] = []
        try:
            yield changed
        except (ApiError, UpstreamError) as exc:
            self._line(change, kind, node, _audit_outcome(exc), exc.status, code=exc.code)
            raise
        self._line(change, kind, node, "success", 200, changed)
        if changed:
            event_type = CONFIG_EVENT_TYPE if kind == "config" else MEMBER_EVENT_TYPES[kind]
            self.record(change, event_type, node=node, fields=changed)

    def record(
        self,
        change: Change,
        event_type: str,
        *,
        node: str | None = None,
        channel_id: str | None = None,
        fields: list[str] | tuple[str, ...] = (),
        reason: str | None = None,
    ) -> None:
        channel_event = event_type.startswith("channel.")
        if channel_event:
            self.notify_logger.info(
                json.dumps(
                    {
                        "event": event_type,
                        "networkId": change.scope.nwid,
                        "channelId": channel_id,
                        "nodeId": node,
                        "reason": reason,
                        "requestId": change.request_id,
                    },
                    separators=(",", ":"),
                    sort_keys=True,
                )
            )
        try:
            self.state.record_audit_event(
                change.scope.nwid,
                self.now_ms(),
                event_type,
                node,
                list(fields),
                change.request_id,
                channel_id=channel_id,
                reason=reason,
                actor=change.actor,
            )
        except sqlite3.Error:
            logger = self.notify_logger if channel_event else logging.getLogger("zt_auth_api")
            logger.error("audit_store_failure requestId=%s", change.request_id)

    def _line(
        self,
        change: Change,
        kind: str,
        node: str | None,
        outcome: str,
        status: int,
        changed: list[str] | None = None,
        code: str | None = None,
    ) -> None:
        """The stdout audit line: field names only, never values."""
        config = kind == "config"
        line: dict[str, Any] = {
            "timestampMs": self.now_ms(),
            "event": "network_config_mutation" if config else "member_mutation",
            "requestId": change.request_id,
            "caller": change.caller,
            "outcome": outcome,
            "httpStatus": status,
        }
        if not config:
            line["action"] = kind
            line["nodeId"] = node
        if self.multi_network:
            line["networkId"] = change.scope.nwid
        # A config line lists its fields on success even when none changed.
        if changed is not None and (config or changed):
            line["changedFields"] = sorted(changed)
        if code:
            line["code"] = code
        self.logger.info(json.dumps(line, separators=(",", ":"), sort_keys=True))


class Service:
    """Business policy and member/peer normalization."""

    def __init__(
        self,
        config: Config,
        client: ControllerClient | None = None,
        clock: Callable[[], float] = time.time,
        monotonic: Callable[[], float] = time.monotonic,
        state: StateStore | None = None,
        resolver: Resolver | None = None,
        telegram_api_base: str = TELEGRAM_API_BASE,
    ):
        self.config = config
        self.state = state or StateStore(
            config.state_dir, config.audit_max_age_ms, config.audit_max_events
        )
        self.multi_network = config.network_scope != "single"
        self.controller_node_id = None if self.multi_network else config.nwid[:10]
        self.client = client or ControllerClient(
            ControllerAccess.from_config(config), config.nwid
        )
        self.default_scope = (
            None
            if self.multi_network
            else NetworkScope(config.nwid, self.client, config.subnet)
        )
        self.clock = clock
        self.peer_cache = PeerCache(self.client, config.peer_cache_ms, monotonic)
        self.write_lock = threading.Lock()
        self.audit_trail = AuditTrail(
            self.state, self.now_ms, multi_network=self.multi_network
        )
        # Online since never claims a period this process did not watch.
        self.state.reset_online()
        self.poller = Poller(self, config.poll_interval_s)
        self.notifier = Notifier(
            self.state,
            self.audit_trail,
            config,
            clock=clock,
            scope_for=self.scope_for,
            resolver=resolver or _system_resolver,
            telegram_api_base=telegram_api_base,
        )
        self.poller.add_observer(self.notifier.observe)

    def now_ms(self) -> int:
        return int(self.clock() * 1000)

    def close(self) -> None:
        self.poller.stop()
        self.state.close()

    def _telemetry(
        self, peer: dict[str, Any] | None, observed_ms: int, available: bool
    ) -> dict[str, Any]:
        unknown = {
            "online": None,
            "lastSeenMs": None,
            "lastSeenAgoMs": None,
            "latency": None,
            "pathType": None,
        }
        if not available:
            return unknown
        if peer is None:
            return {**unknown, "online": False}

        receives: list[int] = []
        paths = peer.get("paths")
        if isinstance(paths, list):
            for path in paths:
                timestamp = (
                    _integer(path.get("lastReceive")) if isinstance(path, dict) else None
                )
                if (
                    timestamp is not None
                    and timestamp > 0
                    and timestamp <= observed_ms + self.config.clock_skew_ms
                ):
                    receives.append(timestamp)
        last_seen = max(receives) if receives else None
        age = None if last_seen is None else max(0, observed_ms - last_seen)
        latency = _integer(peer.get("latency"))
        if latency is None or latency < 0:
            latency = None
        path_type = _path_type(peer)
        return {
            "online": _online(path_type, age, self.config.online_window_ms),
            "lastSeenMs": last_seen,
            "lastSeenAgoMs": age,
            "latency": latency,
            "pathType": path_type,
        }

    def member_view(
        self,
        member: dict[str, Any],
        peer_status: str,
        peers: dict[str, dict[str, Any]],
        observed_ms: int,
        controller_virtual_mac: str | None = None,
        controller_node_id: str | None = None,
    ) -> dict[str, Any]:
        node = str(member.get("nodeId", "")).lower()
        if not NODE_RE.fullmatch(node):
            raise UpstreamError(
                502, "controller_invalid_response", "controller returned invalid member data"
            )
        assignments = member.get("ipAssignments")
        if not isinstance(assignments, list):
            assignments = []
        is_controller = node == (controller_node_id or self.controller_node_id)
        peer = peers.get(node)
        telemetry = self._telemetry(peer, observed_ms, peer_status == "ok")
        if is_controller:
            telemetry = {**telemetry, "online": True}
        return {
            "nodeId": node,
            "authorized": member.get("authorized") is True,
            "name": member.get("name") if isinstance(member.get("name"), str) else "",
            "ipAssignments": sorted(str(ip) for ip in assignments),
            "clientVersion": _version(peer, member),
            "creationTime": _integer(member.get("creationTime")),
            "deviceInfo": {
                "virtualMac": controller_virtual_mac if is_controller else None,
                "physicalIp": (
                    _physical_ip(peer) if peer_status == "ok" and not is_controller else None
                ),
                "os": None,
                "architecture": None,
            },
            "controller": is_controller,
            "protected": is_controller,
            **telemetry,
            "onlineSinceMs": None,
        }

    def resolve_scope(self, supplied: list[str]) -> NetworkScope:
        """Map the request's X-ZT-Network-ID values to a served Network.

        Runs before any member or network data is read from the Controller.
        """
        mismatch = ApiError(
            400, "network_id_mismatch", "X-ZT-Network-ID does not match this service"
        )
        if not supplied:
            if self.multi_network or self.config.require_network_id_header:
                raise ApiError(
                    400, "network_id_required", "X-ZT-Network-ID is required"
                )
            return self.default_scope
        if len(supplied) != 1:
            raise mismatch
        nwid = supplied[0]
        if not self.multi_network:
            if not hmac.compare_digest(nwid, self.config.nwid):
                raise mismatch
            return self.default_scope
        if not NWID_RE.fullmatch(nwid) or nwid not in self.served_network_ids():
            raise mismatch
        return self.scope_for(nwid)

    def scope_for(self, nwid: str) -> NetworkScope:
        """The scope of a served Network (callers check that it is served)."""
        if not self.multi_network:
            return self.default_scope
        return NetworkScope(nwid, self.client.for_network(nwid), None)

    def served_network_ids(self) -> list[str]:
        if self.config.network_scope == "all":
            return self.client.network_ids()
        if self.config.network_scope == "list":
            return sorted(self.config.network_ids)
        return [self.config.nwid]

    def networks_info(self) -> dict[str, Any]:
        """The Networks a multi-Network backend serves, for automatic discovery."""
        return {
            "apiVersion": 1,
            "networks": [
                {"networkId": nwid, "controllerNodeId": nwid[:10]}
                for nwid in self.served_network_ids()
            ],
        }

    def list_members(self, scope: NetworkScope | None = None) -> dict[str, Any]:
        scope = scope or self.default_scope
        members = scope.client.members()
        peer_status, peers = self.peer_cache.get()
        observed_ms = self.now_ms()
        controller_virtual_mac = self._controller_virtual_mac(scope)
        views = [
            self.member_view(
                member,
                peer_status,
                peers,
                observed_ms,
                controller_virtual_mac,
                scope.controller_node_id,
            )
            for member in members
        ]
        views.sort(
            key=lambda member: (
                member["creationTime"] is None,
                member["creationTime"] or 0,
                member["nodeId"],
            )
        )
        self._observe_online(scope, views, observed_ms)
        return {
            "members": views,
            "observedAtMs": observed_ms,
            "onlineWindowMs": self.config.online_window_ms,
            "peerTelemetry": {"status": peer_status},
        }

    def _observe_online(
        self, scope: NetworkScope, views: list[dict[str, Any]], observed_ms: int
    ) -> None:
        """Feed a member snapshot to the Online since record and fill it in.

        Every snapshot counts as an observation, so a Member that came online
        between poller ticks still gets a start time on its first read.
        """
        try:
            since = self.state.observe_online(
                scope.nwid,
                observed_ms,
                online={view["nodeId"] for view in views if view["online"] is True},
                offline={view["nodeId"] for view in views if view["online"] is False},
                members={view["nodeId"] for view in views},
            )
        except sqlite3.Error:
            logging.getLogger("zt_auth_api").error(
                "online_store_failure networkId=%s", scope.nwid
            )
            return
        for view in views:
            if view["online"] is True:
                view["onlineSinceMs"] = since.get(view["nodeId"])

    def _controller_virtual_mac(self, scope: NetworkScope) -> str | None:
        try:
            network = scope.client.network()
        except Exception:
            return None
        mac = network.get("mac")
        if not isinstance(mac, str):
            return None
        normalized = mac.strip().lower()
        return normalized if MAC_RE.fullmatch(normalized) else None

    def ready(self, scope: NetworkScope | None = None) -> tuple[int, dict[str, Any]]:
        scope = scope or self.default_scope
        scope.client.member_ids()
        peer_status, _ = self.peer_cache.get()
        return 200, {
            "status": "ready" if peer_status == "ok" else "degraded",
            "controller": {"status": "ok"},
            "peerTelemetry": {"status": peer_status},
        }

    def network_info(self, scope: NetworkScope | None = None) -> dict[str, Any]:
        scope = scope or self.default_scope
        subnet = self.managed_subnet(scope)
        if (
            not isinstance(subnet, ipaddress.IPv4Network)
            or subnet.prefixlen > 30
            or not NWID_RE.fullmatch(scope.nwid)
        ):
            raise RuntimeError("invalid network discovery configuration")
        first = subnet.network_address + 1
        last = subnet.broadcast_address - 1
        controller_node_id = scope.nwid[:10]
        if (
            first not in subnet
            or last not in subnet
            or int(first) > int(last)
            or controller_node_id != scope.controller_node_id
            or not NODE_RE.fullmatch(controller_node_id)
        ):
            raise RuntimeError("invalid network discovery configuration")
        return {
            "apiVersion": 1,
            "networkId": scope.nwid,
            "controllerNodeId": controller_node_id,
            "managedSubnet": str(subnet),
            "usableIpRange": {
                "first": str(first),
                "last": str(last),
            },
            "capabilities": list(CAPABILITIES),
        }

    def network_config(self, scope: NetworkScope) -> dict[str, Any]:
        view = _network_config_view(scope.client.network_config())
        return {
            "networkId": scope.nwid,
            "revision": _config_revision(view),
            "config": view,
        }

    def update_network_config(
        self, change: Change, body: dict[str, Any]
    ) -> dict[str, Any]:
        """Apply whitelisted Network config fields under the write lock, then verify.

        The caller's ``expectedRevision`` must match the config as read inside the
        lock; the Controller's state is read back and every changed field compared.
        """
        scope = change.scope
        with self.audit_trail.write(change, "config") as changed:
            expected_revision, desired = _config_patch(body)
            with self.write_lock:
                current = _network_config_view(scope.client.network_config())
                if not hmac.compare_digest(expected_revision, _config_revision(current)):
                    raise ApiError(
                        409, "revision_conflict", "network config changed since it was read"
                    )
                changed.extend(
                    sorted(
                        field
                        for field, value in desired.items()
                        if _comparable(field, current[field]) != _comparable(field, value)
                    )
                )
                self._check_config_rules(
                    scope, current, {field: desired[field] for field in changed}
                )
                if changed:
                    scope.client.update_network_config(
                        {field: _controller_value(field, desired[field]) for field in changed}
                    )
                view = _network_config_view(scope.client.network_config())
                if any(
                    _comparable(field, view[field]) != _comparable(field, desired[field])
                    for field in changed
                ):
                    raise UpstreamError(
                        502,
                        "controller_state_mismatch",
                        "controller did not apply the network config",
                    )
        return {
            "networkId": scope.nwid,
            "revision": _config_revision(view),
            "config": view,
            "changedFields": list(changed),
        }

    def _check_config_rules(
        self, scope: NetworkScope, current: dict[str, Any], changes: dict[str, Any]
    ) -> None:
        """Refuse changes that would cut the Network or its Members off (422)."""
        dns = changes.get("dns")
        if dns is not None and (not dns["domain"] or not dns["servers"]):
            raise ApiError(
                422,
                "dns_incomplete",
                "dns domain and servers must be set together",
                {"field": "dns"},
            )
        if "routes" not in changes and "ipAssignmentPools" not in changes:
            return
        result = {**current, **changes}
        routes = [
            (ipaddress.ip_network(route["target"], strict=False), route["via"])
            for route in result["routes"]
        ]
        if "routes" in changes:
            subnet = scope.subnet or _managed_subnet(current)
            if subnet is not None and (subnet, None) not in routes:
                raise ApiError(
                    422,
                    "managed_route_removed",
                    "the route of the managed subnet cannot be removed",
                    {"field": "routes"},
                )
            affected = self._members_uncovered(scope, current["routes"], routes)
            if affected:
                raise ApiError(
                    422,
                    "members_outside_routes",
                    "authorized members would have addresses outside every route",
                    {"field": "routes", "members": affected},
                )
        index = _pool_outside_routes(result["routes"], result["ipAssignmentPools"])
        if index is not None:
            raise ApiError(
                422,
                "pool_outside_routes",
                "every IP pool must lie inside one route without a gateway",
                {"field": "ipAssignmentPools", "index": index},
            )

    @staticmethod
    def _members_uncovered(
        scope: NetworkScope,
        current_routes: list[dict[str, Any]],
        routes: list[tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, str | None]],
    ) -> list[dict[str, Any]]:
        """Authorized Members whose managed IPs a route covers now but none would after."""

        def covered(ip: Any, networks: list[Any]) -> bool:
            return any(ip.version == net.version and ip in net for net in networks)

        before = [ipaddress.ip_network(route["target"], strict=False) for route in current_routes]
        after = [network for network, _ in routes]
        affected: list[dict[str, Any]] = []
        for item in scope.client.members():
            assignments = item.get("ipAssignments")
            if item.get("authorized") is not True or not isinstance(assignments, list):
                continue
            lost: list[str] = []
            for raw in assignments:
                try:
                    ip = ipaddress.ip_address(str(raw))
                except ValueError:
                    continue
                if covered(ip, before) and not covered(ip, after):
                    lost.append(str(ip))
            if lost:
                affected.append({"nodeId": str(item["nodeId"]).lower(), "ips": lost})
        return sorted(affected, key=lambda entry: entry["nodeId"])

    def peers(self, scope: NetworkScope) -> dict[str, Any]:
        """The Peers that are Members of ``scope``'s Network, and the Controller's Roots.

        Member Peers carry no transport address; their ``online`` is the same
        rule as GET /v1/members (see ``_online``).
        """
        members = {member["nodeId"]: member for member in scope.client.members()}
        peer_status, table = self.peer_cache.get()
        observed_ms = self.now_ms()
        member_peers: list[dict[str, Any]] = []
        roots: list[dict[str, Any]] = []
        for node in sorted(table if peer_status == "ok" else {}):
            peer = table[node]
            telemetry = self._telemetry(peer, observed_ms, True)
            role = ROOT_ROLES.get(peer.get("role"))
            if role is not None:
                roots.append(
                    {
                        "nodeId": node,
                        "role": role,
                        "endpoints": _root_endpoints(peer),
                        "latency": telemetry["latency"],
                        "version": _version(peer, {}),
                        "reachable": telemetry["pathType"] == "direct",
                    }
                )
            member = members.get(node)
            if member is None:
                continue
            name = member.get("name")
            member_peers.append(
                {
                    "nodeId": node,
                    "name": name if isinstance(name, str) else "",
                    "pathType": telemetry["pathType"],
                    "latency": telemetry["latency"],
                    "version": _version(peer, member),
                    "online": telemetry["online"],
                }
            )
        roots.sort(key=lambda root: (root["role"] != "planet", root["nodeId"]))
        return {
            "networkId": scope.nwid,
            "observedAtMs": observed_ms,
            "peerTelemetry": {"status": peer_status},
            "peers": member_peers,
            "roots": roots,
        }

    def managed_subnet(self, scope: NetworkScope) -> ipaddress.IPv4Network:
        if scope.subnet is not None:
            return scope.subnet
        subnet = _managed_subnet(scope.client.network_config())
        if subnet is None:
            raise ApiError(
                503,
                "managed_subnet_unavailable",
                "network routes do not define an unambiguous managed subnet",
            )
        return subnet

    @staticmethod
    def validate_node(raw: str) -> str:
        node = raw.strip().lower()
        if not NODE_RE.fullmatch(node):
            raise ApiError(
                400, "invalid_node_id", "nodeId must be 10 hexadecimal characters"
            )
        return node

    @staticmethod
    def validate_name(value: Any) -> str:
        if not isinstance(value, str):
            raise ApiError(400, "invalid_name", "name must be a string")
        name = value.strip()
        if any(ord(character) < 32 or ord(character) == 127 for character in name):
            raise ApiError(
                400, "invalid_name", "name must not contain control characters"
            )
        if len(name.encode("utf-8")) > 64:
            raise ApiError(
                400, "invalid_name", "name must be at most 64 UTF-8 bytes"
            )
        return name

    def _validate_ip(
        self,
        value: Any,
        node: str,
        members: list[dict[str, Any]],
        subnet: ipaddress.IPv4Network,
    ) -> str | None:
        if value is None or value == "":
            return None
        if not isinstance(value, str):
            raise ApiError(400, "invalid_ip", "ip must be an IPv4 string or null")
        try:
            ip = ipaddress.ip_address(value)
        except ValueError as exc:
            raise ApiError(400, "invalid_ip", "ip must be a valid IPv4 address") from exc
        if (
            not isinstance(ip, ipaddress.IPv4Address)
            or ip not in subnet
            or ip in {subnet.network_address, subnet.broadcast_address}
        ):
            raise ApiError(400, "invalid_ip", "ip must be a usable address in SUBNET")
        for member in members:
            other = str(member.get("nodeId", "")).lower()
            assignments = member.get("ipAssignments")
            if (
                other != node
                and isinstance(assignments, list)
                and str(ip) in {str(item) for item in assignments}
            ):
                raise ApiError(409, "ip_conflict", "ip is assigned to another member")
        return str(ip)

    def _protect(
        self,
        scope: NetworkScope,
        node: str,
        operation: str,
        ip_present: bool = False,
    ) -> None:
        if node != scope.controller_node_id:
            return
        if operation in {"reject", "deauthorize", "delete"} or ip_present:
            raise ApiError(
                403, "protected_member", "operation is not allowed for a protected member"
            )

    def _find_member(
        self, members: list[dict[str, Any]], node: str
    ) -> dict[str, Any] | None:
        return next(
            (
                member
                for member in members
                if str(member.get("nodeId", "")).lower() == node
            ),
            None,
        )

    def _verify_deleted(self, scope: NetworkScope, node: str) -> None:
        try:
            scope.client.member(node)
        except UpstreamError as exc:
            if exc.status == 404:
                return
            raise
        raise UpstreamError(
            502, "controller_state_mismatch", "controller did not apply the mutation"
        )

    def _verify_update(
        self, scope: NetworkScope, node: str, expected: dict[str, Any]
    ) -> dict[str, Any]:
        current = scope.client.member(node)
        for key, value in expected.items():
            actual = current.get(key)
            if key == "ipAssignments":
                actual = [str(item) for item in actual] if isinstance(actual, list) else []
            if actual != value:
                raise UpstreamError(
                    502,
                    "controller_state_mismatch",
                    "controller did not apply the mutation",
                )
        return current

    def mutate(
        self, change: Change, action: str, node: str, body: dict[str, Any]
    ) -> tuple[int, dict[str, Any]]:
        scope = change.scope
        with self.audit_trail.write(change, action, node) as changed_fields:
            with self.write_lock:
                if action not in {"approve", "reject", "deauthorize", "patch", "delete"}:
                    raise ApiError(400, "invalid_action", "mutation action is invalid")
                if action in {"reject", "deauthorize", "delete"}:
                    self._protect(scope, node, action)

                members = scope.client.members()
                current = self._find_member(members, node)
                if current is None:
                    if action in {"reject", "delete"}:
                        result = {
                            "nodeId": node,
                            "deleted": True,
                            "alreadyAbsent": True,
                        }
                        if action == "reject":
                            result["dismissed"] = True
                    else:
                        raise ApiError(404, "member_not_found", "member not found")
                elif action == "reject":
                    if current.get("authorized") is True:
                        raise ApiError(
                            409,
                            "state_conflict",
                            "only pending members can be rejected",
                        )
                    scope.client.update_member(node, {"authorized": False})
                    self._verify_update(scope, node, {"authorized": False})
                    scope.client.delete_member(node)
                    self._verify_deleted(scope, node)
                    changed_fields.extend(["authorized", "deleted"])
                    result = {"nodeId": node, "deleted": True, "dismissed": True}
                elif action == "delete":
                    scope.client.delete_member(node)
                    self._verify_deleted(scope, node)
                    changed_fields.append("deleted")
                    result = {"nodeId": node, "deleted": True}
                elif action == "deauthorize":
                    if current.get("authorized") is True:
                        scope.client.update_member(node, {"authorized": False})
                        changed_fields.append("authorized")
                    updated = self._verify_update(scope, node, {"authorized": False})
                    result = self._mutation_view(updated, scope)
                else:
                    allowed = {"name", "ip"}
                    if action == "patch" and not body:
                        raise ApiError(
                            400, "empty_patch", "patch must change name and/or ip"
                        )
                    if any(key not in allowed for key in body):
                        raise ApiError(
                            400, "unknown_field", "request contains an unknown field"
                        )
                    self._protect(scope, node, action, "ip" in body)
                    payload: dict[str, Any] = {}
                    if action == "approve" and current.get("authorized") is not True:
                        payload["authorized"] = True
                        changed_fields.append("authorized")
                    if "name" in body:
                        name = self.validate_name(body["name"])
                        current_name = (
                            current.get("name")
                            if isinstance(current.get("name"), str)
                            else ""
                        )
                        if name != current_name:
                            payload["name"] = name
                            changed_fields.append("name")
                    requested_ip = None
                    if "ip" in body:
                        requested_ip = self._validate_ip(
                            body["ip"], node, members, self.managed_subnet(scope)
                        )
                        wanted = [] if requested_ip is None else [requested_ip]
                        current_ips = current.get("ipAssignments")
                        current_ips = (
                            [str(item) for item in current_ips]
                            if isinstance(current_ips, list)
                            else []
                        )
                        if current_ips != wanted:
                            payload["ipAssignments"] = wanted
                            changed_fields.append("ipAssignments")
                    if payload:
                        scope.client.update_member(node, payload)
                    expected = dict(payload)
                    if action == "approve":
                        expected["authorized"] = True
                    updated = self._verify_update(scope, node, expected)
                    result = self._mutation_view(updated, scope)

        if action in {"reject", "delete"}:
            self._forget_online(scope, node)
        return 200, result

    def _forget_online(self, scope: NetworkScope, node: str) -> None:
        # A deleted Member's period ends with it; a rejoin starts a new one.
        try:
            self.state.forget_online(scope.nwid, node)
        except sqlite3.Error:
            logging.getLogger("zt_auth_api").error(
                "online_store_failure networkId=%s", scope.nwid
            )

    def audit_events(
        self, scope: NetworkScope, query: dict[str, list[str]]
    ) -> dict[str, Any]:
        options = self._audit_query(query)
        events, next_cursor = self.state.audit_events(
            scope.nwid, self.now_ms(), **options
        )
        return {
            "events": events,
            "nextCursor": None if next_cursor is None else str(next_cursor),
        }

    @staticmethod
    def _audit_query(query: dict[str, list[str]]) -> dict[str, Any]:
        invalid = ApiError(400, "invalid_query", "audit query parameters are invalid")
        allowed = {"type", "since", "until", "nodeId", "cursor", "limit"}
        if any(key not in allowed or len(values) != 1 for key, values in query.items()):
            raise invalid
        value = {key: values[0] for key, values in query.items()}

        def integer(name: str, minimum: int, maximum: int) -> int | None:
            raw = value.get(name)
            if raw is None:
                return None
            if not re.fullmatch(r"[0-9]{1,16}", raw) or not minimum <= int(raw) <= maximum:
                raise invalid
            return int(raw)

        options: dict[str, Any] = {}
        if "type" in value:
            types = tuple(sorted(set(value["type"].split(","))))
            known = AUDIT_EVENT_TYPES
            if not types or any(item not in known for item in types):
                raise invalid
            options["types"] = types
        options["since_ms"] = integer("since", 0, 2**53)
        options["until_ms"] = integer("until", 0, 2**53)
        options["before_id"] = integer("cursor", 1, 2**53)
        limit = integer("limit", 1, AUDIT_PAGE_MAX)
        options["limit"] = AUDIT_PAGE_DEFAULT if limit is None else limit
        if "nodeId" in value:
            if not NODE_RE.fullmatch(value["nodeId"]):
                raise invalid
            options["node_id"] = value["nodeId"]
        return options

    def _mutation_view(
        self, member: dict[str, Any], scope: NetworkScope
    ) -> dict[str, Any]:
        return self.member_view(
            member,
            "unavailable",
            {},
            self.now_ms(),
            controller_node_id=scope.controller_node_id,
        )


@dataclass(frozen=True)
class NetworkSnapshot:
    """What one poll saw of one Network, as ``GET /v1/members`` would return it."""

    network_id: str
    observed_ms: int
    peer_status: str
    members: tuple[dict[str, Any], ...]


PollObserver = Callable[[NetworkSnapshot], None]


class Poller:
    """Takes a member snapshot of every served Network on a fixed interval.

    Each snapshot updates Online since (every snapshot does, see
    ``Service.list_members``) and is then handed to each registered observer.
    One Network or observer failing never stops the others. ``tick`` runs one
    pass synchronously; ``start`` runs passes on a daemon thread, the first
    immediately.
    """

    def __init__(self, service: Service, interval_s: float):
        self.service = service
        self.interval_s = interval_s
        self._observers: list[PollObserver] = []
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._tick_lock = threading.Lock()
        self.logger = logging.getLogger("zt_auth_api.poller")

    def add_observer(self, observer: PollObserver) -> None:
        self._observers.append(observer)

    def tick(self) -> list[NetworkSnapshot]:
        with self._tick_lock:
            try:
                network_ids = self.service.served_network_ids()
            except Exception as exc:
                self.logger.warning(
                    "poll_failure code=%s", getattr(exc, "code", "internal_error")
                )
                return []
            snapshots: list[NetworkSnapshot] = []
            for nwid in network_ids:
                try:
                    listing = self.service.list_members(self.service.scope_for(nwid))
                except Exception as exc:
                    self.logger.warning(
                        "poll_network_failure networkId=%s code=%s",
                        nwid,
                        getattr(exc, "code", "internal_error"),
                    )
                    continue
                snapshot = NetworkSnapshot(
                    nwid,
                    listing["observedAtMs"],
                    listing["peerTelemetry"]["status"],
                    tuple(listing["members"]),
                )
                snapshots.append(snapshot)
                for observer in list(self._observers):
                    try:
                        observer(snapshot)
                    except Exception:
                        self.logger.exception(
                            "poll_observer_failure networkId=%s", nwid
                        )
            return snapshots

    def start(self) -> None:
        if self._thread is not None:
            return
        self._stop.clear()
        self._thread = threading.Thread(
            target=self._run, name="zt-auth-api-poller", daemon=True
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=self.interval_s + 5)
            self._thread = None

    def _run(self) -> None:
        while not self._stop.is_set():
            self.tick()
            self._stop.wait(self.interval_s)


@dataclass(frozen=True)
class DeliveryResult:
    """The outcome of one outgoing notification; ``reason`` is a bounded code."""

    ok: bool
    reason: str | None = None
    # The receiver's HTTP status and the start of its body, when it answered.
    status: int | None = None
    body: bytes = b""


Resolver = Callable[[str], list[str]]


def _system_resolver(host: str) -> list[str]:
    try:
        infos = socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)
    except (OSError, UnicodeError):
        return []
    return list(dict.fromkeys(str(info[4][0]) for info in infos))


def _public_address(address: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        address = address.ipv4_mapped
    return address.is_global and not address.is_multicast


class _PinnedHTTPConnection(http.client.HTTPConnection):
    """Connects to an address vetted in advance, never re-resolving the host name."""

    def __init__(self, host: str, port: int, address: str, timeout: float):
        super().__init__(host, port, timeout=timeout)
        self._address = address

    def connect(self) -> None:
        self.sock = socket.create_connection((self._address, self.port), self.timeout)


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    """HTTPS to a vetted address, still verifying the certificate for the host name."""

    def __init__(self, host: str, port: int, address: str, timeout: float):
        super().__init__(
            host, port, timeout=timeout, context=ssl.create_default_context()
        )
        self._address = address

    def connect(self) -> None:
        sock = socket.create_connection((self._address, self.port), self.timeout)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


class WebhookTransport:
    """POSTs JSON to a webhook target under the SSRF policy.

    By default only public HTTPS targets: every address the host name resolves
    to must be a global unicast address, the connection goes to that vetted
    address (no second lookup), no proxy is used, and redirects are failures.
    ``allow_private`` also permits private addresses and plain HTTP.
    """

    def __init__(self, allow_private: bool, resolver: Resolver, timeout_s: float):
        self.allow_private = allow_private
        self.resolver = resolver
        self.timeout_s = timeout_s

    def target_error(self, url: str) -> str | None:
        """Why ``url`` can never be a target under this policy, or None."""
        if len(url) > 2048 or any(char.isspace() or ord(char) < 32 for char in url):
            return "invalid_webhook_url"
        try:
            parsed = urllib.parse.urlsplit(url)
            _ = parsed.port
        except ValueError:
            return "invalid_webhook_url"
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            return "invalid_webhook_url"
        if parsed.username or parsed.password or parsed.fragment:
            return "invalid_webhook_url"
        if self.allow_private:
            return None
        if parsed.scheme != "https":
            return "target_not_allowed"
        host = parsed.hostname.rstrip(".")
        if host == "localhost" or host.endswith(".localhost"):
            return "target_not_allowed"
        try:
            literal = ipaddress.ip_address(host)
        except ValueError:
            return None
        return None if _public_address(literal) else "target_not_allowed"

    def post(self, url: str, body: bytes, headers: dict[str, str]) -> DeliveryResult:
        if self.target_error(url):
            return DeliveryResult(False, "target_not_allowed")
        parsed = urllib.parse.urlsplit(url)
        host = parsed.hostname or ""
        try:
            addresses = [ipaddress.ip_address(host)]
        except ValueError:
            resolved = self.resolver(host)
            try:
                addresses = [ipaddress.ip_address(item) for item in resolved]
            except ValueError:
                addresses = []
        if not addresses:
            return DeliveryResult(False, "dns_failed")
        if not self.allow_private and not all(_public_address(a) for a in addresses):
            return DeliveryResult(False, "target_not_allowed")
        https = parsed.scheme == "https"
        port = parsed.port or (443 if https else 80)
        connection_class = _PinnedHTTPSConnection if https else _PinnedHTTPConnection
        connection = connection_class(host, port, str(addresses[0]), self.timeout_s)
        target = (parsed.path or "/") + (f"?{parsed.query}" if parsed.query else "")
        try:
            connection.request("POST", target, body=body, headers=headers)
            response = connection.getresponse()
            raw = response.read(64 * 1024)
            status = response.status
        except (socket.timeout, TimeoutError):
            return DeliveryResult(False, "timeout")
        except ssl.SSLError:
            return DeliveryResult(False, "tls_failed")
        except (OSError, http.client.HTTPException):
            return DeliveryResult(False, "connection_failed")
        finally:
            connection.close()
        if 300 <= status < 400:
            return DeliveryResult(False, "redirect_rejected", status)
        if not 200 <= status < 300:
            return DeliveryResult(False, f"http_status_{status}", status, raw)
        return DeliveryResult(True, None, status, raw)


_MESSAGES = {
    "en": {
        "title": "New member waiting for approval on {network}",
        "node": "Node ID: {value}",
        "version": "Client version: {value}",
        "seen": "First seen: {value}",
        "link": "Review: {value}",
        "unknown": "unknown",
        "test": "Quiet Mesh test message for {network}: this channel works.",
    },
    "zh": {
        "title": "{network} 有新成员等待批准",
        "node": "Node ID：{value}",
        "version": "客户端版本：{value}",
        "seen": "首次出现：{value}",
        "link": "前往审批：{value}",
        "unknown": "未知",
        "test": "静域 · Quiet Mesh 测试消息（{network}）：此通知渠道工作正常。",
    },
}


def _telegram_reason(status: int, body: bytes) -> str:
    """A Bot API error as a bounded reason code; its free-text description is not kept."""
    if status in (401, 404):
        # 401 for a revoked token, 404 for one that names no bot.
        return "telegram_invalid_token"
    if status == 403:
        # Blocked by the user, removed from the group, or not a member of the channel.
        return "telegram_forbidden"
    if status == 429:
        return "telegram_rate_limited"
    if status == 400:
        try:
            description = json.loads(body).get("description", "")
        except (ValueError, AttributeError):
            description = ""
        if isinstance(description, str) and "chat not found" in description.lower():
            return "telegram_chat_not_found"
        return "telegram_bad_request"
    return f"http_status_{status}"


def _display_name(raw: Any, fallback: str) -> str:
    """A Network name safe to put in chat markup: no control or markup characters."""
    if not isinstance(raw, str):
        return fallback
    text = "".join(" " if ord(char) < 32 or ord(char) == 127 else char for char in raw)
    text = " ".join(text.replace("<", "").replace(">", "").split())[:64]
    return text or fallback


def _invalid_channel(message: str, code: str = "invalid_channel") -> ApiError:
    return ApiError(400, code, message)


_NOTIFIER_HEADERS = {
    "Content-Type": "application/json; charset=utf-8",
    "User-Agent": "quiet-mesh-notifier/1",
}


class ChannelKind(Protocol):
    """One type of Notification channel: what it accepts, stores, shows and sends.

    A channel keeps its kind's ``setting_keys`` in ``channel["settings"]`` and
    its ``secret_keys`` in ``channel["secrets"]``; secrets are never shown.
    """

    name: str
    setting_keys: tuple[str, ...]
    secret_keys: tuple[str, ...]

    def parse(self, raw: Any, channel: dict[str, Any], *, creating: bool) -> None:
        """Apply the request's ``body[name]`` to the channel, or raise a 400 ApiError.

        When ``creating``, every required field must be present; otherwise
        absent fields keep their stored value.
        """

    def summary(self, channel: dict[str, Any]) -> dict[str, Any]:
        """The kind's part of the channel view: no secret values."""

    def send(
        self, channel: dict[str, Any], text: str, event: dict[str, Any]
    ) -> DeliveryResult:
        """Deliver one message; ``event`` is the machine-readable form of ``text``."""


class WebhookKind:
    """POST JSON to a URL, optionally signed with an HMAC key; both are secrets."""

    name = "webhook"
    setting_keys: tuple[str, ...] = ()
    secret_keys = ("url", "hmacKey")

    def __init__(self, transport: WebhookTransport, clock: Callable[[], float]):
        self.transport = transport
        self.clock = clock

    def parse(self, raw: Any, channel: dict[str, Any], *, creating: bool) -> None:
        if not isinstance(raw, dict) or not set(raw) <= {"url", "hmacKey"}:
            raise _invalid_channel("webhook accepts only url and hmacKey")
        secrets_ = channel["secrets"]
        if "url" in raw or creating:
            url = raw.get("url")
            if not isinstance(url, str):
                raise _invalid_channel("webhook.url is required", "invalid_webhook_url")
            error = self.transport.target_error(url)
            if error == "target_not_allowed":
                raise _invalid_channel(
                    "webhook targets must be public HTTPS addresses", error
                )
            if error:
                raise _invalid_channel("webhook.url must be an http(s) URL", error)
            secrets_["url"] = url
        if "hmacKey" in raw:
            key = raw["hmacKey"]
            if key is None:
                secrets_.pop("hmacKey", None)
            elif (
                isinstance(key, str)
                and 16 <= len(key) <= 256
                and all(32 < ord(char) < 127 for char in key)
            ):
                secrets_["hmacKey"] = key
            else:
                raise _invalid_channel(
                    "webhook.hmacKey must be 16-256 printable ASCII characters or null"
                )

    def summary(self, channel: dict[str, Any]) -> dict[str, Any]:
        parsed = urllib.parse.urlsplit(channel["secrets"]["url"])
        return {
            "urlSummary": f"{parsed.scheme}://{parsed.netloc}/…",
            "hmacKeySet": bool(channel["secrets"].get("hmacKey")),
        }

    def send(
        self, channel: dict[str, Any], text: str, event: dict[str, Any]
    ) -> DeliveryResult:
        payload = {
            # Slack-style receivers read "text", Discord-style ones "content".
            "text": text,
            "content": text,
            "allowed_mentions": {"parse": []},
            "event": event,
        }
        body = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode(
            "utf-8"
        )
        headers = dict(_NOTIFIER_HEADERS)
        key = channel["secrets"].get("hmacKey")
        if key:
            timestamp = str(int(self.clock()))
            digest = hmac.new(
                key.encode("utf-8"), timestamp.encode("ascii") + b"." + body, hashlib.sha256
            ).hexdigest()
            headers["X-Quiet-Mesh-Timestamp"] = timestamp
            headers["X-Quiet-Mesh-Signature"] = f"sha256={digest}"
        return self.transport.post(channel["secrets"]["url"], body, headers)


class TelegramKind:
    """Bot API sendMessage to one chat; the bot token is a secret, the chat a setting."""

    name = "telegram"
    setting_keys = ("chatId",)
    secret_keys = ("botToken",)

    def __init__(self, transport: WebhookTransport, api_base: str):
        self.transport = transport
        self.api_base = api_base.rstrip("/")

    def parse(self, raw: Any, channel: dict[str, Any], *, creating: bool) -> None:
        if not isinstance(raw, dict) or not set(raw) <= {"botToken", "chatId"}:
            raise _invalid_channel("telegram accepts only botToken and chatId")
        if "botToken" in raw or creating:
            token = raw.get("botToken")
            if not isinstance(token, str) or not TELEGRAM_BOT_TOKEN_RE.fullmatch(token):
                raise _invalid_channel(
                    "telegram.botToken must be a bot token from BotFather",
                    "invalid_telegram_bot_token",
                )
            channel["secrets"]["botToken"] = token
        if "chatId" in raw or creating:
            chat_id = raw.get("chatId")
            if not isinstance(chat_id, str) or not TELEGRAM_CHAT_ID_RE.fullmatch(chat_id):
                raise _invalid_channel(
                    "telegram.chatId must be a numeric chat ID or @channelname",
                    "invalid_telegram_chat_id",
                )
            channel["settings"]["chatId"] = chat_id

    def summary(self, channel: dict[str, Any]) -> dict[str, Any]:
        return {
            "chatId": channel["settings"]["chatId"],
            "botTokenSet": bool(channel["secrets"].get("botToken")),
        }

    def send(
        self, channel: dict[str, Any], text: str, event: dict[str, Any]
    ) -> DeliveryResult:
        """Plain text, no link preview; the token only ever goes in the URL path."""
        del event
        body = json.dumps(
            {
                "chat_id": channel["settings"]["chatId"],
                "text": text,
                "link_preview_options": {"is_disabled": True},
            },
            separators=(",", ":"),
            ensure_ascii=False,
        ).encode("utf-8")
        url = f"{self.api_base}/bot{channel['secrets']['botToken']}/sendMessage"
        result = self.transport.post(url, body, dict(_NOTIFIER_HEADERS))
        if result.ok or result.status is None or 300 <= result.status < 400:
            return result
        return DeliveryResult(False, _telegram_reason(result.status, result.body))


@dataclass(frozen=True)
class AlertDelivery:
    """One open alert and the channels that should now be sent it."""

    alert: dict[str, Any]
    channels: tuple[dict[str, Any], ...]


@dataclass(frozen=True)
class AlertPlan:
    """What one poll changes about a Network's Pending member alerts.

    ``watch`` is the Members to remember for the next poll, or None to stop
    watching. ``opened`` alerts are new; ``closed`` ones are done; each of
    ``deliveries`` is an open alert to send, oldest first.
    """

    watch: frozenset[str] | None
    opened: tuple[dict[str, Any], ...]
    closed: tuple[dict[str, Any], ...]
    deliveries: tuple[AlertDelivery, ...]


def plan_alerts(
    previous: set[str] | None,
    snapshot: NetworkSnapshot,
    alerts: list[dict[str, Any]],
    channels: list[dict[str, Any]],
    now_ms: int,
    cooldown_ms: int,
) -> AlertPlan:
    """The Pending member alert rules for one poll of one Network, without I/O.

    ``previous`` is the Members seen at the last watched poll (None before the
    first), ``alerts`` every stored alert of the Network, open or not, and
    ``channels`` its enabled channels.
    """
    if not channels:
        return AlertPlan(None, (), (), ())
    members = {view["nodeId"]: view for view in snapshot.members}
    pending = {
        node
        for node, view in members.items()
        if view["authorized"] is False and not view["controller"]
    }
    stored = {alert["node_id"]: alert for alert in alerts}
    opened: list[dict[str, Any]] = []
    if previous is not None:
        for node in sorted(pending - previous):
            earlier = stored.get(node)
            if earlier is not None and now_ms - earlier["alerted_ms"] < cooldown_ms:
                continue
            view = members[node]
            created = view.get("creationTime")
            opened.append(
                {
                    "node_id": node,
                    "alerted_ms": now_ms,
                    "first_seen_ms": (
                        created if isinstance(created, int) and created > 0 else now_ms
                    ),
                    "client_version": view.get("clientVersion"),
                    "open": True,
                    "delivered": set(),
                    "failed": set(),
                }
            )
    renewed = {alert["node_id"] for alert in opened}
    current = sorted(
        [a for a in alerts if a["open"] and a["node_id"] not in renewed] + opened,
        key=lambda alert: (alert["alerted_ms"], alert["node_id"]),
    )
    closed: list[dict[str, Any]] = []
    deliveries: list[AlertDelivery] = []
    for alert in current:
        due = tuple(
            channel
            for channel in channels
            if channel["id"] not in alert["delivered"]
            and channel["created_ms"] <= alert["alerted_ms"]
        )
        if (
            alert["node_id"] not in pending
            or now_ms - alert["alerted_ms"] >= cooldown_ms
            or not due
        ):
            closed.append(alert)
        else:
            deliveries.append(AlertDelivery(alert, due))
    return AlertPlan(frozenset(members), tuple(opened), tuple(closed), tuple(deliveries))


class AlertBook:
    """Pending member alerts, planned by ``plan_alerts`` and kept in the StateStore."""

    def __init__(self, state: StateStore, cooldown_ms: int):
        self.state = state
        self.cooldown_ms = cooldown_ms

    def plan(
        self, snapshot: NetworkSnapshot, channels: list[dict[str, Any]]
    ) -> tuple[AlertDelivery, ...]:
        """Record what this poll saw and return the alerts to deliver now."""
        nwid = snapshot.network_id
        now_ms = snapshot.observed_ms
        plan = plan_alerts(
            self.state.watched_members(nwid),
            snapshot,
            self.state.alerts(nwid),
            channels,
            now_ms,
            self.cooldown_ms,
        )
        if plan.watch is None:
            self.state.unwatch(nwid)
            return ()
        self.state.watch(nwid, set(plan.watch))
        refused = {
            alert["node_id"]
            for alert in plan.opened
            # The store re-checks the cooldown atomically.
            if not self.state.open_alert(
                nwid,
                alert["node_id"],
                now_ms,
                self.cooldown_ms,
                alert["first_seen_ms"],
                alert["client_version"],
            )
        }
        self.state.prune_alerts(nwid, now_ms - self.cooldown_ms)
        for alert in plan.closed:
            if alert["node_id"] not in refused:
                self.state.save_alert(nwid, alert, still_open=False)
        return tuple(d for d in plan.deliveries if d.alert["node_id"] not in refused)

    def settle(self, network_id: str, delivery: AlertDelivery) -> None:
        """Keep an alert open while any of its channels has not accepted it."""
        alert = delivery.alert
        self.state.save_alert(
            network_id,
            alert,
            still_open=any(c["id"] not in alert["delivered"] for c in delivery.channels),
        )


class Notifier:
    """Notification channels and new Pending member alerts for every served Network.

    Watches only Networks with at least one enabled channel. The first watched
    poll of a Network records its Members without alerting; afterwards each
    Pending member not present at the previous poll opens an alert, unless the
    same Node ID was alerted within the cooldown. An open alert is retried on
    later polls for each channel that has not accepted it yet, until delivered,
    the Member is no longer pending, or the cooldown has passed. There is no
    separate retry queue.
    """

    def __init__(
        self,
        state: StateStore,
        audit_trail: AuditTrail,
        config: Config,
        *,
        clock: Callable[[], float],
        scope_for: Callable[[str], NetworkScope],
        resolver: Resolver,
        telegram_api_base: str = TELEGRAM_API_BASE,
    ):
        self.state = state
        self.audit_trail = audit_trail
        self.clock = clock
        self.scope_for = scope_for
        allow_private = config.notify_allow_private_targets
        webhook = WebhookTransport(allow_private, resolver, NOTIFY_TIMEOUT_S)
        # The Bot API base is fixed code, not user input, so the webhook target
        # policy does not limit it; an injected test base may be a local address.
        telegram = WebhookTransport(
            allow_private or telegram_api_base != TELEGRAM_API_BASE,
            resolver,
            NOTIFY_TIMEOUT_S,
        )
        self.kinds: dict[str, ChannelKind] = {
            kind.name: kind
            for kind in (
                WebhookKind(webhook, clock),
                TelegramKind(telegram, telegram_api_base),
            )
        }
        self.alert_book = AlertBook(state, config.notify_cooldown_s * 1000)
        self.public_url = config.public_url
        self.logger = logging.getLogger("zt_auth_api.notify")

    def _now_ms(self) -> int:
        return int(self.clock() * 1000)

    # Channel API -------------------------------------------------------------

    def channel_view(self, channel: dict[str, Any]) -> dict[str, Any]:
        """A channel as callers see it: secrets reduced to a non-secret summary."""
        view: dict[str, Any] = {
            "id": channel["id"],
            "type": channel["type"],
            "name": channel["name"],
            "enabled": channel["enabled"],
            "locale": channel["locale"],
            "createdMs": channel["created_ms"],
            "updatedMs": channel["updated_ms"],
            "lastResult": channel["last_result"],
        }
        kind = self.kinds.get(channel["type"])
        if kind is not None:
            view[kind.name] = kind.summary(channel)
        return view

    def list_channels(self, scope: NetworkScope) -> dict[str, Any]:
        return {
            "channels": [
                self.channel_view(channel)
                for channel in self.state.channels(scope.nwid)
            ]
        }

    def _common_fields(self, body: dict[str, Any], channel: dict[str, Any]) -> None:
        if "name" in body:
            name = body["name"]
            if (
                not isinstance(name, str)
                or not 1 <= len(name.strip()) <= 64
                or any(ord(char) < 32 or ord(char) == 127 for char in name)
            ):
                raise _invalid_channel("name must be 1-64 characters")
            channel["name"] = name.strip()
        if "enabled" in body:
            if not isinstance(body["enabled"], bool):
                raise _invalid_channel("enabled must be a boolean")
            channel["enabled"] = body["enabled"]
        if "locale" in body:
            if body["locale"] not in NOTIFY_LOCALES:
                raise _invalid_channel("locale must be en or zh")
            channel["locale"] = body["locale"]

    def _kind_fields(
        self, body: dict[str, Any], channel: dict[str, Any], *, creating: bool
    ) -> None:
        """The settings and secrets of the channel's own kind; others are refused."""
        kind = self.kinds[channel["type"]]
        for other in self.kinds:
            if other != kind.name and other in body:
                raise _invalid_channel(f"a {kind.name} channel has no {other} settings")
        if kind.name in body or creating:
            kind.parse(body.get(kind.name), channel, creating=creating)

    def create_channel(self, change: Change, body: dict[str, Any]) -> dict[str, Any]:
        scope = change.scope
        if not set(body) <= {"type", "name", "enabled", "locale", *CHANNEL_TYPES}:
            raise ApiError(400, "unknown_field", "request contains unsupported fields")
        if body.get("type") not in CHANNEL_TYPES:
            raise _invalid_channel("type must be webhook or telegram")
        for field in ("name", "locale"):
            if field not in body:
                raise _invalid_channel(f"{field} is required")
        now_ms = self._now_ms()
        channel: dict[str, Any] = {
            "id": secrets.token_hex(8),
            "network_id": scope.nwid,
            "type": body["type"],
            "name": "",
            "enabled": True,
            "locale": "en",
            "settings": {},
            "secrets": {},
            "created_ms": now_ms,
            "updated_ms": now_ms,
            "last_result": None,
        }
        self._common_fields(body, channel)
        self._kind_fields(body, channel, creating=True)
        if not self.state.insert_channel(channel, MAX_CHANNELS_PER_NETWORK):
            raise ApiError(
                409,
                "channel_limit_reached",
                f"a Network can have at most {MAX_CHANNELS_PER_NETWORK} channels",
            )
        self.audit_trail.record(change, "channel.created", channel_id=channel["id"])
        return {"channel": self.channel_view(channel)}

    def _existing(self, scope: NetworkScope, channel_id: str) -> dict[str, Any]:
        channel = (
            self.state.channel(scope.nwid, channel_id)
            if CHANNEL_ID_RE.fullmatch(channel_id)
            else None
        )
        if channel is None:
            raise ApiError(404, "channel_not_found", "notification channel not found")
        return channel

    def update_channel(
        self, change: Change, channel_id: str, body: dict[str, Any]
    ) -> dict[str, Any]:
        channel = self._existing(change.scope, channel_id)
        if not set(body) <= {"name", "enabled", "locale", *CHANNEL_TYPES}:
            raise ApiError(400, "unknown_field", "request contains unsupported fields")
        before = json.loads(json.dumps(channel))
        self._common_fields(body, channel)
        self._kind_fields(body, channel, creating=False)
        kind = self.kinds[channel["type"]]
        changed = sorted(
            [
                field
                for field in ("name", "enabled", "locale")
                if channel[field] != before[field]
            ]
            + [
                field
                for field in kind.secret_keys
                if channel["secrets"].get(field) != before["secrets"].get(field)
            ]
            + [
                field
                for field in kind.setting_keys
                if channel["settings"].get(field) != before["settings"].get(field)
            ]
        )
        if changed:
            channel["updated_ms"] = self._now_ms()
            self.state.update_channel(channel)
            self.audit_trail.record(
                change, "channel.updated", channel_id=channel_id, fields=changed
            )
        return {"channel": self.channel_view(channel)}

    def delete_channel(self, change: Change, channel_id: str) -> dict[str, Any]:
        self._existing(change.scope, channel_id)
        if self.state.delete_channel(change.scope.nwid, channel_id):
            self.audit_trail.record(change, "channel.deleted", channel_id=channel_id)
        return {"deleted": True, "channelId": channel_id}

    def purge_channels(
        self, change: Change, reason: str = PURGE_REASONS[0]
    ) -> dict[str, Any]:
        """Remove all of the Network's channels: the Registry deleted or (re)claimed it.

        Idempotent; each removed channel is audited as ``channel.deleted`` with the
        given ``reason`` (one of ``PURGE_REASONS``).
        """
        removed = self.state.purge_channels(change.scope.nwid)
        for channel_id in removed:
            self.audit_trail.record(
                change, "channel.deleted", channel_id=channel_id, reason=reason
            )
        return {"purged": len(removed), "channelIds": removed}

    def test_channel(self, scope: NetworkScope, channel_id: str) -> dict[str, Any]:
        """Send a test message now, whether or not the channel is enabled."""
        channel = self._existing(scope, channel_id)
        texts = _MESSAGES[channel["locale"]]
        network = self._network_name(scope)
        text = texts["test"].format(network=network)
        result = self._deliver(
            channel, text, {"type": "test", "networkId": scope.nwid, "networkName": network}
        )
        return {"result": {"ok": result.ok, "reason": result.reason}}

    # Delivery ----------------------------------------------------------------

    def _network_name(self, scope: NetworkScope) -> str:
        try:
            raw = scope.client.network_config().get("name")
        except Exception:
            raw = None
        return _display_name(raw, scope.nwid)

    def _deliver(
        self, channel: dict[str, Any], text: str, event: dict[str, Any]
    ) -> DeliveryResult:
        """Send one message on ``channel`` and remember the outcome on it."""
        try:
            result = self.kinds[channel["type"]].send(channel, text, event)
        except Exception:
            result = DeliveryResult(False, "internal_error")
        result = DeliveryResult(result.ok, result.reason)
        try:
            self.state.record_channel_result(
                channel["id"], self._now_ms(), result.ok, result.reason
            )
        except sqlite3.Error:
            self.logger.error("channel_store_failure channelId=%s", channel["id"])
        return result

    def _alert_text(
        self, locale: str, network: str, nwid: str, alert: dict[str, Any]
    ) -> tuple[str, str | None]:
        texts = _MESSAGES[locale]
        seen = time.strftime(
            "%Y-%m-%d %H:%M UTC", time.gmtime(alert["first_seen_ms"] / 1000)
        )
        link = f"{self.public_url}/network/{nwid}" if self.public_url else None
        lines = [
            texts["title"].format(network=network),
            texts["node"].format(value=alert["node_id"]),
            texts["version"].format(value=alert["client_version"] or texts["unknown"]),
            texts["seen"].format(value=seen),
        ]
        if link:
            lines.append(texts["link"].format(value=link))
        return "\n".join(lines), link

    def observe(self, snapshot: NetworkSnapshot) -> None:
        """Poller observer: compare Pending members and deliver due alerts."""
        nwid = snapshot.network_id
        channels = self.state.channels(nwid, enabled_only=True)
        deliveries = self.alert_book.plan(snapshot, channels)
        if not deliveries:
            return
        scope = self.scope_for(nwid)
        network = self._network_name(scope)
        for delivery in deliveries:
            self._deliver_alert(scope, network, delivery)
            self.alert_book.settle(nwid, delivery)

    def _deliver_alert(
        self, scope: NetworkScope, network: str, delivery: AlertDelivery
    ) -> None:
        """Send one alert on its due channels, noting who accepted or failed it."""
        nwid = scope.nwid
        alert = delivery.alert
        node = alert["node_id"]
        for channel in delivery.channels:
            if self.state.channel(nwid, channel["id"]) is None:
                # Deleted or purged while this poll was delivering.
                continue
            text, link = self._alert_text(channel["locale"], network, nwid, alert)
            result = self._deliver(
                channel,
                text,
                {
                    "type": "member.pending",
                    "networkId": nwid,
                    "networkName": network,
                    "nodeId": node,
                    "clientVersion": alert["client_version"],
                    "firstSeenMs": alert["first_seen_ms"],
                    "url": link,
                },
            )
            if result.ok:
                alert["delivered"].add(channel["id"])
            elif channel["id"] not in alert["failed"]:
                # One Audit event per alert and channel; later retries only log.
                alert["failed"].add(channel["id"])
                self.audit_trail.record(
                    Change(scope, secrets.token_hex(12), actor="system"),
                    "channel.delivery_failed",
                    node=node,
                    channel_id=channel["id"],
                    reason=result.reason,
                )
            else:
                self.logger.warning(
                    "notification_retry_failed networkId=%s channelId=%s reason=%s",
                    nwid,
                    channel["id"],
                    result.reason,
                )


class ApiHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "zt-auth-api"
    sys_version = ""

    @property
    def service(self) -> Service:
        return self.server.service  # type: ignore[attr-defined]

    def log_message(self, _format: str, *args: Any) -> None:
        logging.getLogger("zt_auth_api.access").info(
            "request method=%s path=%s status=%s",
            self.command,
            self.path.split("?", 1)[0],
            args[1] if len(args) > 1 else "-",
        )

    def _request_id(self) -> str:
        supplied = self.headers.get("X-Request-ID", "")
        return supplied if REQUEST_ID_RE.fullmatch(supplied) else secrets.token_hex(12)

    def _change(self, scope: NetworkScope, request_id: str) -> Change:
        """This request as a write: its stated caller and actor role (see ``Change``)."""
        return Change(
            scope,
            request_id,
            self.headers.get("X-Caller", ""),
            self.headers.get(ACTOR_HEADER, ""),
        )

    def _send(
        self,
        status: int,
        value: dict[str, Any],
        request_id: str,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        payload = {**value, "requestId": request_id}
        raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode(
            "utf-8"
        )
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        scope_nwid = getattr(self, "_scope_nwid", None)
        if 200 <= status < 300 and self.path.startswith("/v1/") and scope_nwid:
            self.send_header("X-ZT-Network-ID", scope_nwid)
        for name, value in (extra_headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(raw)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def _fail(self, error: ApiError | UpstreamError, request_id: str) -> None:
        headers = {"WWW-Authenticate": "Bearer"} if error.status == 401 else None
        details = getattr(error, "details", {})
        self._send(
            error.status,
            {"error": {**details, "code": error.code, "message": error.message}},
            request_id,
            headers,
        )

    def _authorized(self) -> bool:
        header = self.headers.get("Authorization", "")
        prefix = "Bearer "
        candidate = header[len(prefix) :] if header.startswith(prefix) else ""
        return bool(candidate) and hmac.compare_digest(
            candidate.encode("utf-8"), self.service.config.api_token.encode("utf-8")
        )

    def _network_scope(self) -> NetworkScope:
        scope = self.service.resolve_scope(self.headers.get_all("X-ZT-Network-ID", []))
        self._scope_nwid = scope.nwid
        return scope

    def _json_body(self) -> dict[str, Any]:
        if self.headers.get("Transfer-Encoding"):
            raise ApiError(
                400,
                "unsupported_transfer_encoding",
                "transfer encoding is not supported",
            )
        content_type = (
            self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
        )
        if content_type != JSON_TYPE:
            raise ApiError(
                415, "unsupported_media_type", "Content-Type must be application/json"
            )
        raw_length = self.headers.get("Content-Length")
        if raw_length is None:
            raise ApiError(411, "length_required", "Content-Length is required")
        try:
            length = int(raw_length)
        except ValueError as exc:
            raise ApiError(
                400, "invalid_content_length", "Content-Length is invalid"
            ) from exc
        if length < 0:
            raise ApiError(400, "invalid_content_length", "Content-Length is invalid")
        if length > MAX_JSON_BODY:
            raise ApiError(
                413, "request_too_large", "request body exceeds 8192 bytes"
            )
        try:
            value = json.loads(self.rfile.read(length))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ApiError(
                400, "invalid_json", "request body must be valid JSON"
            ) from exc
        if not isinstance(value, dict):
            raise ApiError(
                400, "invalid_json", "request body must be a JSON object"
            )
        return value

    def _validate_empty_body(self) -> None:
        if self.headers.get("Transfer-Encoding"):
            raise ApiError(
                400,
                "unsupported_transfer_encoding",
                "transfer encoding is not supported",
            )
        raw_length = self.headers.get("Content-Length")
        if raw_length is None:
            return
        try:
            length = int(raw_length)
        except ValueError as exc:
            raise ApiError(
                400, "invalid_content_length", "Content-Length is invalid"
            ) from exc
        if length != 0:
            raise ApiError(400, "unexpected_body", "route does not accept a request body")

    def _purge_reason(self) -> str:
        """A purge's optional body ``{"reason": ...}``; no body means ``network_removed``."""
        raw_length = self.headers.get("Content-Length")
        if not self.headers.get("Transfer-Encoding") and (
            raw_length is None or raw_length.strip() == "0"
        ):
            return PURGE_REASONS[0]
        body = self._json_body()
        if set(body) - {"reason"}:
            raise ApiError(400, "unknown_field", "request contains unsupported fields")
        reason = body.get("reason", PURGE_REASONS[0])
        if reason not in PURGE_REASONS:
            raise ApiError(
                400, "invalid_reason", "reason must be network_removed or network_claimed"
            )
        return reason

    def _require_method(self, method: str) -> None:
        if self.command != method:
            raise ApiError(405, "method_not_allowed", "method not allowed")

    def _dispatch(self) -> None:
        request_id = self._request_id()
        self._scope_nwid: str | None = None
        try:
            path, _, raw_query = self.path.partition("?")
            if "#" in self.path or (raw_query and path != "/v1/audit"):
                raise ApiError(404, "not_found", "route not found")
            if self.path == "/healthz":
                self._require_method("GET")
                self._send(200, {"status": "ok"}, request_id)
                return
            if not self.path.startswith("/v1/"):
                raise ApiError(404, "not_found", "route not found")
            if not self._authorized():
                raise ApiError(
                    401,
                    "unauthorized",
                    "valid bearer authentication is required",
                )
            if self.path == "/v1/networks" and self.service.multi_network:
                self._require_method("GET")
                self._send(200, self.service.networks_info(), request_id)
                return
            scope = self._network_scope()
            change = self._change(scope, request_id)
            if self.path == "/v1/ready":
                self._require_method("GET")
                status, value = self.service.ready(scope)
                self._send(status, value, request_id)
                return
            if self.path == "/v1/network":
                self._require_method("GET")
                self._send(200, self.service.network_info(scope), request_id)
                return
            if self.path == "/v1/network/config":
                if self.command == "GET":
                    self._send(200, self.service.network_config(scope), request_id)
                    return
                self._require_method("PATCH")
                body = self._json_body()
                self._send(200, self.service.update_network_config(change, body), request_id)
                return
            if self.path == "/v1/peers":
                self._require_method("GET")
                self._send(200, self.service.peers(scope), request_id)
                return
            if self.path == "/v1/members":
                self._require_method("GET")
                self._send(200, self.service.list_members(scope), request_id)
                return
            if path == "/v1/audit":
                self._require_method("GET")
                try:
                    query = urllib.parse.parse_qs(
                        raw_query, keep_blank_values=True, strict_parsing=bool(raw_query)
                    )
                except ValueError as exc:
                    raise ApiError(
                        400, "invalid_query", "audit query parameters are invalid"
                    ) from exc
                self._send(200, self.service.audit_events(scope, query), request_id)
                return
            if self.path.startswith("/v1/notifications/"):
                self._notifications(change)
                return

            match = re.fullmatch(
                r"/v1/members/([0-9A-Fa-f]{10})(?:/(approve|reject|deauthorize))?",
                self.path,
            )
            if not match:
                raise ApiError(404, "not_found", "route not found")
            node = self.service.validate_node(match.group(1))
            action = match.group(2)
            if action:
                self._require_method("POST")
                body = self._json_body()
                if action in {"reject", "deauthorize"} and body:
                    raise ApiError(
                        400, "unknown_field", "request body must be an empty object"
                    )
            elif self.command == "PATCH":
                action = "patch"
                body = self._json_body()
            elif self.command == "DELETE":
                action = "delete"
                body = {}
                self._validate_empty_body()
            else:
                raise ApiError(405, "method_not_allowed", "method not allowed")
            status, value = self.service.mutate(change, action, node, body)
            self._send(status, value, request_id)
        except (ApiError, UpstreamError) as exc:
            self._fail(exc, request_id)
        except Exception:
            logging.getLogger("zt_auth_api").exception(
                "unhandled request failure requestId=%s", request_id
            )
            self._fail(
                ApiError(500, "internal_error", "internal server error"), request_id
            )

    def _notifications(self, change: Change) -> None:
        notifier = self.service.notifier
        scope, request_id = change.scope, change.request_id
        if self.path == "/v1/notifications/channels":
            if self.command == "GET":
                self._send(200, notifier.list_channels(scope), request_id)
            elif self.command == "POST":
                body = self._json_body()
                self._send(201, notifier.create_channel(change, body), request_id)
            elif self.command == "DELETE":
                reason = self._purge_reason()
                self._send(200, notifier.purge_channels(change, reason), request_id)
            else:
                raise ApiError(405, "method_not_allowed", "method not allowed")
            return
        match = re.fullmatch(
            rf"/v1/notifications/channels/({CHANNEL_ID})(/test)?", self.path
        )
        if not match:
            raise ApiError(404, "not_found", "route not found")
        channel_id = match.group(1)
        if match.group(2):
            self._require_method("POST")
            self._validate_empty_body()
            self._send(200, notifier.test_channel(scope, channel_id), request_id)
        elif self.command == "PATCH":
            body = self._json_body()
            self._send(200, notifier.update_channel(change, channel_id, body), request_id)
        elif self.command == "DELETE":
            self._validate_empty_body()
            self._send(200, notifier.delete_channel(change, channel_id), request_id)
        else:
            raise ApiError(405, "method_not_allowed", "method not allowed")

    def send_error(
        self, code: int, message: str | None = None, explain: str | None = None
    ) -> None:
        del message, explain
        mapped = 400 if code < 500 else 500
        self._send(
            mapped,
            {
                "error": {
                    "code": "bad_request" if mapped == 400 else "internal_error",
                    "message": "malformed HTTP request"
                    if mapped == 400
                    else "internal server error",
                }
            },
            secrets.token_hex(12),
        )

    do_GET = _dispatch
    do_POST = _dispatch
    do_PATCH = _dispatch
    do_DELETE = _dispatch
    do_HEAD = _dispatch
    do_PUT = _dispatch
    do_OPTIONS = _dispatch
    do_TRACE = _dispatch
    do_CONNECT = _dispatch


class ApiServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address: tuple[str, int], service: Service):
        self.service = service
        super().__init__(address, ApiHandler)

    def get_request(self) -> tuple[socket.socket, Any]:
        connection, address = super().get_request()
        connection.settimeout(self.service.config.client_timeout_s)
        return connection, address

    def handle_error(self, request: Any, client_address: Any) -> None:
        del request
        logging.getLogger("zt_auth_api").error(
            "request_handler_failure client=%s", client_address[0]
        )


class CommandError(Exception):
    """A command-line failure, reported as one line naming what to check."""


def _new_network_config(name: str, subnet: ipaddress.IPv4Network) -> dict[str, Any]:
    """A private Network assigning IPv4 from one pool over the subnet's usable hosts."""
    # Usable hosts: everything but the network and broadcast addresses (prefix <= 30).
    first = subnet.network_address + 1
    last = subnet.broadcast_address - 1
    return {
        "name": name,
        "private": True,
        "v4AssignMode": {"zt": True},
        "ipAssignmentPools": [{"ipRangeStart": str(first), "ipRangeEnd": str(last)}],
        "routes": [{"target": str(subnet), "via": None}],
    }


def create_network(
    client: ControllerClient, name: str, subnet: ipaddress.IPv4Network
) -> str:
    """Create a Network on the Controller, read it back and verify it; its Network ID."""
    address = client.controller_address()
    for existing in client.network_ids():
        if client.for_network(existing).network_config().get("name") == name:
            raise CommandError(
                f'a Network named "{name}" already exists on this Controller '
                f"({existing}); choose another --name"
            )
    desired = _new_network_config(name, subnet)
    nwid = client.create_network(address, desired)
    raw = client.for_network(nwid).network_config()
    view = _network_config_view(raw)
    for field, value in desired.items():
        if _comparable(field, view[field]) != _comparable(field, value):
            raise CommandError(
                f"the Controller did not apply {field} to the new Network {nwid}; "
                "check that Network on the Controller, then fix or delete it"
            )
    # The backend's own rules for a Network config: every pool inside a route without a
    # gateway, and a managed subnet it can derive from the routes (Docker deployment).
    if (
        _pool_outside_routes(view["routes"], view["ipAssignmentPools"]) is not None
        or _managed_subnet(raw) != subnet
    ):
        raise CommandError(
            f"the new Network {nwid} does not pass the backend's Network config rules; "
            "check its routes and IP pools on the Controller"
        )
    return nwid


def _next_steps(nwid: str, name: str, subnet: ipaddress.IPv4Network) -> str:
    return "\n".join(
        (
            f'Created Network {nwid} "{name}" with subnet {subnet}.',
            "",
            "Next steps:",
            "  Docker deployment: sign in to the Admin console, enable this Network in the",
            "    Registry, then issue its Setup link for the Network owner.",
            "  Cloudflare deployment: set these in the backend's /etc/zt-auth-api/config.env,",
            "    deploy the backend, then register the Network in the Registry",
            "    (docs/cloudflare-deployment.md):",
            f"      NWID={nwid}",
            f"      SUBNET={subnet}",
            "",
            "Joining devices, backups and troubleshooting: docs/controller-setup.md",
        )
    )


def _new_network_name(raw: str) -> str:
    """A Network name as the Network config editor accepts it, and not blank."""
    try:
        name = _edit_name(raw)
    except ApiError as exc:
        raise CommandError(f"--{exc.message}") from None
    if not name:
        raise CommandError("--name must not be blank")
    return name


def _controller_failure(error: UpstreamError, zt_host: str) -> CommandError:
    """One line naming the setting to check for a failed Controller request."""
    if error.code in {"controller_unavailable", "controller_timeout"}:
        return CommandError(
            f"cannot reach the Controller at {zt_host}; check that zerotier-one is "
            "running and that ZT_HOST (or --zt-host) names its local API"
        )
    if error.upstream_status == 404:
        return CommandError(
            f"{zt_host} answered 404, so it is not a ZeroTier Controller's local API; "
            "check that ZT_HOST (or --zt-host) names this Controller's local API"
        )
    if error.upstream_status in {401, 403}:
        return CommandError(
            f"the Controller at {zt_host} rejected the request; check that "
            "ZT_TOKEN_FILE (or --zt-token-file) holds this Controller's authtoken.secret"
        )
    if error.code == "controller_rejected":
        return CommandError(
            f"the Controller at {zt_host} refused the request with HTTP "
            f"{error.upstream_status}; check that ZT_HOST (or --zt-host) names a "
            "supported zerotier-one's local API"
        )
    return CommandError(
        f"the Controller at {zt_host} returned unexpected data ({error.message}); "
        "check that ZT_HOST (or --zt-host) names the ZeroTier local API"
    )


def _create_network_command(args: argparse.Namespace) -> None:
    name = _new_network_name(args.name)
    subnet = _managed_subnet_setting(args.subnet, "--subnet")
    zt_host = _validate_local_url(
        args.zt_host or os.environ.get("ZT_HOST", "http://127.0.0.1:9993")
    )
    token_file = args.zt_token_file or os.environ.get(
        "ZT_TOKEN_FILE", "/var/lib/zerotier-one/authtoken.secret"
    )
    try:
        zt_token = _read_secret(token_file, "Controller token")
    except RuntimeError as exc:
        raise CommandError(
            f"{exc} at {token_file}; point ZT_TOKEN_FILE (or --zt-token-file) at "
            "the Controller's authtoken.secret"
        ) from None
    access = ControllerAccess(
        zt_host=zt_host,
        zt_token=zt_token,
        upstream_timeout_s=_env_int("UPSTREAM_TIMEOUT_SECONDS", 5, 1, 30),
    )
    try:
        nwid = create_network(ControllerClient(access), name, subnet)
    except UpstreamError as exc:
        raise _controller_failure(exc, zt_host) from None
    print(_next_steps(nwid, name, subnet))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check-config",
        action="store_true",
        help="validate configuration and credentials, then exit",
    )
    commands = parser.add_subparsers(dest="command")
    create = commands.add_parser(
        "create-network",
        help="create a private Network on the local Controller, then exit",
        description="Create a private Network on the local Controller.",
    )
    create.add_argument("--name", required=True, help="the Network's name")
    create.add_argument(
        "--subnet", required=True, help="its IPv4 subnet, such as 198.51.100.0/24"
    )
    create.add_argument(
        "--zt-host", help="the Controller's local API (default: ZT_HOST)"
    )
    create.add_argument(
        "--zt-token-file",
        help="the Controller's authtoken.secret (default: ZT_TOKEN_FILE)",
    )
    args = parser.parse_args()
    if args.command == "create-network":
        try:
            _create_network_command(args)
        except (CommandError, RuntimeError) as exc:
            raise SystemExit(f"zt-auth-api create-network: {exc}") from None
        return
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    try:
        config = Config.from_env()
        # Opening the state store applies migrations or refuses a newer schema.
        state = StateStore(
            config.state_dir, config.audit_max_age_ms, config.audit_max_events
        )
    except RuntimeError as exc:
        raise SystemExit(f"zt-auth-api: {exc}") from None
    if args.check_config:
        state.close()
        return
    service = Service(config, state=state)
    server = ApiServer((config.bind_host, config.bind_port), service)
    logging.getLogger("zt_auth_api").info(
        "service_started bind=%s:%d pollIntervalSeconds=%d",
        config.bind_host,
        config.bind_port,
        config.poll_interval_s,
    )
    service.poller.start()
    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        service.close()


if __name__ == "__main__":
    main()
