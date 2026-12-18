"""Persisted member Audit events, observed through the HTTP API."""

from __future__ import annotations

import json
import os
import pathlib
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

from fake_zerotier_service import NWID, FakeZeroTierService, member
from test_http_api import BEARER, SOURCE, RunningApi, api

NODE = "aaaaaaaaaa"
OTHER = "bbbbbbbbbb"
PROTECTED = "deadbeef00"
OTHER_NWID = "deadbeef00facade"
OTHER_NETWORK_NODE = "cccccccccc"
DAY_MS = 86_400_000


class Clock:
    """A settable wall clock, in seconds like time.time."""

    def __init__(self, now_ms: int):
        self.now_ms = now_ms

    def __call__(self) -> float:
        return self.now_ms / 1000


def controller(now_ms: int) -> FakeZeroTierService:
    return FakeZeroTierService(
        members=[
            member(NODE, authorized=False, creation_time=now_ms - 10_000),
            member(OTHER, authorized=True, ips=("192.0.2.30",), creation_time=now_ms - 15_000),
            member(PROTECTED, authorized=True, ips=("192.0.2.87",), creation_time=now_ms - 20_000),
        ],
        peers=[
            {
                "address": NODE,
                "latency": 9,
                "paths": [
                    {
                        "lastReceive": now_ms - 1_000,
                        "address": "198.51.100.8/9993",
                        "active": True,
                        "expired": False,
                        "preferred": True,
                    }
                ],
            }
        ],
    )


class AuditTestCase(unittest.TestCase):
    def setUp(self):
        self.clock = Clock(int(time.time() * 1000))
        self.fake = controller(self.clock.now_ms).start()
        self.api = self.start_api()

    def tearDown(self):
        self.api.close()
        self.fake.stop()

    def start_api(self, **cfg):
        return RunningApi(self.fake, clock=self.clock, **cfg)

    def restart_api(self, **cfg):
        self.api.close()
        self.api = self.start_api(**cfg)

    def headers(self, nwid=NWID, **extra):
        return {"Authorization": f"Bearer {BEARER}", "X-ZT-Network-ID": nwid, **extra}

    def mutate(self, method, path, body=None, nwid=NWID, request_id=None):
        extra = {"X-Request-ID": request_id} if request_id else {}
        status, _, response = self.api.request(
            method, path, body=body, headers=self.headers(nwid, **extra)
        )
        return status, response

    def audit(self, query="", nwid=NWID):
        status, headers, body = self.api.request(
            "GET", f"/v1/audit{query}", headers=self.headers(nwid)
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(headers["X-ZT-Network-ID"], nwid)
        return body

    def event_types(self, query="", nwid=NWID):
        return [event["type"] for event in self.audit(query, nwid)["events"]]


class AuditRecordingTests(AuditTestCase):
    def test_successful_approval_is_recorded_as_an_audit_event(self):
        status, _ = self.mutate(
            "POST",
            f"/v1/members/{NODE}/approve",
            {"name": "laptop", "ip": "192.0.2.40"},
            request_id="approve-1",
        )
        self.assertEqual(status, 200)

        body = self.audit()
        self.assertEqual(len(body["events"]), 1)
        event = body["events"][0]
        self.assertEqual(event["type"], "member.approved")
        self.assertEqual(event["nodeId"], NODE)
        self.assertEqual(event["changedFields"], ["authorized", "ipAssignments", "name"])
        self.assertEqual(event["requestId"], "approve-1")
        self.assertEqual(event["timestampMs"], self.clock.now_ms)
        self.assertIsNone(body["nextCursor"])

    def test_every_member_operation_is_recorded_newest_first(self):
        self.mutate("POST", f"/v1/members/{NODE}/approve", {})
        self.mutate("PATCH", f"/v1/members/{NODE}", {"name": "renamed"})
        self.mutate("PATCH", f"/v1/members/{NODE}", {"ip": "192.0.2.41"})
        self.mutate("POST", f"/v1/members/{NODE}/deauthorize", {})
        self.mutate("DELETE", f"/v1/members/{NODE}")
        self.fake.members_of(NWID)[NODE] = member(NODE, authorized=False)
        self.mutate("POST", f"/v1/members/{NODE}/reject", {})

        events = self.audit()["events"]
        self.assertEqual(
            [(event["type"], event["changedFields"]) for event in events],
            [
                ("member.rejected", ["authorized", "deleted"]),
                ("member.deleted", ["deleted"]),
                ("member.deauthorized", ["authorized"]),
                ("member.updated", ["ipAssignments"]),
                ("member.updated", ["name"]),
                ("member.approved", ["authorized"]),
            ],
        )

    def test_no_op_and_failed_mutations_are_not_recorded(self):
        self.mutate("POST", f"/v1/members/{OTHER}/approve", {})
        self.mutate("DELETE", "/v1/members/eeeeeeeeee")
        status, _ = self.mutate("DELETE", f"/v1/members/{PROTECTED}")
        self.assertEqual(status, 403)
        status, _ = self.mutate("PATCH", f"/v1/members/{OTHER}", {"ip": "203.0.113.5"})
        self.assertEqual(status, 400)

        self.assertEqual(self.audit()["events"], [])

    def test_events_hold_no_physical_ip_names_addresses_or_secrets(self):
        self.api.request("GET", "/v1/members", headers=self.headers())
        self.mutate(
            "POST",
            f"/v1/members/{NODE}/approve",
            {"name": "secret-laptop-name", "ip": "192.0.2.40"},
        )

        raw = json.dumps(self.audit())
        for forbidden in ("198.51.100.8", "secret-laptop-name", "192.0.2.40", BEARER):
            self.assertNotIn(forbidden, raw)

    def test_stdout_audit_log_is_kept(self):
        with self.assertLogs("zt_auth_api.audit", level="INFO") as captured:
            self.mutate("POST", f"/v1/members/{NODE}/approve", {})
        line = json.loads(captured.records[-1].getMessage())
        self.assertEqual(line["event"], "member_mutation")
        self.assertEqual(line["outcome"], "success")

    def test_deleting_a_member_keeps_its_history(self):
        self.mutate("POST", f"/v1/members/{NODE}/approve", {})
        self.mutate("DELETE", f"/v1/members/{NODE}")

        self.assertEqual(
            self.event_types(f"?nodeId={NODE}"), ["member.deleted", "member.approved"]
        )


class AuditQueryTests(AuditTestCase):
    def setUp(self):
        super().setUp()
        self.start_ms = self.clock.now_ms
        # One event per simulated hour: approve, rename, deauthorize OTHER, delete.
        for method, path, body in (
            ("POST", f"/v1/members/{NODE}/approve", {}),
            ("PATCH", f"/v1/members/{NODE}", {"name": "laptop"}),
            ("POST", f"/v1/members/{OTHER}/deauthorize", {}),
            ("DELETE", f"/v1/members/{NODE}", None),
        ):
            status, _ = self.mutate(method, path, body)
            self.assertEqual(status, 200)
            self.clock.now_ms += 3_600_000

    def test_filters_by_type(self):
        self.assertEqual(
            self.event_types("?type=member.deleted,member.approved"),
            ["member.deleted", "member.approved"],
        )

    def test_filters_by_time_range_with_inclusive_since_and_exclusive_until(self):
        since = self.start_ms + 3_600_000
        until = self.start_ms + 3 * 3_600_000
        self.assertEqual(
            self.event_types(f"?since={since}&until={until}"),
            ["member.deauthorized", "member.updated"],
        )

    def test_filters_by_member(self):
        body = self.audit(f"?nodeId={OTHER}")
        self.assertEqual([event["nodeId"] for event in body["events"]], [OTHER])

    def test_pages_with_a_stable_cursor(self):
        first = self.audit("?limit=3")
        self.assertEqual(
            [event["type"] for event in first["events"]],
            ["member.deleted", "member.deauthorized", "member.updated"],
        )
        self.assertIsInstance(first["nextCursor"], str)

        # A new event arriving between pages must not shift the next page.
        self.mutate("POST", f"/v1/members/{OTHER}/approve", {})
        second = self.audit(f"?limit=3&cursor={first['nextCursor']}")
        self.assertEqual([event["type"] for event in second["events"]], ["member.approved"])
        self.assertEqual(second["events"][0]["nodeId"], NODE)
        self.assertIsNone(second["nextCursor"])

    def test_invalid_queries_are_rejected(self):
        for query in (
            "?type=member.renamed",
            "?type=",
            "?since=yesterday",
            "?limit=0",
            "?limit=201",
            f"?nodeId={NODE.upper()}",
            "?cursor=-1",
            "?limit=1&limit=2",
            "?token=x",
        ):
            with self.subTest(query=query):
                status, _, body = self.api.request(
                    "GET", f"/v1/audit{query}", headers=self.headers()
                )
                self.assertEqual(status, 400)
                self.assertEqual(body["error"]["code"], "invalid_query")

    def test_audit_route_requires_bearer_and_is_read_only(self):
        status, _, _ = self.api.request("GET", "/v1/audit")
        self.assertEqual(status, 401)
        status, _, body = self.api.request(
            "POST", "/v1/audit", body={}, headers=self.headers()
        )
        self.assertEqual(status, 405)
        status, _, body = self.api.request(
            "GET", "/v1/audit", headers=self.headers("aaaaaaaaaaaaaaaa")
        )
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "network_id_mismatch")

    def test_query_strings_stay_forbidden_on_other_routes(self):
        status, _, body = self.api.request(
            "GET", "/v1/members?type=member.deleted", headers=self.headers()
        )
        self.assertEqual(status, 404)


class AuditCapabilityTests(AuditTestCase):
    def test_network_discovery_declares_the_audit_capability(self):
        status, _, body = self.api.request("GET", "/v1/network", headers=self.headers())
        self.assertEqual(status, 200)
        self.assertIn("audit", body["capabilities"])


class AuditRetentionTests(AuditTestCase):
    def test_keeps_at_most_the_newest_events_per_network(self):
        self.restart_api(audit_max_events=3)
        for name in ("one", "two", "three", "four", "five"):
            self.mutate("PATCH", f"/v1/members/{OTHER}", {"name": name})
            self.clock.now_ms += 1

        events = self.audit()["events"]
        self.assertEqual(len(events), 3)
        self.assertEqual(events[-1]["timestampMs"], self.clock.now_ms - 3)

    def test_drops_events_older_than_180_days(self):
        self.mutate("POST", f"/v1/members/{NODE}/approve", {})
        self.clock.now_ms += 179 * DAY_MS
        self.mutate("PATCH", f"/v1/members/{NODE}", {"name": "kept"})
        self.assertEqual(self.event_types(), ["member.updated", "member.approved"])

        self.clock.now_ms += 2 * DAY_MS
        self.assertEqual(self.event_types(), ["member.updated"])


class MultiNetworkAuditTests(AuditTestCase):
    def setUp(self):
        self.clock = Clock(int(time.time() * 1000))
        self.fake = controller(self.clock.now_ms)
        self.fake.networks[NWID]["config"].update(
            routes=[{"target": "192.0.2.0/24", "via": None}]
        )
        self.fake.add_network(
            OTHER_NWID,
            members=[member(OTHER_NETWORK_NODE, authorized=False)],
            controller_config={"routes": [{"target": "198.51.100.0/24", "via": None}]},
        )
        self.fake.start()
        self.api = self.start_api(nwid=None, network_scope="all")

    def test_each_network_sees_only_its_own_events(self):
        self.mutate("POST", f"/v1/members/{NODE}/approve", {}, nwid=NWID)
        self.mutate(
            "POST", f"/v1/members/{OTHER_NETWORK_NODE}/approve", {}, nwid=OTHER_NWID
        )

        self.assertEqual(
            [event["nodeId"] for event in self.audit(nwid=NWID)["events"]], [NODE]
        )
        self.assertEqual(
            [event["nodeId"] for event in self.audit(nwid=OTHER_NWID)["events"]],
            [OTHER_NETWORK_NODE],
        )

    def test_retention_is_counted_per_network(self):
        self.restart_api(nwid=None, network_scope="all", audit_max_events=1)
        self.mutate("POST", f"/v1/members/{NODE}/approve", {}, nwid=NWID)
        self.mutate(
            "POST", f"/v1/members/{OTHER_NETWORK_NODE}/approve", {}, nwid=OTHER_NWID
        )
        self.mutate(
            "PATCH", f"/v1/members/{OTHER_NETWORK_NODE}", {"name": "x"}, nwid=OTHER_NWID
        )

        self.assertEqual(self.event_types(nwid=NWID), ["member.approved"])
        self.assertEqual(self.event_types(nwid=OTHER_NWID), ["member.updated"])


class StateDatabaseTests(AuditTestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.clock = Clock(int(time.time() * 1000))
        self.fake = controller(self.clock.now_ms).start()
        self.api = self.start_api(state_dir=self.directory.name)

    @property
    def database(self):
        return pathlib.Path(self.directory.name) / "state.sqlite3"

    def test_events_survive_a_restart(self):
        self.mutate("POST", f"/v1/members/{NODE}/approve", {})
        self.restart_api(state_dir=self.directory.name)

        self.assertEqual(self.event_types(), ["member.approved"])

    def test_first_start_migrates_an_empty_database(self):
        self.api.close()
        self.database.unlink()
        sqlite3.connect(self.database).close()
        self.api = self.start_api(state_dir=self.directory.name)

        self.mutate("POST", f"/v1/members/{NODE}/approve", {})
        self.assertEqual(self.event_types(), ["member.approved"])
        with sqlite3.connect(self.database) as connection:
            version = connection.execute("PRAGMA user_version").fetchone()[0]
        self.assertEqual(version, len(api.STATE_MIGRATIONS))

    def test_refuses_to_start_on_a_newer_schema(self):
        self.api.close()
        with sqlite3.connect(self.database) as connection:
            connection.execute("PRAGMA user_version = 99")
        connection.close()

        with self.assertRaisesRegex(RuntimeError, "schema version 99 is newer"):
            self.start_api(state_dir=self.directory.name)
        self.api = self.start_api()

    def test_check_config_refuses_a_newer_schema_with_a_clear_error(self):
        self.api.close()
        with sqlite3.connect(self.database) as connection:
            connection.execute("PRAGMA user_version = 99")
        connection.close()
        self.api = self.start_api()
        secrets = pathlib.Path(self.directory.name)
        (secrets / "api-token").write_text("a" * 64)
        (secrets / "zt-token").write_text("controller-token")

        result = subprocess.run(
            [sys.executable, str(SOURCE), "--check-config"],
            env={
                "PATH": os.environ.get("PATH", ""),
                "NWID": NWID,
                "API_TOKEN_FILE": str(secrets / "api-token"),
                "ZT_TOKEN_FILE": str(secrets / "zt-token"),
                "STATE_DIR": self.directory.name,
            },
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("schema version 99 is newer", result.stderr)
        self.assertNotIn("Traceback", result.stderr)


class StateConfigTests(unittest.TestCase):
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

    def test_state_dir_defaults_to_the_systemd_state_directory(self):
        self.assertEqual(self.load().state_dir, "/var/lib/zt-auth-api")
        self.assertEqual(self.load(STATE_DIR="/data").state_dir, "/data")

    def test_relative_state_dir_is_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "STATE_DIR must be an absolute"):
            self.load(STATE_DIR="state")


if __name__ == "__main__":
    unittest.main()
