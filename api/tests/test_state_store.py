"""StateStore transactions: each write applies whole or not at all."""

from __future__ import annotations

import pathlib
import sqlite3
import tempfile
import unittest
from unittest import mock

from fake_zerotier_service import NWID
from test_http_api import api

OTHER_NWID = "deadbeef00facade"


def channel(channel_id: str, network_id: str = NWID) -> dict:
    return {
        "id": channel_id,
        "network_id": network_id,
        "type": "webhook",
        "name": "Ops chat",
        "enabled": True,
        "locale": "en",
        "settings": {},
        "secrets": {"url": "https://hooks.example.com/x"},
        "created_ms": 1,
        "updated_ms": 1,
    }


class MigrationTransactionTests(unittest.TestCase):
    def test_a_failing_migration_leaves_the_database_at_the_previous_version(self):
        with tempfile.TemporaryDirectory() as directory:
            broken = api.STATE_MIGRATIONS + (
                ("CREATE TABLE half_applied (id INTEGER)", "NOT VALID SQL"),
            )
            with mock.patch.object(api, "STATE_MIGRATIONS", broken):
                with self.assertRaises(sqlite3.Error):
                    api.StateStore(directory)

            connection = sqlite3.connect(pathlib.Path(directory) / api.STATE_DB_NAME)
            try:
                version = connection.execute("PRAGMA user_version").fetchone()[0]
                tables = {
                    row[0]
                    for row in connection.execute(
                        "SELECT name FROM sqlite_master WHERE type = 'table'"
                    )
                }
            finally:
                connection.close()
            self.assertEqual(version, len(api.STATE_MIGRATIONS))
            self.assertNotIn("half_applied", tables)

            api.StateStore(directory).close()


class ChannelLimitTests(unittest.TestCase):
    def setUp(self):
        self.store = api.StateStore(None)
        self.addCleanup(self.store.close)

    def test_a_channel_over_the_limit_is_refused_and_the_store_keeps_working(self):
        self.assertTrue(self.store.insert_channel(channel("a" * 16), limit=1))
        self.assertFalse(self.store.insert_channel(channel("b" * 16), limit=1))

        self.assertTrue(self.store.insert_channel(channel("c" * 16, OTHER_NWID), limit=1))
        self.assertEqual([c["id"] for c in self.store.channels(NWID)], ["a" * 16])
        self.assertEqual([c["id"] for c in self.store.channels(OTHER_NWID)], ["c" * 16])


class AlertCooldownTransactionTests(unittest.TestCase):
    def setUp(self):
        self.store = api.StateStore(None)
        self.addCleanup(self.store.close)

    def test_an_alert_inside_the_cooldown_is_not_reopened_and_the_store_keeps_working(self):
        self.assertTrue(self.store.open_alert(NWID, "a" * 10, 1_000, 500, 900, None))
        self.assertFalse(self.store.open_alert(NWID, "a" * 10, 1_200, 500, 900, None))
        self.assertTrue(self.store.open_alert(NWID, "b" * 10, 1_200, 500, 900, "1.14.2"))

        self.assertEqual(
            [(a["node_id"], a["alerted_ms"], a["open"]) for a in self.store.alerts(NWID)],
            [("a" * 10, 1_000, True), ("b" * 10, 1_200, True)],
        )


if __name__ == "__main__":
    unittest.main()
