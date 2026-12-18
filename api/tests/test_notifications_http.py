"""Notification channels and new Pending member alerts, through the HTTP API.

Outgoing webhooks go to a local stub receiver on 127.0.0.1, so these tests run
with private targets allowed unless a test is about that very guard. The poller
is driven by a manual tick against an injected clock.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from fake_zerotier_service import NWID, FakeZeroTierService, member
from test_audit_http import Clock
from test_http_api import BEARER, RunningApi

NODE = "aaaaaaaaaa"
NEWCOMER = "bbbbbbbbbb"
LATECOMER = "cccccccccc"
PROTECTED = "deadbeef00"
OTHER_NWID = "deadbeef00facade"
PHYSICAL_IP = "198.51.100.8"
MINUTE_MS = 60_000
HMAC_KEY = "example-signing-key-0123456789"


class _AnyId:
    def __eq__(self, other):
        return isinstance(other, str) and bool(other)


ANY_ID = _AnyId()


class WebhookReceiver:
    """A local HTTP endpoint that records what Quiet Mesh posts to it."""

    def __init__(self):
        self.requests: list[dict] = []
        self.status = 200
        self.redirect_to: str | None = None
        # Called once, after the first request is recorded and before it is answered.
        self.on_request = None
        self._lock = threading.Lock()
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0") or "0")
                raw = self.rfile.read(length)
                with owner._lock:
                    owner.requests.append(
                        {"path": self.path, "headers": dict(self.headers.items()), "raw": raw}
                    )
                hook, owner.on_request = owner.on_request, None
                if hook is not None:
                    hook()
                if owner.redirect_to:
                    self.send_response(302)
                    self.send_header("Location", owner.redirect_to)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                body = b"ok"
                self.send_response(owner.status)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            do_GET = do_POST

            def log_message(self, _format, *args):
                pass

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def url(self, path="/hook/example-secret-path"):
        return f"http://127.0.0.1:{self._server.server_address[1]}{path}"

    def stop(self):
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=2)

    def bodies(self):
        with self._lock:
            return [json.loads(item["raw"]) for item in self.requests]


def pending_peer(node: str, now_ms: int) -> dict:
    return {
        "address": node,
        "latency": 9,
        "versionMajor": 1,
        "versionMinor": 14,
        "versionRev": 2,
        "paths": [
            {
                "lastReceive": now_ms - 1_000,
                "address": f"{PHYSICAL_IP}/9993",
                "active": True,
                "expired": False,
                "preferred": True,
            }
        ],
    }


class NotificationTestCase(unittest.TestCase):
    allow_private = True

    def setUp(self):
        self.clock = Clock(int(time.time() * 1000))
        self.fake = FakeZeroTierService(
            members=[
                member(NODE, authorized=False, creation_time=self.clock.now_ms - 50_000),
                member(PROTECTED, authorized=True, ips=("192.0.2.87",)),
            ],
            controller_config={"name": "example-lab"},
        ).start()
        self.receiver = WebhookReceiver()
        self.resolved: dict[str, list[str]] = {}
        self.api = self.start_api()

    def tearDown(self):
        self.api.close()
        self.receiver.stop()
        self.fake.stop()

    def start_api(self, **cfg):
        cfg.setdefault("notify_allow_private_targets", self.allow_private)
        cfg.setdefault("public_url", "https://mesh.example.com")
        return RunningApi(self.fake, clock=self.clock, resolver=self.resolve, **cfg)

    def resolve(self, host: str) -> list[str]:
        return self.resolved.get(host, ["127.0.0.1"] if host == "localhost" else [])

    def call(self, method, path, body=None, nwid=NWID):
        status, _, response = self.api.request(
            method,
            path,
            body=body,
            headers={"Authorization": f"Bearer {BEARER}", "X-ZT-Network-ID": nwid},
        )
        return status, response

    def create(self, nwid=NWID, **fields):
        body = {
            "type": "webhook",
            "name": "Ops chat",
            "locale": "en",
            "webhook": {"url": self.receiver.url()},
            **fields,
        }
        status, response = self.call("POST", "/v1/notifications/channels", body, nwid)
        self.assertEqual(status, 201, response)
        return response["channel"]

    def channels(self, nwid=NWID):
        status, response = self.call("GET", "/v1/notifications/channels", nwid=nwid)
        self.assertEqual(status, 200, response)
        return response["channels"]

    def audit(self, nwid=NWID):
        status, response = self.call("GET", "/v1/audit", nwid=nwid)
        self.assertEqual(status, 200, response)
        return response["events"]

    def tick(self):
        self.api.service.poller.tick()

    def advance(self, ms):
        self.clock.now_ms += ms

    def join(self, node, nwid=NWID):
        """A new Member asks to join: a Pending member with a live Peer."""
        self.fake.members_of(nwid)[node] = member(
            node, authorized=False, creation_time=self.clock.now_ms - 2_000
        )
        self.fake.peers.append(pending_peer(node, self.clock.now_ms))


class ChannelTests(NotificationTestCase):
    def test_a_created_webhook_channel_is_listed_without_its_secrets(self):
        created = self.create(webhook={"url": self.receiver.url(), "hmacKey": HMAC_KEY})

        listed = self.channels()
        self.assertEqual(listed, [created])
        channel = listed[0]
        self.assertEqual(channel["type"], "webhook")
        self.assertEqual(channel["name"], "Ops chat")
        self.assertEqual(channel["locale"], "en")
        self.assertTrue(channel["enabled"])
        self.assertTrue(channel["webhook"]["hmacKeySet"])
        self.assertEqual(
            channel["webhook"]["urlSummary"],
            f"http://127.0.0.1:{self.receiver.url().split(':')[2].split('/')[0]}/…",
        )
        raw = json.dumps(listed)
        self.assertNotIn("example-secret-path", raw)
        self.assertNotIn(HMAC_KEY, raw)

    def test_network_discovery_declares_notifications(self):
        status, body = self.call("GET", "/v1/network")
        self.assertEqual(status, 200, body)
        self.assertIn("notifications", body["capabilities"])


class ChannelManagementTests(NotificationTestCase):
    def test_channel_changes_are_audited_without_secrets(self):
        channel = self.create(webhook={"url": self.receiver.url(), "hmacKey": HMAC_KEY})
        status, body = self.call(
            "PATCH",
            f"/v1/notifications/channels/{channel['id']}",
            {"name": "Renamed", "webhook": {"hmacKey": None}},
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["channel"]["name"], "Renamed")
        self.assertFalse(body["channel"]["webhook"]["hmacKeySet"])
        # An update that changes nothing records nothing.
        self.call("PATCH", f"/v1/notifications/channels/{channel['id']}", {"name": "Renamed"})
        status, body = self.call("DELETE", f"/v1/notifications/channels/{channel['id']}")
        self.assertEqual(status, 200, body)
        self.assertEqual(self.channels(), [])

        events = self.audit()
        self.assertEqual(
            [(e["type"], e["channelId"], e["nodeId"], e["changedFields"]) for e in events],
            [
                ("channel.deleted", channel["id"], None, []),
                ("channel.updated", channel["id"], None, ["hmacKey", "name"]),
                ("channel.created", channel["id"], None, []),
            ],
        )
        raw = json.dumps(events)
        self.assertNotIn(HMAC_KEY, raw)
        self.assertNotIn("example-secret-path", raw)

    def test_replacing_the_url_keeps_it_write_only(self):
        channel = self.create()
        status, body = self.call(
            "PATCH",
            f"/v1/notifications/channels/{channel['id']}",
            {"webhook": {"url": self.receiver.url("/hook/another-secret")}},
        )
        self.assertEqual(status, 200, body)
        self.assertNotIn("another-secret", json.dumps(self.channels()))
        self.assertEqual(self.audit()[0]["changedFields"], ["url"])

    def test_channels_are_scoped_to_their_network(self):
        self.fake.add_network(OTHER_NWID, members=[])
        self.api.close()
        self.api = self.start_api(nwid=None, subnet=None, network_scope="all")
        channel = self.create()

        self.assertEqual(self.channels(OTHER_NWID), [])
        for method, path in (
            ("PATCH", f"/v1/notifications/channels/{channel['id']}"),
            ("DELETE", f"/v1/notifications/channels/{channel['id']}"),
            ("POST", f"/v1/notifications/channels/{channel['id']}/test"),
        ):
            status, body = self.call(
                method, path, {"name": "x"} if method == "PATCH" else None, OTHER_NWID
            )
            self.assertEqual((status, body["error"]["code"]), (404, "channel_not_found"))
        self.assertEqual(len(self.channels()), 1)

    def test_invalid_channels_are_rejected(self):
        cases = [
            {"type": "carrier-pigeon"},
            {"surprise": True},
            {"name": ""},
            {"locale": "fr"},
            {"enabled": "yes"},
            {"webhook": {"url": "ftp://hooks.example.com/x"}},
        ]
        for fields in cases:
            body = {
                "type": "webhook",
                "name": "Ops chat",
                "locale": "en",
                "webhook": {"url": self.receiver.url()},
                **fields,
            }
            status, response = self.call("POST", "/v1/notifications/channels", body)
            self.assertEqual(status, 400, (fields, response))
        self.assertEqual(self.channels(), [])


class PurgeTests(NotificationTestCase):
    """The Registry deleted this Network: every channel of it goes, audited."""

    def purge(self, nwid=NWID):
        status, body = self.call("DELETE", "/v1/notifications/channels", nwid=nwid)
        self.assertEqual(status, 200, body)
        return body

    def test_purging_removes_every_channel_of_the_network_and_audits_each(self):
        first = self.create(name="Ops chat")
        second = self.create(name="Pager", enabled=False)

        body = self.purge()

        self.assertEqual(body["purged"], 2)
        self.assertEqual(sorted(body["channelIds"]), sorted([first["id"], second["id"]]))
        self.assertEqual(self.channels(), [])
        deleted = [e for e in self.audit() if e["type"] == "channel.deleted"]
        self.assertEqual(
            sorted((e["channelId"], e["reason"]) for e in deleted),
            sorted([(first["id"], "network_removed"), (second["id"], "network_removed")]),
        )


    def test_purging_leaves_other_networks_alone_and_is_idempotent(self):
        self.fake.add_network(OTHER_NWID, members=[])
        self.api.close()
        self.api = self.start_api(nwid=None, subnet=None, network_scope="all")
        self.create()
        kept = self.create(nwid=OTHER_NWID)

        self.assertEqual(self.purge()["purged"], 1)
        before = self.audit()
        self.assertEqual(self.purge(), {"purged": 0, "channelIds": [], "requestId": ANY_ID})
        self.assertEqual(self.audit(), before)
        self.assertEqual(self.channels(OTHER_NWID), [kept])

    def test_a_purged_network_sends_no_more_alerts(self):
        self.create()
        self.tick()
        self.receiver.status = 500
        self.join(NEWCOMER)
        self.tick()  # Delivery failed: the alert stays open for a retry.
        self.receiver.status = 200

        self.purge()
        self.tick()
        self.join(LATECOMER)
        self.tick()
        self.assertEqual(len(self.receiver.requests), 1)

    def test_channels_added_after_a_purge_start_from_a_fresh_baseline(self):
        self.create()
        self.tick()
        self.purge()
        self.join(NEWCOMER)
        self.tick()

        self.create()
        self.tick()  # NEWCOMER was already pending: recorded, not announced.
        self.join(LATECOMER)
        self.tick()
        self.assertEqual([b["event"]["nodeId"] for b in self.receiver.bodies()], [LATECOMER])

    def test_a_poll_in_flight_does_not_deliver_to_channels_purged_meanwhile(self):
        self.create(name="First")
        self.create(name="Second")
        self.tick()
        self.receiver.on_request = lambda: self.purge()
        self.join(NEWCOMER)
        self.tick()
        self.assertEqual(len(self.receiver.requests), 1)
        self.assertNotIn(
            "channel.delivery_failed", [e["type"] for e in self.audit()]
        )

    def test_a_purge_for_a_claim_records_that_reason(self):
        first = self.create(name="Ops chat")

        status, body = self.call(
            "DELETE", "/v1/notifications/channels", {"reason": "network_claimed"}
        )

        self.assertEqual((status, body["purged"]), (200, 1))
        deleted = [e for e in self.audit() if e["type"] == "channel.deleted"]
        self.assertEqual(
            [(e["channelId"], e["reason"]) for e in deleted],
            [(first["id"], "network_claimed")],
        )

    def test_a_purge_may_name_the_removal_reason_explicitly(self):
        self.create()

        status, _ = self.call(
            "DELETE", "/v1/notifications/channels", {"reason": "network_removed"}
        )

        self.assertEqual(status, 200)
        deleted = [e for e in self.audit() if e["type"] == "channel.deleted"]
        self.assertEqual([e["reason"] for e in deleted], ["network_removed"])

    def test_a_purge_accepts_only_the_two_known_reasons_and_no_other_field(self):
        self.create()
        cases = [
            ({"reason": "member_left"}, "invalid_reason"),
            ({"reason": None}, "invalid_reason"),
            ({"reason": ""}, "invalid_reason"),
            ({"all": True}, "unknown_field"),
            ({"reason": "network_claimed", "all": True}, "unknown_field"),
        ]
        for request_body, code in cases:
            status, body = self.call("DELETE", "/v1/notifications/channels", request_body)
            self.assertEqual((status, body["error"]["code"]), (400, code), request_body)
        self.assertEqual(len(self.channels()), 1)
        self.assertEqual(len(self.channels()), 1)

class AlertTests(NotificationTestCase):
    def test_a_new_pending_member_is_announced_once_with_its_details(self):
        self.create()
        self.tick()
        self.assertEqual(self.receiver.requests, [])

        self.advance(MINUTE_MS)
        self.join(NEWCOMER)
        self.tick()
        self.tick()

        bodies = self.receiver.bodies()
        self.assertEqual(len(bodies), 1)
        message = bodies[0]
        self.assertEqual(message["text"], message["content"])
        self.assertIn("example-lab", message["text"])
        self.assertIn(NEWCOMER, message["text"])
        self.assertIn("1.14.2", message["text"])
        self.assertIn(f"https://mesh.example.com/network/{NWID}", message["text"])
        event = message["event"]
        self.assertEqual(event["type"], "member.pending")
        self.assertEqual(event["nodeId"], NEWCOMER)
        self.assertEqual(event["networkName"], "example-lab")
        self.assertEqual(event["clientVersion"], "1.14.2")
        self.assertEqual(event["firstSeenMs"], self.clock.now_ms - 2_000)
        self.assertEqual(event["url"], f"https://mesh.example.com/network/{NWID}")
        self.assertNotIn(PHYSICAL_IP, self.receiver.requests[0]["raw"].decode())

    def test_disabled_channels_are_not_used_and_re_enabling_starts_a_fresh_baseline(self):
        channel = self.create(enabled=False)
        self.tick()
        self.join(NEWCOMER)
        self.tick()
        self.assertEqual(self.receiver.requests, [])

        self.call("PATCH", f"/v1/notifications/channels/{channel['id']}", {"enabled": True})
        self.tick()
        self.assertEqual(self.receiver.requests, [])

    def test_the_message_follows_the_channel_locale(self):
        self.create(locale="zh")
        self.tick()
        self.join(NEWCOMER)
        self.tick()
        text = self.receiver.bodies()[0]["text"]
        self.assertIn("有新成员等待批准", text)
        self.assertIn("前往审批", text)

    def test_without_public_url_the_message_has_no_link(self):
        self.api.close()
        self.api = self.start_api(public_url=None)
        self.create()
        self.tick()
        self.join(NEWCOMER)
        self.tick()
        message = self.receiver.bodies()[0]
        self.assertNotIn("http", message["text"])
        self.assertIsNone(message["event"]["url"])

    def test_a_configured_hmac_key_signs_the_request(self):
        self.create(webhook={"url": self.receiver.url(), "hmacKey": HMAC_KEY})
        self.tick()
        self.join(NEWCOMER)
        self.tick()

        request = self.receiver.requests[0]
        timestamp = request["headers"]["X-Quiet-Mesh-Timestamp"]
        self.assertEqual(int(timestamp), self.clock.now_ms // 1000)
        expected = hmac.new(
            HMAC_KEY.encode(), timestamp.encode() + b"." + request["raw"], hashlib.sha256
        ).hexdigest()
        self.assertEqual(request["headers"]["X-Quiet-Mesh-Signature"], f"sha256={expected}")

    def test_an_unsigned_channel_sends_no_signature(self):
        self.create()
        self.tick()
        self.join(NEWCOMER)
        self.tick()
        self.assertNotIn("X-Quiet-Mesh-Signature", self.receiver.requests[0]["headers"])

    def test_a_failed_delivery_is_audited_once_and_retried_on_the_next_poll(self):
        channel = self.create()
        self.tick()
        self.receiver.status = 500
        self.join(NEWCOMER)
        self.tick()
        self.tick()
        self.assertEqual(len(self.receiver.requests), 2)

        failures = [e for e in self.audit() if e["type"] == "channel.delivery_failed"]
        self.assertEqual(len(failures), 1)
        self.assertEqual(failures[0]["channelId"], channel["id"])
        self.assertEqual(failures[0]["nodeId"], NEWCOMER)
        self.assertEqual(failures[0]["reason"], "http_status_500")
        self.assertNotIn("example-secret-path", json.dumps(self.audit()))
        self.assertEqual(self.channels()[0]["lastResult"]["reason"], "http_status_500")

        self.receiver.status = 204
        self.tick()
        self.tick()
        self.assertEqual(len(self.receiver.requests), 3)
        self.assertTrue(self.channels()[0]["lastResult"]["ok"])

    def test_alerts_survive_a_restart_without_repeating(self):
        import tempfile

        with tempfile.TemporaryDirectory() as directory:
            self.api.close()
            self.api = self.start_api(state_dir=directory)
            self.create()
            self.tick()
            self.join(NEWCOMER)
            self.tick()
            self.api.close()
            self.api = self.start_api(state_dir=directory)
            self.tick()
            self.join(LATECOMER)
            self.tick()
            self.assertEqual(
                [b["event"]["nodeId"] for b in self.receiver.bodies()], [NEWCOMER, LATECOMER]
            )
            self.api.close()
            self.api = self.start_api()


class TestMessageTests(NotificationTestCase):
    def test_a_test_message_reports_success(self):
        channel = self.create(locale="en")
        status, body = self.call("POST", f"/v1/notifications/channels/{channel['id']}/test")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["result"], {"ok": True, "reason": None})
        message = self.receiver.bodies()[0]
        self.assertEqual(message["event"]["type"], "test")
        self.assertIn("example-lab", message["content"])

    def test_a_redirect_is_a_failure_and_is_not_followed(self):
        target = WebhookReceiver()
        try:
            self.receiver.redirect_to = target.url("/elsewhere")
            channel = self.create()
            status, body = self.call(
                "POST", f"/v1/notifications/channels/{channel['id']}/test"
            )
            self.assertEqual(status, 200, body)
            self.assertEqual(body["result"], {"ok": False, "reason": "redirect_rejected"})
            self.assertEqual(target.requests, [])
        finally:
            target.stop()


class PrivateTargetTests(NotificationTestCase):
    allow_private = False

    def test_private_and_plain_http_targets_are_rejected_by_default(self):
        for url in (
            self.receiver.url(),
            "https://127.0.0.1/hook",
            "https://10.0.0.8/hook",
            "https://[::1]/hook",
            "https://[::ffff:192.168.1.2]/hook",
            "https://localhost/hook",
            "http://hooks.example.com/hook",
        ):
            status, body = self.call(
                "POST",
                "/v1/notifications/channels",
                {"type": "webhook", "name": "x", "locale": "en", "webhook": {"url": url}},
            )
            self.assertEqual((status, body["error"]["code"]), (400, "target_not_allowed"), url)

    def test_a_public_name_that_resolves_to_a_private_address_is_not_contacted(self):
        self.resolved["hooks.example.com"] = ["203.0.113.5", "127.0.0.1"]
        status, body = self.call(
            "POST",
            "/v1/notifications/channels",
            {
                "type": "webhook",
                "name": "x",
                "locale": "en",
                "webhook": {"url": "https://hooks.example.com/hook"},
            },
        )
        self.assertEqual(status, 201, body)
        status, body = self.call(
            "POST", f"/v1/notifications/channels/{body['channel']['id']}/test"
        )
        self.assertEqual(body["result"], {"ok": False, "reason": "target_not_allowed"})
        self.assertEqual(self.receiver.requests, [])


if __name__ == "__main__":
    unittest.main()
