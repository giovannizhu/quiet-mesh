"""Online since and Direct / Relayed, observed through the HTTP API.

The poller is driven by a manual tick against an injected clock; the fake
Controller's peer table decides who is online and over which path.
"""

from __future__ import annotations

import os
import pathlib
import tempfile
import threading
import time
import unittest
from unittest import mock

from fake_zerotier_service import NWID, FakeZeroTierService, member
from test_audit_http import Clock
from test_http_api import BEARER, RunningApi, api

NODE = "aaaaaaaaaa"
OTHER = "bbbbbbbbbb"
PROTECTED = "deadbeef00"
OTHER_NWID = "deadbeef00facade"
OTHER_NETWORK_NODE = "cccccccccc"
MINUTE_MS = 60_000


def direct_path(last_receive_ms: int) -> dict:
    return {
        "lastReceive": last_receive_ms,
        "address": "198.51.100.8/9993",
        "active": True,
        "expired": False,
        "preferred": True,
    }


def peer(node: str, last_receive_ms: int, paths=None, **extra) -> dict:
    return {
        "address": node,
        "latency": 9,
        "role": "LEAF",
        "paths": [direct_path(last_receive_ms)] if paths is None else paths,
        **extra,
    }


class OnlineSinceTestCase(unittest.TestCase):
    def setUp(self):
        self.clock = Clock(int(time.time() * 1000))
        self.fake = FakeZeroTierService(
            members=[
                member(NODE, authorized=True, ips=("192.0.2.40",)),
                member(OTHER, authorized=True, ips=("192.0.2.30",)),
                member(PROTECTED, authorized=True, ips=("192.0.2.87",)),
            ],
        ).start()
        self.set_online(NODE)
        self.api = self.start_api()

    def tearDown(self):
        self.api.close()
        self.fake.stop()

    def start_api(self, **cfg):
        return RunningApi(self.fake, clock=self.clock, **cfg)

    def restart_api(self, **cfg):
        self.api.close()
        self.api = self.start_api(**cfg)

    def set_online(self, *nodes):
        """Make exactly these nodes recently heard from in the peer table."""
        self.fake.peers = [peer(node, self.clock.now_ms - 1_000) for node in nodes]

    def advance(self, ms):
        self.clock.now_ms += ms

    def tick(self):
        self.api.service.poller.tick()

    def members(self, nwid=NWID):
        status, _, body = self.api.request(
            "GET",
            "/v1/members",
            headers={"Authorization": f"Bearer {BEARER}", "X-ZT-Network-ID": nwid},
        )
        self.assertEqual(status, 200, body)
        return {item["nodeId"]: item for item in body["members"]}

    def online_since(self, node, nwid=NWID):
        return self.members(nwid)[node]["onlineSinceMs"]


class OnlineSinceTests(OnlineSinceTestCase):
    def test_online_member_reports_when_the_poller_first_saw_it_online(self):
        started = self.clock.now_ms
        self.tick()
        self.advance(MINUTE_MS)

        view = self.members()
        self.assertTrue(view[NODE]["online"])
        self.assertEqual(view[NODE]["onlineSinceMs"], started)
        self.assertFalse(view[OTHER]["online"])
        self.assertIsNone(view[OTHER]["onlineSinceMs"])

    def test_going_offline_clears_it_and_coming_back_starts_a_new_period(self):
        self.tick()
        self.advance(5 * MINUTE_MS)
        self.set_online()
        self.tick()
        self.assertIsNone(self.online_since(NODE))
        self.assertFalse(self.members()[NODE]["online"])

        self.advance(5 * MINUTE_MS)
        back = self.clock.now_ms
        self.set_online(NODE)
        self.tick()
        self.advance(MINUTE_MS)
        self.assertEqual(self.online_since(NODE), back)

    def test_a_member_online_at_restart_counts_from_the_restart(self):
        with tempfile.TemporaryDirectory() as directory:
            self.restart_api(state_dir=directory)
            self.tick()
            self.advance(MINUTE_MS)
            self.set_online(NODE)
            self.assertEqual(self.online_since(NODE), self.clock.now_ms - MINUTE_MS)

            self.advance(MINUTE_MS)
            restarted = self.clock.now_ms
            self.restart_api(state_dir=directory)
            self.tick()
            self.advance(MINUTE_MS)
            self.set_online(NODE)

            self.assertEqual(self.online_since(NODE), restarted)
            self.api.close()
            self.api = self.start_api()

    def test_a_member_that_came_online_between_ticks_has_a_start_on_first_read(self):
        self.tick()
        self.advance(MINUTE_MS)
        self.set_online(NODE, OTHER)
        seen = self.clock.now_ms

        self.assertEqual(self.online_since(OTHER), seen)
        self.advance(MINUTE_MS)
        self.tick()
        self.assertEqual(self.online_since(OTHER), seen)

    def test_deleting_a_member_clears_its_online_since(self):
        self.tick()
        self.advance(MINUTE_MS)
        status, _, body = self.api.request(
            "DELETE",
            f"/v1/members/{NODE}",
            headers={"Authorization": f"Bearer {BEARER}", "X-ZT-Network-ID": NWID},
        )
        self.assertEqual(status, 200, body)

        # The device rejoins before the next poll; its old period must not return.
        self.fake.members[NODE] = member(NODE, authorized=False)
        self.advance(MINUTE_MS)
        self.set_online(NODE)
        self.assertEqual(self.online_since(NODE), self.clock.now_ms)


def relayed_peer(node: str) -> dict:
    """A Peer ZeroTier reaches only through a Root: no live path, latency -1."""
    return peer(node, 0, paths=[], latency=-1)


class RelayedOnlineTests(OnlineSinceTestCase):
    def test_a_relayed_peer_is_online_from_when_it_was_first_seen(self):
        started = self.clock.now_ms
        self.fake.peers = [relayed_peer(NODE)]
        self.tick()
        self.advance(MINUTE_MS)

        view = self.members()[NODE]
        self.assertEqual(view["pathType"], "relayed")
        self.assertTrue(view["online"])
        self.assertEqual(view["onlineSinceMs"], started)

    def test_a_relayed_peer_goes_offline_once_zerotier_drops_it_from_the_peer_table(self):
        self.fake.peers = [relayed_peer(NODE)]
        self.tick()
        # ZeroTier keeps it in the table for its activity timeout, however long ago
        # its last direct receive was.
        self.advance(5 * MINUTE_MS)
        self.tick()
        self.assertTrue(self.members()[NODE]["online"])

        self.fake.peers = []
        self.advance(5 * MINUTE_MS)
        self.tick()
        view = self.members()[NODE]
        self.assertFalse(view["online"])
        self.assertIsNone(view["onlineSinceMs"])

        back = self.clock.now_ms
        self.fake.peers = [relayed_peer(NODE)]
        self.tick()
        self.advance(MINUTE_MS)
        self.assertEqual(self.online_since(NODE), back)

    def test_switching_between_direct_and_relayed_keeps_online_since(self):
        started = self.clock.now_ms
        self.tick()
        self.advance(MINUTE_MS)
        self.fake.peers = [relayed_peer(NODE)]
        self.tick()
        self.assertEqual(self.members()[NODE]["pathType"], "relayed")

        self.advance(MINUTE_MS)
        self.set_online(NODE)
        self.tick()
        view = self.members()[NODE]
        self.assertEqual(view["pathType"], "direct")
        self.assertEqual(view["onlineSinceMs"], started)

    def test_a_direct_peer_not_heard_from_inside_the_online_window_is_offline(self):
        self.tick()
        self.advance(3 * MINUTE_MS)
        view = self.members()[NODE]
        self.assertEqual(view["pathType"], "direct")
        self.assertFalse(view["online"])
        self.assertIsNone(view["onlineSinceMs"])


class PathTypeTests(OnlineSinceTestCase):
    def path_types(self):
        return {node: view["pathType"] for node, view in self.members().items()}

    def test_a_peer_with_a_preferred_live_path_is_direct(self):
        self.assertEqual(self.path_types()[NODE], "direct")

    def test_a_peer_without_a_preferred_live_path_is_relayed(self):
        now = self.clock.now_ms
        stale = {**direct_path(now - 1_000), "preferred": False}
        expired = {**direct_path(now - 1_000), "expired": True}
        self.fake.peers = [peer(NODE, now, paths=[]), peer(OTHER, now, paths=[stale, expired])]

        types = self.path_types()
        self.assertEqual(types[NODE], "relayed")
        self.assertEqual(types[OTHER], "relayed")

    def test_path_type_is_unknown_without_a_peer_or_peer_telemetry(self):
        types = self.path_types()
        self.assertIsNone(types[OTHER])
        self.assertIsNone(types[PROTECTED])

        self.fake.peer_status = 503
        self.assertEqual(set(self.path_types().values()), {None})

    def test_path_type_and_online_since_stay_out_of_member_mutation_views(self):
        status, _, body = self.api.request(
            "PATCH",
            f"/v1/members/{NODE}",
            body={"name": "renamed"},
            headers={"Authorization": f"Bearer {BEARER}", "X-ZT-Network-ID": NWID},
        )
        self.assertEqual(status, 200, body)
        self.assertIsNone(body["pathType"])
        self.assertIsNone(body["onlineSinceMs"])


class PollerTests(OnlineSinceTestCase):
    def serve_two_networks(self):
        self.fake.add_network(
            OTHER_NWID, members=[member(OTHER_NETWORK_NODE, authorized=False)]
        )
        self.set_online(NODE, OTHER_NETWORK_NODE)
        self.restart_api(nwid=None, subnet=None, network_scope="all")

    def test_a_tick_observes_every_network_the_backend_serves(self):
        self.serve_two_networks()
        ticked = self.clock.now_ms
        self.tick()
        self.advance(MINUTE_MS)
        self.set_online(NODE, OTHER_NETWORK_NODE)

        self.assertEqual(self.online_since(NODE), ticked)
        self.assertEqual(self.online_since(OTHER_NETWORK_NODE, OTHER_NWID), ticked)
        self.assertNotIn(OTHER_NETWORK_NODE, self.members(NWID))

    def test_observers_get_each_networks_snapshot_even_when_one_fails(self):
        self.serve_two_networks()
        seen = []

        def failing(snapshot):
            raise RuntimeError("observer bug")

        self.api.service.poller.add_observer(failing)
        self.api.service.poller.add_observer(seen.append)
        with self.assertLogs("zt_auth_api.poller", "ERROR") as logs:
            self.tick()

        self.assertEqual(len(logs.records), 2)

        self.assertEqual([snapshot.network_id for snapshot in seen], [NWID, OTHER_NWID])
        other = seen[1]
        self.assertEqual(other.observed_ms, self.clock.now_ms)
        self.assertEqual(other.peer_status, "ok")
        self.assertEqual(
            [(view["nodeId"], view["authorized"], view["onlineSinceMs"]) for view in other.members],
            [(OTHER_NETWORK_NODE, False, self.clock.now_ms)],
        )

    def test_a_started_poller_passes_at_once_and_stops_with_the_service(self):
        observed = threading.Event()
        poller = self.api.service.poller
        poller.add_observer(lambda snapshot: observed.set())
        poller.start()
        self.assertTrue(observed.wait(3))
        self.assertEqual(self.online_since(NODE), self.clock.now_ms)

        # Closing the service stops and joins the poller thread.
        self.api.close()
        self.api = self.start_api()

    def test_network_discovery_declares_member_telemetry(self):
        status, _, body = self.api.request(
            "GET",
            "/v1/network",
            headers={"Authorization": f"Bearer {BEARER}", "X-ZT-Network-ID": NWID},
        )
        self.assertEqual(status, 200, body)
        self.assertIn("memberTelemetry", body["capabilities"])


class PollConfigTests(unittest.TestCase):
    def load(self, **values):
        with tempfile.TemporaryDirectory() as directory:
            (pathlib.Path(directory) / "api-token").write_text("a" * 64)
            (pathlib.Path(directory) / "zt-token").write_text("controller-token")
            env = {
                "NWID": NWID,
                "API_TOKEN_FILE": f"{directory}/api-token",
                "ZT_TOKEN_FILE": f"{directory}/zt-token",
                **values,
            }
            with mock.patch.dict(os.environ, env, clear=True):
                return api.Config.from_env()

    def test_poll_interval_defaults_to_thirty_seconds_and_is_configurable(self):
        self.assertEqual(self.load().poll_interval_s, 30)
        self.assertEqual(self.load(POLL_INTERVAL_SECONDS="120").poll_interval_s, 120)

    def test_out_of_range_poll_interval_is_rejected(self):
        for value in ("0", "4", "3601", "soon"):
            with self.assertRaisesRegex(RuntimeError, "POLL_INTERVAL_SECONDS"):
                self.load(POLL_INTERVAL_SECONDS=value)


if __name__ == "__main__":
    unittest.main()
