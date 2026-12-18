"""Member Peers and Roots for the connectivity panel, observed through the HTTP API.

Peer entries follow ZeroTier's GET /peer shape (service/OneService.cpp
``_peerToJson``): ``role`` is LEAF / MOON / PLANET, ``latency`` is -1 when
unknown, versions are -1 when unknown, and each path carries ``address``,
``lastReceive``, ``active``, ``expired`` and ``preferred``.
"""

from __future__ import annotations

import time
import unittest

from fake_zerotier_service import NWID, FakeZeroTierService, member
from test_audit_http import Clock
from test_http_api import BEARER, RunningApi

DIRECT = "aaaaaaaaaa"
RELAYED = "bbbbbbbbbb"
STALE = "dddddddddd"
PROTECTED = "deadbeef00"
OTHER_NWID = "deadbeef00facade"
OTHER_NETWORK_NODE = "cccccccccc"
STRANGER = "eeeeeeeeee"
PLANET = "1111111111"
MOON = "2222222222"

# Example transport addresses (RFC 5737); member ones must never be returned.
MEMBER_ADDRESSES = ("198.51.100.8", "198.51.100.9", "198.51.100.10", "198.51.100.11")
PLANET_ENDPOINT = "203.0.113.1/9993"
MOON_ENDPOINT = "203.0.113.50/9993"


def path(address, last_receive_ms, *, preferred=True):
    return {
        "address": address,
        "lastSend": last_receive_ms,
        "lastReceive": last_receive_ms,
        "trustedPathId": 0,
        "active": True,
        "expired": False,
        "preferred": preferred,
        "localSocket": 1,
        "localPort": 9993,
    }


def peer(node, paths, *, role="LEAF", latency=9, version=(1, 14, 2)):
    major, minor, rev = version
    return {
        "address": node,
        "versionMajor": major,
        "versionMinor": minor,
        "versionRev": rev,
        "version": f"{major}.{minor}.{rev}",
        "latency": latency,
        "role": role,
        "isBonded": False,
        "tunneled": False,
        "paths": paths,
    }


class PeersTestCase(unittest.TestCase):
    def setUp(self):
        self.clock = Clock(int(time.time() * 1000))
        now = self.clock.now_ms
        self.fake = FakeZeroTierService(
            members=[
                member(DIRECT, authorized=True, name="laptop", ips=("192.0.2.40",)),
                member(RELAYED, authorized=True, name="phone", ips=("192.0.2.41",)),
                member(STALE, authorized=False, ips=()),
                member(PROTECTED, authorized=True, ips=("192.0.2.87",)),
            ],
            peers=[
                peer(DIRECT, [path("198.51.100.8/41234", now - 1_000)], latency=12),
                # Relayed: ZeroTier lists no live path and reports latency -1.
                peer(RELAYED, [], latency=-1, version=(1, 16, 0)),
                # A direct path last heard 3 minutes ago: preferred but past the online window.
                peer(STALE, [path("198.51.100.10/9993", now - 180_000)], latency=40),
                peer(OTHER_NETWORK_NODE, [path("198.51.100.9/9993", now - 1_000)]),
                peer(STRANGER, [path("198.51.100.11/9993", now - 1_000)]),
                peer(PLANET, [path(PLANET_ENDPOINT, now - 2_000)], role="PLANET", latency=80),
                peer(
                    MOON,
                    [
                        path(MOON_ENDPOINT, now - 2_000),
                        path("2001:db8::50/9993", now - 5_000, preferred=False),
                    ],
                    role="MOON",
                    latency=15,
                    version=(1, 16, 0),
                ),
            ],
        )
        self.fake.add_network(
            OTHER_NWID, members=[member(OTHER_NETWORK_NODE, authorized=True)]
        )
        self.fake.start()
        self.api = self.start_api()

    def start_api(self, **cfg):
        return RunningApi(self.fake, clock=self.clock, **cfg)

    def tearDown(self):
        self.api.close()
        self.fake.stop()

    def headers(self, nwid=NWID):
        return {"Authorization": f"Bearer {BEARER}", "X-ZT-Network-ID": nwid}

    def read(self, nwid=NWID):
        status, headers, body = self.api.request(
            "GET", "/v1/peers", headers=self.headers(nwid)
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(headers["X-ZT-Network-ID"], nwid)
        return body


class MemberPeerTests(PeersTestCase):
    def test_lists_only_peers_that_are_members_of_this_network(self):
        body = self.read()
        self.assertEqual(body["networkId"], NWID)
        self.assertEqual(body["peerTelemetry"], {"status": "ok"})
        self.assertEqual(
            [item["nodeId"] for item in body["peers"]], [DIRECT, RELAYED, STALE]
        )

    def test_each_member_peer_has_path_type_latency_version_and_online(self):
        peers = {item["nodeId"]: item for item in self.read()["peers"]}
        self.assertEqual(
            peers[DIRECT],
            {
                "nodeId": DIRECT,
                "name": "laptop",
                "pathType": "direct",
                "latency": 12,
                "version": "1.14.2",
                "online": True,
            },
        )
        self.assertEqual(
            peers[RELAYED],
            {
                "nodeId": RELAYED,
                "name": "phone",
                "pathType": "relayed",
                "latency": None,
                "version": "1.16.0",
                "online": True,
            },
        )
        self.assertEqual(peers[STALE]["pathType"], "direct")
        self.assertFalse(peers[STALE]["online"])

    def test_peer_online_matches_the_member_list(self):
        status, _, body = self.api.request("GET", "/v1/members", headers=self.headers())
        self.assertEqual(status, 200, body)
        members = {item["nodeId"]: item["online"] for item in body["members"]}
        peers = {item["nodeId"]: item["online"] for item in self.read()["peers"]}
        self.assertEqual(peers, {DIRECT: True, RELAYED: True, STALE: False})
        self.assertEqual(peers, {node: members[node] for node in peers})

    def test_never_returns_a_members_physical_ip(self):
        raw = str(self.read())
        for address in MEMBER_ADDRESSES:
            self.assertNotIn(address, raw)

    def test_another_network_sees_only_its_own_member_peers(self):
        self.api.close()
        self.api = self.start_api(nwid=None, network_scope="all")
        other = self.read(OTHER_NWID)
        self.assertEqual([item["nodeId"] for item in other["peers"]], [OTHER_NETWORK_NODE])
        mine = self.read(NWID)
        self.assertNotIn(
            OTHER_NETWORK_NODE, [item["nodeId"] for item in mine["peers"]]
        )


class RootTests(PeersTestCase):
    def test_lists_the_controllers_roots_with_role_and_stable_endpoints(self):
        self.assertEqual(
            self.read()["roots"],
            [
                {
                    "nodeId": PLANET,
                    "role": "planet",
                    "endpoints": [PLANET_ENDPOINT],
                    "latency": 80,
                    "version": "1.14.2",
                    "reachable": True,
                },
                {
                    "nodeId": MOON,
                    "role": "moon",
                    "endpoints": [MOON_ENDPOINT, "2001:db8::50/9993"],
                    "latency": 15,
                    "version": "1.16.0",
                    "reachable": True,
                },
            ],
        )

    def test_a_root_without_a_live_path_is_unreachable(self):
        self.fake.peers = [peer(PLANET, [], role="PLANET", latency=-1, version=(-1, -1, -1))]
        self.assertEqual(
            self.read()["roots"],
            [
                {
                    "nodeId": PLANET,
                    "role": "planet",
                    "endpoints": [],
                    "latency": None,
                    "version": None,
                    "reachable": False,
                }
            ],
        )


class AvailabilityTests(PeersTestCase):
    def test_network_discovery_declares_the_peers_capability(self):
        status, _, body = self.api.request("GET", "/v1/network", headers=self.headers())
        self.assertEqual(status, 200)
        self.assertIn("peers", body["capabilities"])

    def test_an_unreadable_peer_table_reports_unavailable_without_peers(self):
        self.fake.peer_status = 500
        body = self.read()
        self.assertEqual(body["peerTelemetry"], {"status": "unavailable"})
        self.assertEqual(body["peers"], [])
        self.assertEqual(body["roots"], [])

    def test_requires_bearer_authentication(self):
        self.fake.reset_calls()
        status, _, body = self.api.request(
            "GET", "/v1/peers", headers={"X-ZT-Network-ID": NWID}
        )
        self.assertEqual(status, 401)
        self.assertEqual(self.fake.calls, [])

    def test_only_get_is_allowed(self):
        for method in ("POST", "PUT", "DELETE"):
            with self.subTest(method=method):
                status, _, body = self.api.request(
                    method, "/v1/peers", headers=self.headers()
                )
                self.assertEqual(status, 405)
                self.assertEqual(body["error"]["code"], "method_not_allowed")

    def test_a_network_not_on_this_controller_is_rejected_before_the_peer_table(self):
        self.api.close()
        self.api = self.start_api(nwid=None, network_scope="all")
        self.fake.reset_calls()
        status, _, body = self.api.request(
            "GET", "/v1/peers", headers=self.headers("deadbeef00000001")
        )
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "network_id_mismatch")
        self.assertEqual(self.fake.peer_calls, 0)


if __name__ == "__main__":
    unittest.main()
