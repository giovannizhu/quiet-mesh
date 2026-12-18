"""Read-only Network config, observed through the HTTP API."""

from __future__ import annotations

import copy
import unittest

from fake_zerotier_service import NWID, FakeZeroTierService, member
from test_http_api import BEARER, RunningApi

OTHER_NWID = "deadbeef00facade"
RULES = [
    {"type": "MATCH_ETHERTYPE", "not": True, "or": False, "etherType": 2048},
    {"type": "ACTION_DROP"},
    {"type": "ACTION_ACCEPT"},
]

# What a ZeroTier Controller returns for GET /controller/network/{id}, including
# fields the console must never pass on.
CONTROLLER_CONFIG = {
    "name": "example-lab",
    "private": True,
    "enableBroadcast": True,
    "mtu": 2800,
    "multicastLimit": 32,
    "v4AssignMode": {"zt": True},
    "v6AssignMode": {"zt": False, "6plane": False, "rfc4193": True},
    "routes": [
        {"target": "192.0.2.0/24", "via": None},
        {"target": "198.51.100.0/24", "via": "192.0.2.10"},
    ],
    "ipAssignmentPools": [{"ipRangeStart": "192.0.2.1", "ipRangeEnd": "192.0.2.254"}],
    "dns": {"domain": "lab.example.com", "servers": ["192.0.2.53"]},
    "rules": RULES,
    "capabilities": [{"id": 1, "default": False, "rules": [{"type": "ACTION_ACCEPT"}]}],
    "tags": [{"id": 100, "default": 0}],
    "revision": 7,
    "creationTime": 1_700_000_000_000,
    "objtype": "network",
    "authTokens": [{"token": "never-shown"}],
    "remoteTraceTarget": "aaaaaaaaaa",
}

EXPECTED_CONFIG = {
    "name": "example-lab",
    "private": True,
    "enableBroadcast": True,
    "mtu": 2800,
    "multicastLimit": 32,
    "v4AssignMode": {"zt": True},
    "v6AssignMode": {"zt": False, "6plane": False, "rfc4193": True},
    "routes": [
        {"target": "192.0.2.0/24", "via": None},
        {"target": "198.51.100.0/24", "via": "192.0.2.10"},
    ],
    "ipAssignmentPools": [{"ipRangeStart": "192.0.2.1", "ipRangeEnd": "192.0.2.254"}],
    "dns": {"domain": "lab.example.com", "servers": ["192.0.2.53"]},
    "rules": RULES,
    "capabilities": [{"id": 1, "default": False, "rules": [{"type": "ACTION_ACCEPT"}]}],
    "tags": [{"id": 100, "default": 0}],
}


class NetworkConfigTestCase(unittest.TestCase):
    controller_config = CONTROLLER_CONFIG

    def setUp(self):
        self.fake = FakeZeroTierService(
            members=[member("deadbeef00", authorized=True, ips=("192.0.2.87",))],
            controller_config=copy.deepcopy(self.controller_config),
        ).start()
        self.api = self.start_api()

    def start_api(self, **cfg):
        return RunningApi(self.fake, **cfg)

    def tearDown(self):
        self.api.close()
        self.fake.stop()

    def headers(self, nwid=NWID):
        return {"Authorization": f"Bearer {BEARER}", "X-ZT-Network-ID": nwid}

    def read(self, nwid=NWID):
        status, headers, body = self.api.request(
            "GET", "/v1/network/config", headers=self.headers(nwid)
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(headers["X-ZT-Network-ID"], nwid)
        return body

    def set_controller(self, nwid=NWID, **fields):
        self.fake.networks[nwid]["config"].update(fields)


class ReadNetworkConfigTests(NetworkConfigTestCase):
    def test_returns_the_whitelisted_config_and_a_revision(self):
        body = self.read()
        self.assertEqual(body["networkId"], NWID)
        self.assertEqual(body["config"], EXPECTED_CONFIG)
        self.assertRegex(body["revision"], r"^[0-9a-f]{64}$")
        self.assertIsInstance(body["requestId"], str)

    def test_network_discovery_declares_the_network_config_capability(self):
        status, _, body = self.api.request("GET", "/v1/network", headers=self.headers())
        self.assertEqual(status, 200)
        self.assertIn("networkConfig", body["capabilities"])

    def test_unset_dns_reads_as_null(self):
        for unset in ([], {"domain": "", "servers": []}, None):
            with self.subTest(dns=unset):
                self.set_controller(dns=unset)
                self.assertIsNone(self.read()["config"]["dns"])

    def test_a_route_without_a_gateway_reads_as_null_via(self):
        self.set_controller(routes=[{"target": "192.0.2.0/24", "via": ""}, {"target": "203.0.113.0/24"}])
        self.assertEqual(
            self.read()["config"]["routes"],
            [{"target": "192.0.2.0/24", "via": None}, {"target": "203.0.113.0/24", "via": None}],
        )

    def test_fields_an_older_controller_omits_read_as_empty(self):
        config = self.fake.networks[NWID]["config"]
        for field in ("dns", "rules", "capabilities", "tags", "routes", "ipAssignmentPools"):
            config.pop(field)
        del config["v6AssignMode"]["6plane"]
        body = self.read()["config"]
        self.assertIsNone(body["dns"])
        for field in ("rules", "capabilities", "tags", "routes", "ipAssignmentPools"):
            self.assertEqual(body[field], [], field)
        self.assertEqual(body["v6AssignMode"], {"zt": False, "6plane": False, "rfc4193": True})

    def test_malformed_controller_config_is_a_sanitized_502(self):
        malformed = {
            "name": 7,
            "private": "yes",
            "enableBroadcast": None,
            "mtu": "2800",
            "multicastLimit": True,
            "v4AssignMode": {"zt": "true"},
            "v6AssignMode": [],
            "routes": [{"target": "not-a-cidr", "via": None}],
            "ipAssignmentPools": [{"ipRangeStart": "192.0.2.1"}],
            "dns": {"domain": "lab.example.com", "servers": ["not-an-ip"]},
            "rules": {"type": "ACTION_ACCEPT"},
            "tags": "none",
        }
        for field, value in malformed.items():
            with self.subTest(field=field):
                original = copy.deepcopy(self.fake.networks[NWID]["config"][field])
                self.set_controller(**{field: value})
                status, _, body = self.api.request(
                    "GET", "/v1/network/config", headers=self.headers()
                )
                self.assertEqual(status, 502, body)
                self.assertEqual(body["error"]["code"], "controller_invalid_response")
                self.set_controller(**{field: original})
        for required in ("name", "mtu", "v4AssignMode"):
            with self.subTest(missing=required):
                original = self.fake.networks[NWID]["config"].pop(required)
                status, _, _ = self.api.request(
                    "GET", "/v1/network/config", headers=self.headers()
                )
                self.assertEqual(status, 502)
                self.set_controller(**{required: original})


class RevisionTests(NetworkConfigTestCase):
    def test_revision_is_stable_while_the_config_is_unchanged(self):
        self.assertEqual(self.read()["revision"], self.read()["revision"])

    def test_revision_changes_when_any_shown_field_changes(self):
        changes = {
            "name": "renamed",
            "mtu": 1400,
            "routes": [{"target": "192.0.2.0/24", "via": None}],
            "dns": [],
            "rules": [{"type": "ACTION_ACCEPT"}],
            "tags": [],
        }
        for field, value in changes.items():
            with self.subTest(field=field):
                before = self.read()["revision"]
                self.set_controller(**{field: value})
                self.assertNotEqual(self.read()["revision"], before)

    def test_revision_ignores_controller_bookkeeping(self):
        before = self.read()["revision"]
        self.set_controller(revision=8, creationTime=1_800_000_000_000)
        self.assertEqual(self.read()["revision"], before)

    def test_revision_does_not_depend_on_key_order(self):
        before = self.read()["revision"]
        config = self.fake.networks[NWID]["config"]
        reordered = dict(reversed(list(config.items())))
        reordered["v6AssignMode"] = dict(reversed(list(config["v6AssignMode"].items())))
        self.fake.networks[NWID]["config"] = reordered
        self.assertEqual(self.read()["revision"], before)


class RouteTests(NetworkConfigTestCase):
    def test_requires_bearer_authentication(self):
        self.fake.reset_calls()
        status, _, body = self.api.request(
            "GET", "/v1/network/config", headers={"X-ZT-Network-ID": NWID}
        )
        self.assertEqual(status, 401)
        self.assertEqual(body["error"]["code"], "unauthorized")
        self.assertEqual(self.fake.calls, [])

    def test_other_methods_are_not_allowed_and_never_write(self):
        for method in ("POST", "PUT", "DELETE"):
            with self.subTest(method=method):
                self.fake.reset_calls()
                status, _, body = self.api.request(
                    method, "/v1/network/config", headers=self.headers()
                )
                self.assertEqual(status, 405)
                self.assertEqual(body["error"]["code"], "method_not_allowed")
                self.assertEqual(self.fake.calls, [])

    def test_query_strings_are_not_accepted(self):
        status, _, body = self.api.request(
            "GET", "/v1/network/config?full=1", headers=self.headers()
        )
        self.assertEqual(status, 404)
        self.assertEqual(body["error"]["code"], "not_found")

    def test_another_network_id_is_rejected_before_the_controller(self):
        self.api.close()
        self.api = self.start_api(require_network_id_header=True)
        for headers in ({}, {"X-ZT-Network-ID": OTHER_NWID}):
            with self.subTest(headers=headers):
                self.fake.reset_calls()
                status, _, _ = self.api.request(
                    "GET",
                    "/v1/network/config",
                    headers={"Authorization": f"Bearer {BEARER}", **headers},
                )
                self.assertEqual(status, 400)
                self.assertEqual(self.fake.calls, [])

    def test_controller_failure_is_sanitized(self):
        self.fake.networks[NWID]["config"] = "not an object"
        status, _, body = self.api.request(
            "GET", "/v1/network/config", headers=self.headers()
        )
        self.assertEqual(status, 502)
        self.assertEqual(body["error"]["code"], "controller_invalid_response")
        self.assertNotIn("not an object", str(body))


class MultiNetworkConfigTests(NetworkConfigTestCase):
    def setUp(self):
        self.fake = FakeZeroTierService(controller_config=copy.deepcopy(CONTROLLER_CONFIG))
        self.fake.add_network(
            OTHER_NWID,
            controller_config={
                **copy.deepcopy(CONTROLLER_CONFIG),
                "name": "other-lab",
                "routes": [{"target": "203.0.113.0/24", "via": None}],
                "ipAssignmentPools": [
                    {"ipRangeStart": "203.0.113.1", "ipRangeEnd": "203.0.113.254"}
                ],
                "dns": [],
            },
        )
        self.fake.start()
        self.api = self.start_api(nwid=None, network_scope="all")

    def test_each_network_reads_only_its_own_config(self):
        mine = self.read(NWID)
        other = self.read(OTHER_NWID)
        self.assertEqual(mine["networkId"], NWID)
        self.assertEqual(mine["config"]["name"], "example-lab")
        self.assertEqual(other["networkId"], OTHER_NWID)
        self.assertEqual(other["config"]["name"], "other-lab")
        self.assertEqual(
            other["config"]["routes"], [{"target": "203.0.113.0/24", "via": None}]
        )
        self.assertIsNone(other["config"]["dns"])
        self.assertNotEqual(mine["revision"], other["revision"])

    def test_a_network_not_on_this_controller_is_rejected(self):
        foreign = "deadbeef00000001"
        self.fake.reset_calls()
        status, _, body = self.api.request(
            "GET", "/v1/network/config", headers=self.headers(foreign)
        )
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "network_id_mismatch")
        self.assertEqual(
            [(method, path) for method, path, _ in self.fake.calls],
            [("GET", "/controller/network")],
        )
