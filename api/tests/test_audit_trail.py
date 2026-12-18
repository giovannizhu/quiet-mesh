"""AuditTrail: the stdout audit line and durable Audit event of every write."""

from __future__ import annotations

import json
import unittest

from fake_zerotier_service import NWID
from test_http_api import api

NODE = "aaaaaaaaaa"
NOW_MS = 1_700_000_000_000
CHANNEL = "0123456789abcdef"


def scope(nwid: str = NWID) -> "api.NetworkScope":
    return api.NetworkScope(nwid, None, None)


class AuditTrailTestCase(unittest.TestCase):
    multi_network = False

    def setUp(self):
        self.store = api.StateStore(None)
        self.addCleanup(self.store.close)
        self.trail = api.AuditTrail(
            self.store, lambda: NOW_MS, multi_network=self.multi_network
        )
        self.change = api.Change(scope(), "req-1", "operator-test", "owner")

    def lines(self, logs) -> list[dict]:
        return [json.loads(record.getMessage()) for record in logs.records]

    def events(self) -> list[dict]:
        return self.store.audit_events(NWID, NOW_MS)[0]


class ChangeTests(unittest.TestCase):
    def test_an_unknown_caller_and_actor_are_normalised(self):
        change = api.Change(scope(), "req-1", "somebody", "root")
        self.assertEqual(change.caller, "pages-backend")
        self.assertIsNone(change.actor)

    def test_known_caller_and_actor_are_kept(self):
        change = api.Change(scope(), "req-1", "operator-test", "admin")
        self.assertEqual((change.caller, change.actor), ("operator-test", "admin"))

    def test_caller_and_actor_default_to_the_bff_and_unknown(self):
        change = api.Change(scope(), "req-1")
        self.assertEqual((change.caller, change.actor), ("pages-backend", None))


class MemberWriteTests(AuditTrailTestCase):
    def test_a_successful_change_logs_one_line_and_records_one_event(self):
        with self.assertLogs("zt_auth_api.audit", "INFO") as logs:
            with self.trail.write(self.change, "patch", NODE) as changed:
                changed.extend(["name", "ipAssignments"])

        self.assertEqual(
            self.lines(logs),
            [
                {
                    "timestampMs": NOW_MS,
                    "event": "member_mutation",
                    "requestId": "req-1",
                    "caller": "operator-test",
                    "action": "patch",
                    "nodeId": NODE,
                    "outcome": "success",
                    "httpStatus": 200,
                    "changedFields": ["ipAssignments", "name"],
                }
            ],
        )
        [event] = self.events()
        self.assertEqual(
            (event["type"], event["nodeId"], event["changedFields"], event["requestId"], event["actor"]),
            ("member.updated", NODE, ["ipAssignments", "name"], "req-1", "owner"),
        )

    def test_a_write_that_changed_nothing_logs_without_fields_and_records_nothing(self):
        with self.assertLogs("zt_auth_api.audit", "INFO") as logs:
            with self.trail.write(self.change, "approve", NODE):
                pass

        [line] = self.lines(logs)
        self.assertEqual(line["outcome"], "success")
        self.assertNotIn("changedFields", line)
        self.assertEqual(self.events(), [])


class OutcomeTests(AuditTrailTestCase):
    def failed_line(self, error) -> dict:
        with self.assertLogs("zt_auth_api.audit", "INFO") as logs:
            with self.assertRaises(type(error)):
                with self.trail.write(self.change, "delete", NODE) as changed:
                    changed.append("deleted")
                    raise error
        [line] = self.lines(logs)
        self.assertEqual(self.events(), [])
        return line

    def test_a_refused_request_is_denied(self):
        line = self.failed_line(api.ApiError(403, "protected_member", "no"))
        self.assertEqual(
            (line["outcome"], line["httpStatus"], line["code"]),
            ("denied", 403, "protected_member"),
        )
        self.assertNotIn("changedFields", line)

    def test_a_server_side_api_error_is_an_error(self):
        line = self.failed_line(api.ApiError(503, "managed_subnet_unavailable", "no"))
        self.assertEqual((line["outcome"], line["httpStatus"]), ("error", 503))

    def test_a_controller_failure_is_an_error_whatever_its_status(self):
        line = self.failed_line(api.UpstreamError(404, "member_gone", "no"))
        self.assertEqual(
            (line["outcome"], line["httpStatus"], line["code"]), ("error", 404, "member_gone")
        )

    def test_an_unexpected_exception_passes_through_unlogged(self):
        with self.assertNoLogs("zt_auth_api.audit", "INFO"):
            with self.assertRaises(KeyError):
                with self.trail.write(self.change, "delete", NODE):
                    raise KeyError("bug")


class ConfigWriteTests(AuditTrailTestCase):
    def test_a_config_line_lists_changed_fields_even_when_none_changed(self):
        with self.assertLogs("zt_auth_api.audit", "INFO") as logs:
            with self.trail.write(self.change, "config"):
                pass

        self.assertEqual(
            self.lines(logs),
            [
                {
                    "timestampMs": NOW_MS,
                    "event": "network_config_mutation",
                    "requestId": "req-1",
                    "caller": "operator-test",
                    "outcome": "success",
                    "httpStatus": 200,
                    "changedFields": [],
                }
            ],
        )
        self.assertEqual(self.events(), [])

    def test_a_config_change_records_a_config_event_without_a_node(self):
        with self.assertLogs("zt_auth_api.audit", "INFO"):
            with self.trail.write(self.change, "config") as changed:
                changed.append("mtu")
        [event] = self.events()
        self.assertEqual((event["type"], event["nodeId"]), ("config.updated", None))


class MultiNetworkTests(AuditTrailTestCase):
    multi_network = True

    def test_lines_name_the_network_when_serving_several(self):
        with self.assertLogs("zt_auth_api.audit", "INFO") as logs:
            with self.trail.write(self.change, "config"):
                pass
            with self.trail.write(self.change, "approve", NODE):
                pass
        self.assertEqual([line["networkId"] for line in self.lines(logs)], [NWID, NWID])


class RecordTests(AuditTrailTestCase):
    def test_a_channel_event_logs_its_notify_line_and_is_recorded(self):
        with self.assertLogs("zt_auth_api.notify", "INFO") as logs:
            self.trail.record(
                self.change, "channel.deleted", channel_id=CHANNEL, reason="network_removed"
            )

        self.assertEqual(
            self.lines(logs),
            [
                {
                    "event": "channel.deleted",
                    "networkId": NWID,
                    "channelId": CHANNEL,
                    "nodeId": None,
                    "reason": "network_removed",
                    "requestId": "req-1",
                }
            ],
        )
        [event] = self.events()
        self.assertEqual(
            (event["type"], event["channelId"], event["reason"], event["actor"]),
            ("channel.deleted", CHANNEL, "network_removed", "owner"),
        )


class StoreFaultTests(AuditTrailTestCase):
    def setUp(self):
        super().setUp()
        self.store.close()

    def test_a_store_fault_never_fails_a_member_write(self):
        with self.assertLogs("zt_auth_api", "INFO") as logs:
            with self.trail.write(self.change, "approve", NODE) as changed:
                changed.append("authorized")

        messages = [record.getMessage() for record in logs.records]
        self.assertIn("audit_store_failure requestId=req-1", messages)
        self.assertTrue(any('"outcome":"success"' in message for message in messages))

    def test_a_store_fault_never_fails_a_channel_event(self):
        with self.assertLogs("zt_auth_api.notify", "INFO") as logs:
            self.trail.record(self.change, "channel.created", channel_id=CHANNEL)

        messages = [record.getMessage() for record in logs.records]
        self.assertEqual(messages[-1], "audit_store_failure requestId=req-1")


if __name__ == "__main__":
    unittest.main()
