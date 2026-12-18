"""HTTP, configuration, and local ZeroTier-client integration tests."""

from __future__ import annotations

import http.client
import importlib.util
import ipaddress
import json
import os
import pathlib
import sys
import tempfile
import threading
import time
import unittest
from types import SimpleNamespace
from unittest import mock

from fake_zerotier_service import (
    NWID,
    ZT_TOKEN,
    FakeZeroTierService,
    member,
)


ROOT = pathlib.Path(__file__).resolve().parents[1]
SOURCE = ROOT / "src" / "zt_auth_api.py"
if "zt_auth_api" in sys.modules:
    api = sys.modules["zt_auth_api"]
else:
    spec = importlib.util.spec_from_file_location("zt_auth_api", SOURCE)
    api = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = api
    spec.loader.exec_module(api)

NODE = "aaaaaaaaaa"
PROTECTED = "deadbeef00"
BEARER = "b" * 64


def config(zt_host: str, **overrides):
    values = dict(
        nwid=NWID,
        bind_host="127.0.0.1",
        bind_port=0,
        zt_host=zt_host,
        zt_token=ZT_TOKEN,
        api_token=BEARER,
        subnet=ipaddress.ip_network("192.0.2.0/24"),
        online_window_ms=120_000,
        peer_cache_ms=0,
        clock_skew_ms=5_000,
        upstream_timeout_s=1,
        client_timeout_s=2,
        require_network_id_header=False,
        network_scope="single",
        network_ids=(),
        state_dir=None,
        audit_max_age_ms=180 * 86_400_000,
        audit_max_events=5000,
        poll_interval_s=30,
        public_url=None,
        notify_allow_private_targets=False,
        notify_cooldown_s=3600,
    )
    values.update(overrides)
    return SimpleNamespace(**values)


class RunningApi:
    def __init__(
        self,
        fake: FakeZeroTierService,
        *,
        clock=None,
        resolver=None,
        telegram_api_base=None,
        **cfg,
    ):
        self.config = config(fake.base_url, **cfg)
        extra = {"clock": clock} if clock else {}
        if resolver is not None:
            extra["resolver"] = resolver
        if telegram_api_base is not None:
            extra["telegram_api_base"] = telegram_api_base
        self.service = api.Service(self.config, **extra)
        self.server = api.ApiServer(("127.0.0.1", 0), self.service)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def port(self):
        return self.server.server_address[1]

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.service.close()

    def request(self, method, path, *, body=None, headers=None):
        request_headers = dict(headers or {})
        if body is not None and not isinstance(body, (bytes, str)):
            body = json.dumps(body, separators=(",", ":"))
            request_headers.setdefault("Content-Type", "application/json")
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
        connection.request(method, path, body=body, headers=request_headers)
        response = connection.getresponse()
        raw = response.read()
        result = (
            response.status,
            dict(response.getheaders()),
            json.loads(raw) if raw else None,
        )
        connection.close()
        return result


class ApiHttpTests(unittest.TestCase):
    def setUp(self):
        now = int(time.time() * 1000)
        self.fake = FakeZeroTierService(
            members=[
                member(NODE, authorized=False, creation_time=now - 10_000),
                member(
                    PROTECTED,
                    authorized=True,
                    ips=("192.0.2.87",),
                    creation_time=now - 20_000,
                ),
            ],
            peers=[
                {
                    "address": NODE,
                    "latency": 9,
                    "versionMajor": 1,
                    "versionMinor": 16,
                    "versionRev": 2,
                    "paths": [
                        {
                            "lastReceive": now - 1_000,
                            "address": "198.51.100.8/9993",
                            "active": True,
                            "expired": False,
                            "preferred": True,
                        }
                    ],
                }
            ],
            network={"mac": "c6:ed:f3:30:00:6d"},
        ).start()
        self.api = RunningApi(self.fake)

    def tearDown(self):
        self.api.close()
        self.fake.stop()

    @property
    def auth(self):
        return {"Authorization": f"Bearer {BEARER}"}

    def test_health_is_public_json_and_has_no_cors(self):
        status, headers, body = self.api.request("GET", "/healthz")
        self.assertEqual(status, 200)
        self.assertEqual(body["status"], "ok")
        self.assertIn("requestId", body)
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertNotIn("Access-Control-Allow-Origin", headers)

    def test_v1_requires_bearer_and_returns_json_401(self):
        status, headers, body = self.api.request("GET", "/v1/members")
        self.assertEqual(status, 401)
        self.assertEqual(body["error"]["code"], "unauthorized")
        self.assertEqual(headers["WWW-Authenticate"], "Bearer")

    def test_invalid_bearer_is_401(self):
        status, _, body = self.api.request(
            "GET", "/v1/members", headers={"Authorization": "Bearer wrong"}
        )
        self.assertEqual(status, 401)
        self.assertEqual(body["error"]["code"], "unauthorized")

    def test_member_list_joins_peer_data_once(self):
        self.fake.reset_calls()
        status, headers, body = self.api.request("GET", "/v1/members", headers=self.auth)
        self.assertEqual(status, 200)
        self.assertEqual(headers["X-ZT-Network-ID"], NWID)
        self.assertEqual(len(body["members"]), 2)
        by_id = {item["nodeId"]: item for item in body["members"]}
        self.assertTrue(by_id[NODE]["online"])
        self.assertEqual(by_id[NODE]["latency"], 9)
        self.assertEqual(by_id[NODE]["clientVersion"], "1.16.2")
        self.assertTrue(by_id[PROTECTED]["online"])
        self.assertTrue(by_id[PROTECTED]["controller"])
        self.assertTrue(by_id[PROTECTED]["protected"])
        self.assertEqual(
            by_id[PROTECTED]["deviceInfo"]["virtualMac"], "c6:ed:f3:30:00:6d"
        )
        self.assertIsNone(by_id[PROTECTED]["deviceInfo"]["physicalIp"])
        self.assertFalse(by_id[NODE]["controller"])
        self.assertFalse(by_id[NODE]["protected"])
        self.assertEqual(by_id[NODE]["deviceInfo"], {
            "virtualMac": None,
            "physicalIp": "198.51.100.8",
            "os": None,
            "architecture": None,
        })
        self.assertNotIn("physicalAddress", by_id[NODE])
        self.assertEqual(self.fake.peer_calls, 1)

    def test_network_discovery_returns_validated_identity_and_policy(self):
        status, headers, body = self.api.request(
            "GET",
            "/v1/network",
            headers={**self.auth, "X-ZT-Network-ID": NWID},
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers["X-ZT-Network-ID"], NWID)
        self.assertEqual(
            body,
            {
                "apiVersion": 1,
                "networkId": NWID,
                "controllerNodeId": NWID[:10],
                "managedSubnet": "192.0.2.0/24",
                "usableIpRange": {
                    "first": "192.0.2.1",
                    "last": "192.0.2.254",
                },
                "capabilities": ["audit", "memberTelemetry", "networkConfig", "notifications", "peers"],
                "requestId": body["requestId"],
            },
        )

    def test_bridge_mode_allows_missing_network_id_header(self):
        status, headers, _ = self.api.request(
            "GET", "/v1/network", headers=self.auth
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers["X-ZT-Network-ID"], NWID)

    def test_wrong_network_id_header_is_rejected(self):
        status, _, body = self.api.request(
            "GET",
            "/v1/network",
            headers={**self.auth, "X-ZT-Network-ID": "aaaaaaaaaaaaaaaa"},
        )
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "network_id_mismatch")

    def test_wrong_network_id_header_is_rejected_before_mutation(self):
        self.fake.reset_calls()
        status, _, body = self.api.request(
            "POST",
            f"/v1/members/{NODE}/approve",
            body={"name": "must-not-apply"},
            headers={
                **self.auth,
                "X-ZT-Network-ID": "aaaaaaaaaaaaaaaa",
            },
        )
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "network_id_mismatch")
        self.assertEqual(self.fake.member_writes, 0)

    def test_strict_mode_requires_network_id_header(self):
        strict_api = RunningApi(self.fake, require_network_id_header=True)
        try:
            status, _, body = strict_api.request(
                "GET", "/v1/network", headers=self.auth
            )
            self.assertEqual(status, 400)
            self.assertEqual(body["error"]["code"], "network_id_required")

            status, headers, body = strict_api.request(
                "GET",
                "/v1/network",
                headers={**self.auth, "X-ZT-Network-ID": NWID},
            )
            self.assertEqual(status, 200)
            self.assertEqual(body["networkId"], NWID)
            self.assertEqual(headers["X-ZT-Network-ID"], NWID)
        finally:
            strict_api.close()

    def test_single_network_mode_has_no_networks_listing(self):
        status, headers, body = self.api.request(
            "GET",
            "/v1/networks",
            headers={**self.auth, "X-ZT-Network-ID": NWID},
        )
        self.assertEqual(status, 404)
        self.assertEqual(body["error"]["code"], "not_found")
        self.assertNotIn("X-ZT-Network-ID", headers)

    def test_health_does_not_validate_or_emit_network_id(self):
        status, headers, body = self.api.request(
            "GET",
            "/healthz",
            headers={"X-ZT-Network-ID": "aaaaaaaaaaaaaaaa"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["status"], "ok")
        self.assertNotIn("X-ZT-Network-ID", headers)

    def test_peer_failure_is_degraded_not_offline(self):
        self.fake.peer_raw_body = b"not-json"
        status, _, body = self.api.request("GET", "/v1/members", headers=self.auth)
        self.assertEqual(status, 200)
        self.assertEqual(body["peerTelemetry"]["status"], "unavailable")
        by_id = {item["nodeId"]: item for item in body["members"]}
        self.assertIsNone(by_id[NODE]["online"])
        self.assertIsNone(by_id[NODE]["deviceInfo"]["physicalIp"])
        self.assertTrue(by_id[PROTECTED]["online"])

    def test_ready_reports_degraded_on_peer_failure(self):
        self.fake.peer_raw_body = b"{}"
        status, headers, body = self.api.request(
            "GET", "/v1/ready", headers=self.auth
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers["X-ZT-Network-ID"], NWID)
        self.assertEqual(body["status"], "degraded")
        self.assertEqual(body["controller"]["status"], "ok")

    def test_unknown_and_query_routes_are_json_404(self):
        for path in ("/missing", "/v1/members?token=forbidden"):
            status, _, body = self.api.request("GET", path, headers=self.auth)
            self.assertEqual(status, 404)
            self.assertEqual(body["error"]["code"], "not_found")

    def test_wrong_method_is_json_405(self):
        status, _, body = self.api.request("PUT", "/v1/members", headers=self.auth)
        self.assertEqual(status, 405)
        self.assertEqual(body["error"]["code"], "method_not_allowed")

    def test_head_does_not_emit_a_body(self):
        status, _, body = self.api.request("HEAD", "/healthz")
        self.assertEqual(status, 405)
        self.assertIsNone(body)

    def test_invalid_json_does_not_mutate_controller(self):
        self.fake.reset_calls()
        status, _, body = self.api.request(
            "POST",
            f"/v1/members/{NODE}/approve",
            body="{broken",
            headers={**self.auth, "Content-Type": "application/json"},
        )
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "invalid_json")
        self.assertEqual(self.fake.member_writes, 0)

    def test_wrong_content_type_does_not_mutate_controller(self):
        self.fake.reset_calls()
        status, _, body = self.api.request(
            "POST",
            f"/v1/members/{NODE}/approve",
            body="{}",
            headers={**self.auth, "Content-Type": "text/plain"},
        )
        self.assertEqual(status, 415)
        self.assertEqual(body["error"]["code"], "unsupported_media_type")
        self.assertEqual(self.fake.member_writes, 0)

    def test_oversized_body_is_rejected_before_mutation(self):
        self.fake.reset_calls()
        status, _, body = self.api.request(
            "POST",
            f"/v1/members/{NODE}/approve",
            body=b"x" * (api.MAX_JSON_BODY + 1),
            headers={**self.auth, "Content-Type": "application/json"},
        )
        self.assertEqual(status, 413)
        self.assertEqual(body["error"]["code"], "request_too_large")
        self.assertEqual(self.fake.member_writes, 0)

    def test_unknown_field_does_not_mutate_controller(self):
        self.fake.reset_calls()
        status, _, body = self.api.request(
            "POST",
            f"/v1/members/{NODE}/approve",
            body={"admin": True},
            headers=self.auth,
        )
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "unknown_field")
        self.assertEqual(self.fake.member_writes, 0)

    def test_approve_and_patch_use_normalized_node_id(self):
        status, headers, body = self.api.request(
            "POST",
            f"/v1/members/{NODE.upper()}/approve",
            body={"name": " laptop ", "ip": "192.0.2.20"},
            headers={**self.auth, "X-Caller": "operator-test"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers["X-ZT-Network-ID"], NWID)
        self.assertEqual(body["nodeId"], NODE)
        self.assertTrue(body["authorized"])
        self.assertEqual(body["name"], "laptop")
        self.assertEqual(body["ipAssignments"], ["192.0.2.20"])

    def test_protected_delete_is_denied_without_write(self):
        self.fake.reset_calls()
        status, _, body = self.api.request(
            "DELETE", f"/v1/members/{PROTECTED}", headers=self.auth
        )
        self.assertEqual(status, 403)
        self.assertEqual(body["error"]["code"], "protected_member")
        self.assertEqual(self.fake.member_writes, 0)

    def test_delete_with_body_is_rejected(self):
        self.fake.reset_calls()
        status, _, body = self.api.request(
            "DELETE", f"/v1/members/{NODE}", body="{}", headers=self.auth
        )
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "unexpected_body")
        self.assertEqual(self.fake.member_writes, 0)

    def test_valid_request_id_is_propagated_and_invalid_is_replaced(self):
        status, _, body = self.api.request(
            "GET", "/v1/members", headers={**self.auth, "X-Request-ID": "req-123"}
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["requestId"], "req-123")
        _, _, replaced = self.api.request(
            "GET", "/v1/members", headers={**self.auth, "X-Request-ID": "bad id"}
        )
        self.assertNotEqual(replaced["requestId"], "bad id")
        self.assertRegex(replaced["requestId"], r"^[0-9a-f]{24}$")

    def test_controller_timeout_is_sanitized_504(self):
        self.api.close()
        self.fake.controller_delay = 0.15
        self.api = RunningApi(self.fake, upstream_timeout_s=0.03)
        status, _, body = self.api.request("GET", "/v1/members", headers=self.auth)
        self.assertEqual(status, 504)
        encoded = json.dumps(body)
        self.assertEqual(body["error"]["code"], "controller_timeout")
        self.assertNotIn(self.fake.base_url, encoded)
        self.assertNotIn(ZT_TOKEN, encoded)

    def test_malformed_controller_payload_is_sanitized_502(self):
        self.fake.controller_raw_body = b"[]"
        self.fake.controller_status = 200
        status, _, body = self.api.request("GET", "/v1/members", headers=self.auth)
        self.assertEqual(status, 502)
        self.assertEqual(body["error"]["code"], "controller_invalid_response")


OTHER_NWID = "deadbeef00facade"
FOREIGN_NWID = "0123456789abcdef"
OTHER_NODE = "cccccccccc"


class MultiNetworkHttpTests(unittest.TestCase):
    """One backend serving two Networks on the same Controller (Docker deployment)."""

    def setUp(self):
        now = int(time.time() * 1000)
        self.fake = FakeZeroTierService(
            members=[
                member(NODE, authorized=False, creation_time=now - 10_000),
                member(
                    PROTECTED,
                    authorized=True,
                    ips=("192.0.2.87",),
                    creation_time=now - 20_000,
                ),
            ],
            peers=[],
            controller_config={
                "routes": [{"target": "192.0.2.0/24", "via": None}],
                "ipAssignmentPools": [
                    {"ipRangeStart": "192.0.2.1", "ipRangeEnd": "192.0.2.254"}
                ],
            },
        )
        self.fake.add_network(
            OTHER_NWID,
            members=[
                member(
                    OTHER_NODE,
                    authorized=True,
                    ips=("198.51.100.20",),
                    creation_time=now - 10_000,
                ),
                member(
                    PROTECTED,
                    authorized=True,
                    ips=("198.51.100.1",),
                    creation_time=now - 20_000,
                ),
            ],
            controller_config={
                "routes": [{"target": "198.51.100.0/24", "via": None}],
                "ipAssignmentPools": [
                    {"ipRangeStart": "198.51.100.1", "ipRangeEnd": "198.51.100.254"}
                ],
            },
        )
        self.fake.start()
        self.api = RunningApi(self.fake, nwid=None, network_scope="all")

    def tearDown(self):
        self.api.close()
        self.fake.stop()

    def headers(self, nwid):
        return {"Authorization": f"Bearer {BEARER}", "X-ZT-Network-ID": nwid}

    def test_member_lists_are_scoped_to_the_requested_network(self):
        status, headers, body = self.api.request(
            "GET", "/v1/members", headers=self.headers(NWID)
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers["X-ZT-Network-ID"], NWID)
        self.assertEqual(
            [item["nodeId"] for item in body["members"]], [PROTECTED, NODE]
        )

        status, headers, body = self.api.request(
            "GET", "/v1/members", headers=self.headers(OTHER_NWID)
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers["X-ZT-Network-ID"], OTHER_NWID)
        self.assertEqual(
            [item["nodeId"] for item in body["members"]], [PROTECTED, OTHER_NODE]
        )
        self.assertEqual(body["members"][1]["ipAssignments"], ["198.51.100.20"])


    def test_writes_only_touch_the_requested_network(self):
        status, _, body = self.api.request(
            "POST",
            f"/v1/members/{NODE}/approve",
            body={"name": "laptop"},
            headers=self.headers(NWID),
        )
        self.assertEqual(status, 200)
        self.assertTrue(body["authorized"])
        self.assertTrue(self.fake.members_of(NWID)[NODE]["authorized"])
        self.assertNotIn(NODE, self.fake.members_of(OTHER_NWID))

        status, _, body = self.api.request(
            "POST",
            f"/v1/members/{NODE}/approve",
            body={},
            headers=self.headers(OTHER_NWID),
        )
        self.assertEqual(status, 404)
        self.assertEqual(body["error"]["code"], "member_not_found")

        status, _, _ = self.api.request(
            "DELETE", f"/v1/members/{OTHER_NODE}", headers=self.headers(OTHER_NWID)
        )
        self.assertEqual(status, 200)
        self.assertNotIn(OTHER_NODE, self.fake.members_of(OTHER_NWID))
        self.assertEqual(
            sorted(self.fake.members_of(NWID)), [NODE, PROTECTED]
        )


    def test_network_discovery_reports_each_networks_own_address_policy(self):
        status, headers, body = self.api.request(
            "GET", "/v1/network", headers=self.headers(OTHER_NWID)
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers["X-ZT-Network-ID"], OTHER_NWID)
        body.pop("requestId")
        self.assertEqual(
            body,
            {
                "apiVersion": 1,
                "networkId": OTHER_NWID,
                "controllerNodeId": PROTECTED,
                "managedSubnet": "198.51.100.0/24",
                "usableIpRange": {"first": "198.51.100.1", "last": "198.51.100.254"},
                "capabilities": ["audit", "memberTelemetry", "networkConfig", "notifications", "peers"],
            },
        )
        _, _, body = self.api.request(
            "GET", "/v1/network", headers=self.headers(NWID)
        )
        self.assertEqual(body["managedSubnet"], "192.0.2.0/24")

    def test_fixed_ip_policy_uses_the_requested_networks_subnet(self):
        path = f"/v1/members/{OTHER_NODE}"
        status, _, body = self.api.request(
            "PATCH", path, body={"ip": "192.0.2.50"}, headers=self.headers(OTHER_NWID)
        )
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "invalid_ip")

        status, _, body = self.api.request(
            "PATCH", path, body={"ip": "198.51.100.1"}, headers=self.headers(OTHER_NWID)
        )
        self.assertEqual(status, 409)
        self.assertEqual(body["error"]["code"], "ip_conflict")

        # 192.0.2.87 belongs to the controller in the *other* Network only.
        status, _, body = self.api.request(
            "PATCH", f"/v1/members/{NODE}", body={"ip": "192.0.2.87"},
            headers=self.headers(NWID),
        )
        self.assertEqual(status, 409)
        status, _, body = self.api.request(
            "PATCH", path, body={"ip": "198.51.100.87"}, headers=self.headers(OTHER_NWID)
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["ipAssignments"], ["198.51.100.87"])
        self.assertEqual(
            self.fake.members_of(OTHER_NWID)[OTHER_NODE]["ipAssignments"],
            ["198.51.100.87"],
        )

    def test_controller_member_is_protected_in_every_served_network(self):
        status, _, body = self.api.request(
            "DELETE", f"/v1/members/{PROTECTED}", headers=self.headers(OTHER_NWID)
        )
        self.assertEqual(status, 403)
        self.assertEqual(body["error"]["code"], "protected_member")
        self.assertIn(PROTECTED, self.fake.members_of(OTHER_NWID))
        _, _, body = self.api.request(
            "GET", "/v1/members", headers=self.headers(OTHER_NWID)
        )
        controller = next(m for m in body["members"] if m["nodeId"] == PROTECTED)
        self.assertTrue(controller["protected"])


    def test_managed_subnet_is_the_route_holding_the_assignment_pool(self):
        third = "deadbeef00decade"
        self.fake.add_network(
            third,
            controller_config={
                "routes": [
                    {"target": "203.0.113.0/24", "via": "192.0.2.9"},
                    {"target": "192.0.2.0/25", "via": None},
                    {"target": "192.0.2.128/25"},
                ],
                "ipAssignmentPools": [
                    {"ipRangeStart": "192.0.2.130", "ipRangeEnd": "192.0.2.200"}
                ],
            },
        )
        status, _, body = self.api.request(
            "GET", "/v1/network", headers=self.headers(third)
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["managedSubnet"], "192.0.2.128/25")
        self.assertEqual(
            body["usableIpRange"], {"first": "192.0.2.129", "last": "192.0.2.254"}
        )

    def test_ambiguous_routes_refuse_address_policy_without_writing(self):
        config = self.fake.networks[OTHER_NWID]["config"]
        config["ipAssignmentPools"] = []
        config["routes"].append({"target": "203.0.113.0/24", "via": None})
        status, _, body = self.api.request(
            "GET", "/v1/network", headers=self.headers(OTHER_NWID)
        )
        self.assertEqual(status, 503)
        self.assertEqual(body["error"]["code"], "managed_subnet_unavailable")
        self.fake.reset_calls()
        status, _, _ = self.api.request(
            "PATCH",
            f"/v1/members/{OTHER_NODE}",
            body={"ip": "198.51.100.30"},
            headers=self.headers(OTHER_NWID),
        )
        self.assertEqual(status, 503)
        self.assertEqual(self.fake.member_writes, 0)

    def test_missing_or_malformed_network_header_is_rejected_before_the_controller(self):
        cases = [
            ({}, "network_id_required"),
            ({"X-ZT-Network-ID": "DEADBEEF00C0FFEE"}, "network_id_mismatch"),
            ({"X-ZT-Network-ID": "not-a-network"}, "network_id_mismatch"),
        ]
        for extra, code in cases:
            with self.subTest(extra=extra):
                self.fake.reset_calls()
                status, headers, body = self.api.request(
                    "DELETE",
                    f"/v1/members/{NODE}",
                    headers={"Authorization": f"Bearer {BEARER}", **extra},
                )
                self.assertEqual(status, 400)
                self.assertEqual(body["error"]["code"], code)
                self.assertNotIn("X-ZT-Network-ID", headers)
                self.assertEqual(self.fake.calls, [])

    def test_network_not_on_this_controller_is_rejected_before_member_access(self):
        self.fake.reset_calls()
        status, headers, body = self.api.request(
            "DELETE", f"/v1/members/{NODE}", headers=self.headers(FOREIGN_NWID)
        )
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "network_id_mismatch")
        self.assertNotIn("X-ZT-Network-ID", headers)
        self.assertEqual(
            [(method, path) for method, path, _ in self.fake.calls],
            [("GET", "/controller/network")],
        )

    def test_listed_scope_serves_only_the_listed_networks(self):
        listed = RunningApi(
            self.fake, nwid=None, network_scope="list", network_ids=(OTHER_NWID,)
        )
        try:
            self.fake.reset_calls()
            status, _, body = listed.request(
                "GET", "/v1/members", headers=self.headers(NWID)
            )
            self.assertEqual(status, 400)
            self.assertEqual(body["error"]["code"], "network_id_mismatch")
            self.assertEqual(self.fake.calls, [])
            status, _, body = listed.request(
                "GET", "/v1/members", headers=self.headers(OTHER_NWID)
            )
            self.assertEqual(status, 200)
            self.assertEqual(len(body["members"]), 2)
        finally:
            listed.close()


    def test_mutation_audit_event_names_the_network(self):
        with self.assertLogs("zt_auth_api.audit", level="INFO") as captured:
            status, _, _ = self.api.request(
                "DELETE", f"/v1/members/{OTHER_NODE}", headers=self.headers(OTHER_NWID)
            )
        self.assertEqual(status, 200)
        event = json.loads(captured.records[-1].getMessage())
        self.assertEqual(event["networkId"], OTHER_NWID)
        self.assertEqual(event["nodeId"], OTHER_NODE)


    def test_networks_endpoint_lists_every_network_on_the_controller(self):
        status, headers, body = self.api.request(
            "GET", "/v1/networks", headers={"Authorization": f"Bearer {BEARER}"}
        )
        self.assertEqual(status, 200)
        self.assertNotIn("X-ZT-Network-ID", headers)
        self.assertEqual(headers["Cache-Control"], "no-store")
        body.pop("requestId")
        self.assertEqual(
            body,
            {
                "apiVersion": 1,
                "networks": [
                    {"networkId": NWID, "controllerNodeId": PROTECTED},
                    {"networkId": OTHER_NWID, "controllerNodeId": PROTECTED},
                ],
            },
        )

    def test_networks_endpoint_requires_bearer_and_is_read_only(self):
        status, _, body = self.api.request("GET", "/v1/networks")
        self.assertEqual(status, 401)
        status, _, body = self.api.request(
            "POST", "/v1/networks", body={},
            headers={"Authorization": f"Bearer {BEARER}"},
        )
        self.assertEqual(status, 405)
        self.assertEqual(body["error"]["code"], "method_not_allowed")

    def test_networks_endpoint_in_listed_scope_returns_the_configured_list(self):
        listed = RunningApi(
            self.fake, nwid=None, network_scope="list", network_ids=(OTHER_NWID,)
        )
        try:
            status, _, body = listed.request(
                "GET", "/v1/networks", headers={"Authorization": f"Bearer {BEARER}"}
            )
            self.assertEqual(status, 200)
            self.assertEqual(
                body["networks"],
                [{"networkId": OTHER_NWID, "controllerNodeId": PROTECTED}],
            )
        finally:
            listed.close()


class ControllerClientTests(unittest.TestCase):
    def test_list_update_and_delete_match_local_api_contract(self):
        fake = FakeZeroTierService(
            members=[member(NODE, authorized=False)], peers=[]
        ).start()
        try:
            access = api.ControllerAccess.from_config(config(fake.base_url))
            client = api.ControllerClient(access, NWID)
            self.assertEqual([item["nodeId"] for item in client.members()], [NODE])
            updated = client.update_member(NODE, {"authorized": True})
            self.assertTrue(updated["authorized"])
            client.delete_member(NODE)
            with self.assertRaises(api.UpstreamError) as caught:
                client.member(NODE)
            self.assertEqual(caught.exception.status, 404)
        finally:
            fake.stop()

    def test_malformed_peer_data_becomes_unavailable(self):
        fake = FakeZeroTierService(members=[], peers=[]).start()
        try:
            fake.peer_raw_body = b"{}"
            status, peers = api.PeerCache(
                api.ControllerClient(api.ControllerAccess.from_config(config(fake.base_url))),
                5000,
            ).get()
            self.assertEqual(status, "unavailable")
            self.assertEqual(peers, {})
        finally:
            fake.stop()


class ConfigTests(unittest.TestCase):
    def valid_environment(self, directory):
        api_token = pathlib.Path(directory) / "api-token"
        zt_token = pathlib.Path(directory) / "zt-token"
        api_token.write_text("a" * 64 + "\n")
        zt_token.write_text("controller-token\n")
        return {
            "NWID": NWID,
            "API_TOKEN_FILE": str(api_token),
            "ZT_TOKEN_FILE": str(zt_token),
            "ZT_HOST": "http://127.0.0.1:9993",
        }

    def test_valid_configuration_loads_secrets_from_files(self):
        with tempfile.TemporaryDirectory() as directory:
            env = self.valid_environment(directory)
            with mock.patch.dict(os.environ, env, clear=True):
                cfg = api.Config.from_env()
            self.assertEqual(cfg.nwid, NWID)
            self.assertEqual(cfg.api_token, "a" * 64)
            self.assertFalse(cfg.require_network_id_header)
            self.assertFalse(hasattr(cfg, "protected"))

    def test_strict_network_header_configuration(self):
        with tempfile.TemporaryDirectory() as directory:
            env = self.valid_environment(directory)
            env["REQUIRE_NETWORK_ID_HEADER"] = "true"
            with mock.patch.dict(os.environ, env, clear=True):
                cfg = api.Config.from_env()
            self.assertTrue(cfg.require_network_id_header)

    def test_invalid_strict_network_header_configuration_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            env = self.valid_environment(directory)
            env["REQUIRE_NETWORK_ID_HEADER"] = "sometimes"
            with mock.patch.dict(os.environ, env, clear=True):
                with self.assertRaisesRegex(
                    RuntimeError, "REQUIRE_NETWORK_ID_HEADER must be true or false"
                ):
                    api.Config.from_env()

    def test_subnet_without_usable_addresses_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            env = self.valid_environment(directory)
            env["SUBNET"] = "192.0.2.0/31"
            with mock.patch.dict(os.environ, env, clear=True):
                with self.assertRaisesRegex(RuntimeError, "usable host addresses"):
                    api.Config.from_env()

    def test_external_controller_url_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            env = self.valid_environment(directory)
            env["ZT_HOST"] = "https://controller.example.com"
            with mock.patch.dict(os.environ, env, clear=True):
                with self.assertRaisesRegex(RuntimeError, "loopback"):
                    api.Config.from_env()

    def test_short_bearer_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            env = self.valid_environment(directory)
            pathlib.Path(env["API_TOKEN_FILE"]).write_text("short\n")
            with mock.patch.dict(os.environ, env, clear=True):
                with self.assertRaisesRegex(RuntimeError, "at least 32 bytes"):
                    api.Config.from_env()

class NetworkScopeConfigTests(unittest.TestCase):
    def environment(self, directory, **values):
        api_token = pathlib.Path(directory) / "api-token"
        zt_token = pathlib.Path(directory) / "zt-token"
        api_token.write_text("a" * 64 + "\n")
        zt_token.write_text("controller-token\n")
        return {
            "API_TOKEN_FILE": str(api_token),
            "ZT_TOKEN_FILE": str(zt_token),
            **values,
        }

    def load(self, **values):
        with tempfile.TemporaryDirectory() as directory:
            env = self.environment(directory, **values)
            with mock.patch.dict(os.environ, env, clear=True):
                return api.Config.from_env()

    def test_single_network_binding_is_the_default(self):
        cfg = self.load(NWID=NWID)
        self.assertEqual(cfg.network_scope, "single")
        self.assertEqual(cfg.network_ids, ())
        self.assertEqual(cfg.nwid, NWID)
        cfg = self.load(NWID=NWID, NETWORK_SCOPE="single")
        self.assertEqual(cfg.network_scope, "single")

    def test_all_scope_needs_no_nwid_and_always_requires_the_header(self):
        cfg = self.load(NETWORK_SCOPE="all", REQUIRE_NETWORK_ID_HEADER="false")
        self.assertEqual(cfg.network_scope, "all")
        self.assertIsNone(cfg.nwid)
        self.assertTrue(cfg.require_network_id_header)

    def test_listed_scope_is_normalized(self):
        cfg = self.load(NETWORK_SCOPE=f" {OTHER_NWID.upper()} , {NWID},{OTHER_NWID}")
        self.assertEqual(cfg.network_scope, "list")
        self.assertEqual(cfg.network_ids, (NWID, OTHER_NWID))
        self.assertIsNone(cfg.nwid)

    def test_invalid_scopes_are_rejected(self):
        cases = [
            ({"NETWORK_SCOPE": "multi"}, "NETWORK_SCOPE must be"),
            ({"NETWORK_SCOPE": f"{NWID},deadbeef"}, "NETWORK_SCOPE must be"),
            ({"NETWORK_SCOPE": ","}, "NETWORK_SCOPE must be"),
            ({"NETWORK_SCOPE": f"{NWID},{FOREIGN_NWID}"}, "same Controller"),
            ({"NETWORK_SCOPE": "all", "NWID": NWID}, "NWID"),
            ({"NETWORK_SCOPE": "all", "SUBNET": "192.0.2.0/24"}, "SUBNET"),
            ({"NETWORK_SCOPE": "single"}, "NWID must be"),
        ]
        for values, message in cases:
            with self.subTest(values=values):
                with self.assertRaisesRegex(RuntimeError, message):
                    self.load(**values)


if __name__ == "__main__":
    unittest.main()
