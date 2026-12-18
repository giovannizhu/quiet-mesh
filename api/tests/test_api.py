"""Contract-driven unit tests for the Phase 1 ZeroTier authorization API."""
from __future__ import annotations

import copy
import importlib.util
import ipaddress
import json
import pathlib
import sys
import threading
import time
import unittest
from types import SimpleNamespace

ROOT = pathlib.Path(__file__).resolve().parents[1]
SOURCE = ROOT / "src" / "zt_auth_api.py"
spec = importlib.util.spec_from_file_location("zt_auth_api", SOURCE)
api = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = api
spec.loader.exec_module(api)

NOW_MS = 1_700_000_000_000
NODE = "aaaaaaaaaa"
OTHER = "bbbbbbbbbb"
PROTECTED = "deadbeef00"


def config(**overrides):
    values = dict(
        nwid="deadbeef00c0ffee",
        zt_host="http://127.0.0.1:9993",
        zt_token="controller-secret",
        api_token="bearer-secret",
        subnet=ipaddress.ip_network("192.0.2.0/24"),
        online_window_ms=120_000,
        peer_cache_ms=5_000,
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


def member(node=NODE, *, authorized=False, name="", ips=(), created=NOW_MS - 10_000, **extra):
    value = {"nodeId": node, "authorized": authorized, "name": name,
             "ipAssignments": list(ips), "creationTime": created, "revision": 1}
    value.update(extra)
    return value


def peer(node=NODE, *, receives=(), latency=7, **extra):
    """A Peer with one direct path per receive time; no receives means Relayed."""
    value = {"address": node, "latency": latency,
             "paths": [{"lastReceive": timestamp, "preferred": True} for timestamp in receives]}
    value.update(extra)
    return value


class FakeClient:
    def __init__(self, members=(), peers=(), network=None):
        self.data = {m["nodeId"]: copy.deepcopy(m) for m in members}
        self.peers = copy.deepcopy(list(peers))
        self.network_data = copy.deepcopy(network if network is not None else {})
        self.peer_calls = 0
        self.network_calls = 0
        self.update_calls = []
        self.delete_calls = []
        self.peer_error = None
        self.network_error = None
        self.peer_delay = 0
        self.member_error = None
        self.lock = threading.Lock()

    def request(self, method, path, payload=None):
        if path == "/peer":
            with self.lock: self.peer_calls += 1
            if self.peer_delay: time.sleep(self.peer_delay)
            if self.peer_error: raise self.peer_error
            return copy.deepcopy(self.peers)
        raise AssertionError((method, path, payload))

    def members(self):
        if self.member_error: raise self.member_error
        return [copy.deepcopy(item) for item in self.data.values()]

    def network(self):
        self.network_calls += 1
        if self.network_error: raise self.network_error
        return copy.deepcopy(self.network_data)

    def member(self, node):
        if self.member_error: raise self.member_error
        if node not in self.data: raise api.UpstreamError(404, "member_not_found", "member not found")
        return copy.deepcopy(self.data[node])

    def update_member(self, node, payload):
        if node not in self.data: raise api.UpstreamError(404, "member_not_found", "member not found")
        self.update_calls.append((node, copy.deepcopy(payload)))
        self.data[node].update(copy.deepcopy(payload))
        self.data[node]["revision"] = self.data[node].get("revision", 0) + 1
        return copy.deepcopy(self.data[node])

    def delete_member(self, node):
        if node not in self.data: raise api.UpstreamError(404, "member_not_found", "member not found")
        self.delete_calls.append(node)
        del self.data[node]


def service(client, **cfg):
    return api.Service(config(**cfg), client=client, clock=lambda: NOW_MS / 1000)


def mutate(client, action, node, body, request_id="r"):
    svc = service(client)
    return svc.mutate(api.Change(svc.default_scope, request_id), action, node, body)


class PeerStatusTests(unittest.TestCase):
    def view(self, raw_peer=None, status="ok", raw_member=None):
        svc = service(FakeClient())
        peers = {} if raw_peer is None else {raw_peer["address"]: raw_peer}
        return svc.member_view(raw_member or member(), status, peers, NOW_MS)

    def test_uses_maximum_last_receive_across_paths(self):
        view = self.view(peer(receives=(NOW_MS - 30_000, NOW_MS - 4_000, NOW_MS - 9_000)))
        self.assertEqual(view["lastSeenMs"], NOW_MS - 4_000)

    def test_reports_online_at_119999_milliseconds(self):
        self.assertTrue(self.view(peer(receives=(NOW_MS - 119_999,)))["online"])

    def test_reports_offline_at_120000_milliseconds(self):
        self.assertFalse(self.view(peer(receives=(NOW_MS - 120_000,)))["online"])

    def test_no_matching_peer_is_known_offline(self):
        view = self.view()
        self.assertIs(view["online"], False)
        self.assertIsNone(view["lastSeenMs"])
        self.assertIsNone(view["latency"])

    def test_matching_peer_without_paths_is_relayed_and_online(self):
        view = self.view(peer(receives=()))
        self.assertEqual(view["pathType"], "relayed")
        self.assertIs(view["online"], True)
        self.assertIsNone(view["lastSeenMs"])

    def test_negative_latency_is_null(self):
        self.assertIsNone(self.view(peer(receives=(NOW_MS - 1,), latency=-1))["latency"])

    def test_small_future_clock_skew_clamps_age_to_zero(self):
        view = self.view(peer(receives=(NOW_MS + 2_000,)))
        self.assertEqual(view["lastSeenAgoMs"], 0)
        self.assertTrue(view["online"])

    def test_excessive_future_timestamp_is_invalid(self):
        view = self.view(peer(receives=(NOW_MS + 5_001,)))
        self.assertIsNone(view["lastSeenMs"])
        self.assertIs(view["online"], False)

    def test_invalid_path_timestamps_are_ignored(self):
        raw = peer(receives=())
        raw["paths"] = [{"lastReceive": None}, {"lastReceive": "recent"}, {"lastReceive": -1}]
        self.assertIsNone(self.view(raw)["lastSeenMs"])

    def test_unknown_peer_does_not_enrich_member(self):
        svc = service(FakeClient())
        view = svc.member_view(member(), "ok", {OTHER: peer(OTHER, receives=(NOW_MS - 1,))}, NOW_MS)
        self.assertIs(view["online"], False)

    def test_unavailable_telemetry_produces_null_derived_fields(self):
        view = self.view(status="unavailable")
        for key in ("online", "lastSeenMs", "lastSeenAgoMs", "latency"):
            self.assertIsNone(view[key])

    def test_controller_identity_is_derived_from_network_id_and_online(self):
        view = self.view(status="unavailable", raw_member=member(PROTECTED))
        self.assertTrue(view["controller"])
        self.assertTrue(view["protected"])
        self.assertTrue(view["online"])
        self.assertIsNone(view["lastSeenMs"])

    def test_non_controller_is_not_protected(self):
        view = self.view(raw_member=member("c0ffee0001"))
        self.assertFalse(view["controller"])
        self.assertFalse(view["protected"])

    def test_peer_version_preferred_over_member_version(self):
        raw = peer(receives=(), versionMajor=1, versionMinor=16, versionRev=2)
        view = self.view(raw, raw_member=member(vMajor=1, vMinor=14, vRev=0))
        self.assertEqual(view["clientVersion"], "1.16.2")

    def test_member_version_is_fallback_when_peer_has_none(self):
        view = self.view(peer(receives=()), raw_member=member(vMajor=1, vMinor=14, vRev=2))
        self.assertEqual(view["clientVersion"], "1.14.2")

    def test_pending_metadata_absence_remains_nullable(self):
        view = self.view(raw_member=member())
        self.assertIsNone(view["clientVersion"])
        self.assertNotIn("physicalAddress", view)
        self.assertEqual(view["deviceInfo"], {
            "virtualMac": None,
            "physicalIp": None,
            "os": None,
            "architecture": None,
        })

    def test_selects_active_unexpired_path_before_newer_inactive_path(self):
        raw = peer(receives=())
        raw["paths"] = [
            {
                "address": "203.0.113.20/9993",
                "active": False,
                "expired": False,
                "preferred": True,
                "lastReceive": NOW_MS,
            },
            {
                "address": "198.51.100.8/9993",
                "active": True,
                "expired": False,
                "preferred": False,
                "lastReceive": NOW_MS - 10_000,
            },
        ]
        self.assertEqual(
            self.view(raw)["deviceInfo"]["physicalIp"], "198.51.100.8"
        )

    def test_selects_preferred_then_latest_path_with_lexical_tie_breaker(self):
        raw = peer(receives=())
        raw["paths"] = [
            {
                "address": "203.0.113.20/9993",
                "active": True,
                "expired": False,
                "preferred": False,
                "lastReceive": NOW_MS,
            },
            {
                "address": "203.0.113.11/9993",
                "active": True,
                "expired": False,
                "preferred": True,
                "lastReceive": NOW_MS - 1,
            },
            {
                "address": "203.0.113.10/9993",
                "active": True,
                "expired": False,
                "preferred": True,
                "lastReceive": NOW_MS - 1,
            },
        ]
        self.assertEqual(
            self.view(raw)["deviceInfo"]["physicalIp"], "203.0.113.10"
        )

    def test_physical_ip_parses_ipv6_and_ignores_invalid_addresses(self):
        raw = peer(receives=())
        raw["paths"] = [
            {
                "address": "not-an-address",
                "active": True,
                "expired": False,
                "preferred": True,
                "lastReceive": NOW_MS,
            },
            {
                "address": "2001:db8::9/9993",
                "active": True,
                "expired": False,
                "preferred": True,
                "lastReceive": NOW_MS - 1,
            },
        ]
        self.assertEqual(
            self.view(raw)["deviceInfo"]["physicalIp"], "2001:db8::9"
        )

    def test_physical_ip_accepts_common_bracketed_and_colon_port_forms(self):
        cases = (
            ("[2001:db8::9]:9993", "2001:db8::9"),
            ("[2001:db8::10]/9993", "2001:db8::10"),
            ("198.51.100.8:9993", "198.51.100.8"),
        )
        for address, expected in cases:
            with self.subTest(address=address):
                raw = peer(receives=())
                raw["paths"] = [{"address": address}]
                self.assertEqual(
                    self.view(raw)["deviceInfo"]["physicalIp"], expected
                )

    def test_no_usable_path_produces_null_physical_ip(self):
        raw = peer(receives=())
        raw["paths"] = [
            {"address": ""},
            {"address": "203.0.113.10/70000"},
            {"address": "not-an-ip/9993"},
        ]
        self.assertIsNone(self.view(raw)["deviceInfo"]["physicalIp"])

    def test_unavailable_telemetry_hides_physical_ip(self):
        raw = peer(receives=())
        raw["paths"] = [{"address": "203.0.113.20/9993"}]
        self.assertIsNone(
            self.view(raw, status="unavailable")["deviceInfo"]["physicalIp"]
        )


class MemberListingTests(unittest.TestCase):
    def test_results_are_sorted_by_creation_time_then_node_id(self):
        client = FakeClient([
            member("cccccccccc", created=20), member("bbbbbbbbbb", created=10), member("aaaaaaaaaa", created=10)
        ])
        result = service(client).list_members()
        self.assertEqual([m["nodeId"] for m in result["members"]], ["aaaaaaaaaa", "bbbbbbbbbb", "cccccccccc"])

    def test_unknown_peers_are_not_returned_as_members(self):
        client = FakeClient([member()], [peer(OTHER, receives=(NOW_MS - 1,))])
        result = service(client).list_members()
        self.assertEqual([m["nodeId"] for m in result["members"]], [NODE])

    def test_peer_failure_preserves_members_as_degraded(self):
        client = FakeClient([member()])
        client.peer_error = TimeoutError("secret controller detail")
        result = service(client).list_members()
        self.assertEqual(result["peerTelemetry"], {"status": "unavailable"})
        self.assertEqual(len(result["members"]), 1)
        self.assertIsNone(result["members"][0]["online"])

    def test_peer_recovery_restores_telemetry_after_cache_expiry(self):
        now = [NOW_MS / 1000]
        client = FakeClient([member()], [peer(receives=(NOW_MS - 1,))])
        client.peer_error = TimeoutError()
        svc = api.Service(
            config(peer_cache_ms=10), client=client,
            clock=lambda: now[0], monotonic=lambda: now[0],
        )
        self.assertEqual(svc.list_members()["peerTelemetry"]["status"], "unavailable")
        client.peer_error = None
        now[0] += 0.011
        self.assertEqual(svc.list_members()["peerTelemetry"]["status"], "ok")

    def test_list_fetches_peer_table_once_for_multiple_members(self):
        client = FakeClient([member(), member(OTHER)])
        service(client).list_members()
        self.assertEqual(client.peer_calls, 1)

    def test_controller_virtual_mac_comes_from_local_network_only(self):
        client = FakeClient(
            [member(PROTECTED), member(NODE)],
            network={"mac": "C6:ED:F3:30:00:6D"},
        )
        result = service(client).list_members()
        by_id = {item["nodeId"]: item for item in result["members"]}
        self.assertEqual(
            by_id[PROTECTED]["deviceInfo"]["virtualMac"], "c6:ed:f3:30:00:6d"
        )
        self.assertIsNone(by_id[NODE]["deviceInfo"]["virtualMac"])
        self.assertEqual(client.network_calls, 1)

    def test_network_failure_does_not_fail_member_snapshot(self):
        client = FakeClient([member(PROTECTED)])
        client.network_error = TimeoutError("private network detail")
        result = service(client).list_members()
        self.assertIsNone(result["members"][0]["deviceInfo"]["virtualMac"])

    def test_invalid_local_mac_is_not_exposed(self):
        client = FakeClient([member(PROTECTED)], network={"mac": "<not-a-mac>"})
        result = service(client).list_members()
        self.assertIsNone(result["members"][0]["deviceInfo"]["virtualMac"])


class PeerCacheTests(unittest.TestCase):
    def test_cache_hit_avoids_second_peer_read(self):
        client = FakeClient(peers=[peer()])
        cache = api.PeerCache(client, ttl_ms=5_000, monotonic=lambda: 100.0)
        cache.get(); cache.get()
        self.assertEqual(client.peer_calls, 1)

    def test_expired_cache_fetches_again(self):
        now = [100.0]
        client = FakeClient(peers=[peer()])
        cache = api.PeerCache(client, ttl_ms=5_000, monotonic=lambda: now[0])
        cache.get(); now[0] += 5.001; cache.get()
        self.assertEqual(client.peer_calls, 2)

    def test_concurrent_misses_are_coalesced(self):
        client = FakeClient(peers=[peer()]); client.peer_delay = 0.05
        cache = api.PeerCache(client, ttl_ms=5_000, monotonic=time.time)
        barrier = threading.Barrier(9); results = []
        def get():
            barrier.wait(); results.append(cache.get())
        threads = [threading.Thread(target=get) for _ in range(8)]
        for thread in threads: thread.start()
        barrier.wait()
        for thread in threads: thread.join(timeout=1)
        self.assertEqual(client.peer_calls, 1)
        self.assertEqual(len(results), 8)

    def test_malformed_peer_payload_is_unavailable(self):
        client = FakeClient(); client.peers = {"not": "a list"}
        status, peers = api.PeerCache(client, 5_000, lambda: 1).get()
        self.assertEqual(status, "unavailable")
        self.assertEqual(peers, {})


class MutationPolicyTests(unittest.TestCase):
    def assert_error(self, expected_status, expected_code, fn):
        with self.assertRaises(api.ApiError) as caught: fn()
        self.assertEqual(caught.exception.status, expected_status)
        self.assertEqual(caught.exception.code, expected_code)

    def test_protected_member_cannot_be_deleted(self):
        client = FakeClient([member(PROTECTED, authorized=True, ips=("192.0.2.87",))])
        self.assert_error(403, "protected_member", lambda: mutate(client, "delete", PROTECTED, {}))
        self.assertEqual(client.delete_calls, [])

    def test_protected_member_cannot_be_deauthorized(self):
        client = FakeClient([member(PROTECTED, authorized=True, ips=("192.0.2.87",))])
        self.assert_error(403, "protected_member", lambda: mutate(client, "deauthorize", PROTECTED, {}))
        self.assertEqual(client.update_calls, [])

    def test_protected_member_cannot_change_ip(self):
        client = FakeClient([member(PROTECTED, authorized=True, ips=("192.0.2.87",))])
        self.assert_error(403, "protected_member", lambda: mutate(client, "patch", PROTECTED, {"ip": "192.0.2.10"}))

    def test_protected_member_can_be_renamed_without_ip_change(self):
        client = FakeClient([member(PROTECTED, authorized=True, ips=("192.0.2.87",))])
        status, _ = mutate(client, "patch", PROTECTED, {"name": "controller"})
        self.assertEqual(status, 200)
        self.assertEqual(client.data[PROTECTED]["name"], "controller")

    def test_formerly_configured_member_is_not_protected(self):
        node = "c0ffee0001"
        client = FakeClient([member(node, authorized=True, ips=("192.0.2.56",))])
        status, _ = mutate(client, "delete", node, {})
        self.assertEqual(status, 200)
        self.assertEqual(client.delete_calls, [node])

    def test_approve_is_idempotent_when_state_already_satisfied(self):
        client = FakeClient([member(authorized=True)])
        mutate(client, "approve", NODE, {})
        self.assertEqual(client.update_calls, [])

    def test_deauthorize_is_idempotent_when_already_pending(self):
        client = FakeClient([member(authorized=False)])
        mutate(client, "deauthorize", NODE, {})
        self.assertEqual(client.update_calls, [])

    def test_reject_requires_pending_member(self):
        client = FakeClient([member(authorized=True)])
        self.assert_error(409, "state_conflict", lambda: mutate(client, "reject", NODE, {}))
        self.assertEqual(client.delete_calls, [])

    def test_reject_deletes_pending_member(self):
        client = FakeClient([member(authorized=False)])
        mutate(client, "reject", NODE, {})
        self.assertEqual(client.delete_calls, [NODE])

    def test_empty_patch_is_rejected(self):
        client = FakeClient([member()])
        self.assert_error(400, "empty_patch", lambda: mutate(client, "patch", NODE, {}))

    def test_duplicate_ip_is_a_conflict(self):
        client = FakeClient([member(), member(OTHER, ips=("192.0.2.20",))])
        self.assert_error(409, "ip_conflict", lambda: mutate(client, "patch", NODE, {"ip": "192.0.2.20"}))

    def test_any_unused_usable_subnet_ip_is_accepted(self):
        for value in ("192.0.2.1", "192.0.2.100", "192.0.2.254"):
            with self.subTest(value=value):
                client = FakeClient([member()])
                mutate(client, "patch", NODE, {"ip": value})
                self.assertEqual(client.data[NODE]["ipAssignments"], [value])

    def test_network_address_is_rejected(self):
        client = FakeClient([member()])
        self.assert_error(400, "invalid_ip", lambda: mutate(client, "patch", NODE, {"ip": "192.0.2.0"}))

    def test_broadcast_and_outside_subnet_addresses_are_rejected(self):
        for value in ("192.0.2.255", "198.51.100.1"):
            with self.subTest(value=value):
                client = FakeClient([member()])
                self.assert_error(
                    400,
                    "invalid_ip",
                    lambda: mutate(client, "patch", NODE, {"ip": value}),
                )

    def test_malformed_ip_is_rejected(self):
        client = FakeClient([member()])
        self.assert_error(400, "invalid_ip", lambda: mutate(client, "patch", NODE, {"ip": "not-an-ip"}))

    def test_controller_assigned_ip_cannot_be_taken(self):
        client = FakeClient([
            member(),
            member(PROTECTED, authorized=True, ips=("192.0.2.87",)),
        ])
        self.assert_error(409, "ip_conflict", lambda: mutate(client, "patch", NODE, {"ip": "192.0.2.87"}))

    def test_null_ip_clears_assignment(self):
        client = FakeClient([member(ips=("192.0.2.20",))])
        mutate(client, "patch", NODE, {"ip": None})
        self.assertEqual(client.data[NODE]["ipAssignments"], [])

    def test_name_is_trimmed(self):
        client = FakeClient([member()])
        mutate(client, "patch", NODE, {"name": "  laptop  "})
        self.assertEqual(client.data[NODE]["name"], "laptop")

    def test_name_control_character_is_rejected(self):
        client = FakeClient([member()])
        self.assert_error(400, "invalid_name", lambda: mutate(client, "patch", NODE, {"name": "bad\nname"}))

    def test_name_over_64_utf8_bytes_is_rejected(self):
        client = FakeClient([member()])
        self.assert_error(400, "invalid_name", lambda: mutate(client, "patch", NODE, {"name": "界" * 22}))

    def test_audit_output_redacts_body_and_tokens(self):
        client = FakeClient([member()])
        with self.assertLogs("zt_auth_api.audit", level="INFO") as captured:
            mutate(client, "patch", NODE, {"name": "private-name"}, request_id="request-1")
        audit = "\n".join(captured.output)
        self.assertIn("request-1", audit)
        self.assertIn(NODE, audit)
        self.assertNotIn("private-name", audit)
        self.assertNotIn("bearer-secret", audit)
        self.assertNotIn("controller-secret", audit)


if __name__ == "__main__":
    unittest.main()
