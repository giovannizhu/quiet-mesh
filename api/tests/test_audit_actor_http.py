"""Who made each Audit event: the actor role the BFF states in X-Actor (ticket 19)."""

from __future__ import annotations

import pathlib
import sqlite3
import tempfile
import unittest

from fake_zerotier_service import NWID
from test_audit_http import NODE, AuditTestCase
from test_http_api import BEARER, api
from test_network_config_edit_http import EditTestCase
from test_notifications_http import NEWCOMER, NotificationTestCase


class MemberAndConfigActorTests(AuditTestCase):
    def mutate_as(self, actor, method, path, body=None):
        extra = {} if actor is None else {"X-Actor": actor}
        status, _, response = self.api.request(
            method, path, body=body, headers=self.headers(**extra)
        )
        self.assertEqual(status, 200, response)
        return response

    def test_member_events_record_the_stated_actor(self):
        self.mutate_as("owner", "POST", f"/v1/members/{NODE}/approve", {})
        self.mutate_as("admin", "PATCH", f"/v1/members/{NODE}", {"name": "renamed"})
        self.mutate_as("system", "POST", f"/v1/members/{NODE}/deauthorize", {})

        self.assertEqual(
            [(event["type"], event["actor"]) for event in self.audit()["events"]],
            [
                ("member.deauthorized", "system"),
                ("member.updated", "admin"),
                ("member.approved", "owner"),
            ],
        )

    def test_a_missing_or_unknown_actor_is_recorded_as_null_not_refused(self):
        self.mutate_as(None, "POST", f"/v1/members/{NODE}/approve", {})
        self.mutate_as("Owner", "PATCH", f"/v1/members/{NODE}", {"name": "one"})
        self.mutate_as("root", "PATCH", f"/v1/members/{NODE}", {"name": "two"})
        self.mutate_as("", "PATCH", f"/v1/members/{NODE}", {"name": "three"})

        self.assertEqual(
            [event["actor"] for event in self.audit()["events"]], [None, None, None, None]
        )


class ConfigActorTests(EditTestCase):
    def test_a_config_change_records_the_stated_actor(self):
        headers = {**self.headers(), "X-Actor": "owner"}
        body = {"expectedRevision": self.read()["revision"], "name": "renamed-lab"}
        status, _, response = self.api.request(
            "PATCH", "/v1/network/config", body=body, headers=headers
        )
        self.assertEqual(status, 200, response)

        event = self.audit("?type=config.updated")["events"][0]
        self.assertEqual(event["actor"], "owner")


class ChannelActorTests(NotificationTestCase):
    def call_as(self, actor, method, path, body=None):
        headers = {"Authorization": f"Bearer {BEARER}", "X-ZT-Network-ID": NWID}
        if actor is not None:
            headers["X-Actor"] = actor
        status, _, response = self.api.request(method, path, body=body, headers=headers)
        self.assertLess(status, 300, response)
        return response

    def test_channel_changes_record_the_stated_actor(self):
        created = self.call_as(
            "owner",
            "POST",
            "/v1/notifications/channels",
            {"type": "webhook", "name": "Ops", "locale": "en",
             "webhook": {"url": self.receiver.url()}},
        )["channel"]
        path = f"/v1/notifications/channels/{created['id']}"
        self.call_as("bogus", "PATCH", path, {"name": "Renamed"})
        self.call_as("owner", "DELETE", path)

        self.assertEqual(
            [(event["type"], event["actor"]) for event in self.audit()],
            [
                ("channel.deleted", "owner"),
                ("channel.updated", None),
                ("channel.created", "owner"),
            ],
        )

    def test_an_admin_purge_records_admin(self):
        self.create()
        self.call_as("admin", "DELETE", "/v1/notifications/channels")

        purged = [e for e in self.audit() if e["reason"] == "network_removed"]
        self.assertEqual([e["actor"] for e in purged], ["admin"])

    def test_a_claim_purge_records_the_owner(self):
        self.create()
        self.call_as(
            "owner", "DELETE", "/v1/notifications/channels", {"reason": "network_claimed"}
        )

        purged = [e for e in self.audit() if e["type"] == "channel.deleted"]
        self.assertEqual(
            [(e["reason"], e["actor"]) for e in purged], [("network_claimed", "owner")]
        )

    def test_a_failed_delivery_is_recorded_as_system(self):
        self.create()
        self.tick()
        self.receiver.status = 500
        self.join(NEWCOMER)
        self.tick()

        failures = [e for e in self.audit() if e["type"] == "channel.delivery_failed"]
        self.assertEqual([e["actor"] for e in failures], ["system"])


class ActorMigrationTests(unittest.TestCase):
    def test_events_written_before_the_actor_column_read_back_as_null(self):
        with tempfile.TemporaryDirectory() as directory:
            database = pathlib.Path(directory) / api.STATE_DB_NAME
            connection = sqlite3.connect(database)
            for statements in api.STATE_MIGRATIONS[:3]:
                for statement in statements:
                    connection.execute(statement)
            connection.execute("PRAGMA user_version = 3")
            connection.execute(
                """INSERT INTO audit_events
                    (network_id, timestamp_ms, type, node_id, changed_fields, request_id)
                    VALUES (?, 1, 'member.approved', ?, '["authorized"]', 'old-1')""",
                (NWID, NODE),
            )
            connection.commit()
            connection.close()

            store = api.StateStore(directory)
            try:
                events, _ = store.audit_events(NWID, 2)
            finally:
                store.close()

        self.assertEqual(len(events), 1)
        self.assertIsNone(events[0]["actor"])


if __name__ == "__main__":
    unittest.main()
