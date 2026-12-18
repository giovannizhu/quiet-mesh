"""Telegram Notification channels, through the HTTP API.

Messages go to a local stand-in for the Bot API on 127.0.0.1, injected as the
Telegram API base; no test ever contacts api.telegram.org. Webhook targets stay
limited to public HTTPS here, so these tests also show that the Telegram base
does not depend on that setting.
"""

from __future__ import annotations

import json
import logging
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from fake_zerotier_service import NWID
from test_http_api import RunningApi
from test_notifications_http import (
    MINUTE_MS,
    NEWCOMER,
    PHYSICAL_IP,
    NotificationTestCase,
)

BOT_TOKEN = "123456789:EXAMPLE-token_for-tests-0123456789ab"
OTHER_TOKEN = "987654321:ANOTHER-example_token-9876543210zz"
CHAT_ID = "-1001234567890"


class TelegramBotApi:
    """A local stand-in for the Telegram Bot API that records sendMessage calls."""

    def __init__(self):
        self.requests: list[dict] = []
        self.status = 200
        self.reply: dict = {"ok": True, "result": {"message_id": 1}}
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
                body = json.dumps(owner.reply).encode()
                self.send_response(owner.status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, _format, *args):
                pass

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    @property
    def base(self):
        return f"http://127.0.0.1:{self._server.server_address[1]}"

    def fail(self, status: int, description: str):
        self.status = status
        self.reply = {"ok": False, "error_code": status, "description": description}

    def stop(self):
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=2)

    def messages(self):
        with self._lock:
            return [json.loads(item["raw"]) for item in self.requests]


class TelegramTestCase(NotificationTestCase):
    allow_private = False

    def setUp(self):
        self.bot_api = TelegramBotApi()
        super().setUp()

    def tearDown(self):
        super().tearDown()
        self.bot_api.stop()

    def start_api(self, **cfg):
        cfg.setdefault("notify_allow_private_targets", self.allow_private)
        cfg.setdefault("public_url", "https://mesh.example.com")
        return RunningApi(
            self.fake,
            clock=self.clock,
            resolver=self.resolve,
            telegram_api_base=self.bot_api.base,
            **cfg,
        )

    def create_telegram(self, **fields):
        body = {
            "type": "telegram",
            "name": "Phone",
            "locale": "en",
            "telegram": {"botToken": BOT_TOKEN, "chatId": CHAT_ID},
            **fields,
        }
        status, response = self.call("POST", "/v1/notifications/channels", body)
        self.assertEqual(status, 201, response)
        return response["channel"]


class TelegramChannelTests(TelegramTestCase):
    def test_a_created_telegram_channel_is_listed_without_its_bot_token(self):
        created = self.create_telegram()

        listed = self.channels()
        self.assertEqual(listed, [created])
        channel = listed[0]
        self.assertEqual(channel["type"], "telegram")
        self.assertEqual(channel["name"], "Phone")
        self.assertEqual(channel["telegram"], {"chatId": CHAT_ID, "botTokenSet": True})
        self.assertNotIn("webhook", channel)
        self.assertNotIn(BOT_TOKEN.split(":")[1], json.dumps(listed))

    def test_replacing_the_token_and_chat_is_audited_without_the_token(self):
        channel = self.create_telegram()
        path = f"/v1/notifications/channels/{channel['id']}"
        status, body = self.call(
            "PATCH", path, {"telegram": {"botToken": OTHER_TOKEN, "chatId": "@example_alerts"}}
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(
            body["channel"]["telegram"], {"chatId": "@example_alerts", "botTokenSet": True}
        )
        # Renaming alone keeps the stored token and chat.
        status, body = self.call("PATCH", path, {"name": "Phone 2"})
        self.assertEqual(body["channel"]["telegram"]["chatId"], "@example_alerts")
        self.call("POST", f"{path}/test")
        self.assertEqual(self.bot_api.requests[0]["path"], f"/bot{OTHER_TOKEN}/sendMessage")
        self.assertEqual(self.bot_api.messages()[0]["chat_id"], "@example_alerts")

        events = self.audit()
        self.assertEqual(
            [(e["type"], e["changedFields"]) for e in events],
            [
                ("channel.updated", ["name"]),
                ("channel.updated", ["botToken", "chatId"]),
                ("channel.created", []),
            ],
        )
        raw = json.dumps(events) + json.dumps(self.channels())
        for token in (BOT_TOKEN, OTHER_TOKEN):
            self.assertNotIn(token.split(":")[1], raw)

    def test_invalid_telegram_channels_are_rejected(self):
        cases = [
            {"telegram": {"chatId": CHAT_ID}},
            {"telegram": {"botToken": f"{BOT_TOKEN}/../x", "chatId": CHAT_ID}},
            {"telegram": None},
            {"webhook": {"url": "https://hooks.example.com/hook"}},
        ]
        for fields in cases:
            body = {
                "type": "telegram",
                "name": "Phone",
                "locale": "en",
                "telegram": {"botToken": BOT_TOKEN, "chatId": CHAT_ID},
                **fields,
            }
            status, response = self.call("POST", "/v1/notifications/channels", body)
            self.assertEqual(status, 400, (fields, response))
            self.assertNotIn(BOT_TOKEN.split(":")[1], json.dumps(response))
        self.assertEqual(self.channels(), [])

        channel = self.create_telegram()
        path = f"/v1/notifications/channels/{channel['id']}"
        for patch in (
            {"webhook": {"url": "https://hooks.example.com/hook"}},
            {"telegram": {"botToken": "123:short"}},
            {"type": "webhook"},
        ):
            status, response = self.call("PATCH", path, patch)
            self.assertEqual(status, 400, (patch, response))
        self.assertEqual(self.channels(), [channel])

    def test_a_webhook_channel_takes_no_telegram_settings(self):
        status, response = self.call(
            "POST",
            "/v1/notifications/channels",
            {
                "type": "webhook",
                "name": "Ops",
                "locale": "en",
                "webhook": {"url": "https://hooks.example.com/hook"},
                "telegram": {"botToken": BOT_TOKEN, "chatId": CHAT_ID},
            },
        )
        self.assertEqual(status, 400, response)


class TelegramAlertTests(TelegramTestCase):
    def test_a_new_pending_member_is_sent_to_the_chat_with_sendmessage(self):
        self.create_telegram()
        self.tick()
        self.advance(MINUTE_MS)
        self.join(NEWCOMER)
        self.tick()
        self.tick()

        self.assertEqual(len(self.bot_api.requests), 1)
        request = self.bot_api.requests[0]
        self.assertEqual(request["path"], f"/bot{BOT_TOKEN}/sendMessage")
        self.assertTrue(request["headers"]["Content-Type"].startswith("application/json"))
        message = self.bot_api.messages()[0]
        self.assertEqual(message["chat_id"], CHAT_ID)
        self.assertNotIn("parse_mode", message)
        self.assertEqual(
            message["text"],
            "\n".join(
                [
                    "New member waiting for approval on example-lab",
                    f"Node ID: {NEWCOMER}",
                    "Client version: 1.14.2",
                    "First seen: "
                    + time.strftime(
                        "%Y-%m-%d %H:%M UTC", time.gmtime((self.clock.now_ms - 2_000) / 1000)
                    ),
                    f"Review: https://mesh.example.com/network/{NWID}",
                ]
            ),
        )
        self.assertNotIn(PHYSICAL_IP, request["raw"].decode())
        self.assertTrue(self.channels()[0]["lastResult"]["ok"])

    def test_the_message_follows_the_channel_locale(self):
        self.create_telegram(locale="zh")
        self.tick()
        self.join(NEWCOMER)
        self.tick()
        text = self.bot_api.messages()[0]["text"]
        self.assertTrue(text.startswith("example-lab 有新成员等待批准"))
        self.assertIn(f"前往审批：https://mesh.example.com/network/{NWID}", text)

    def test_a_test_message_reaches_the_chat(self):
        channel = self.create_telegram(enabled=False)
        status, body = self.call("POST", f"/v1/notifications/channels/{channel['id']}/test")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["result"], {"ok": True, "reason": None})
        self.assertEqual(
            self.bot_api.messages(),
            [
                {
                    "chat_id": CHAT_ID,
                    "text": "Quiet Mesh test message for example-lab: this channel works.",
                    "link_preview_options": {"is_disabled": True},
                }
            ],
        )


class CapturedLogs(logging.Handler):
    """Every log line the backend writes while installed."""

    def __init__(self):
        super().__init__(logging.DEBUG)
        self.lines: list[str] = []

    def emit(self, record):
        self.lines.append(record.getMessage())


class TelegramErrorTests(TelegramTestCase):
    def setUp(self):
        super().setUp()
        self.logs = CapturedLogs()
        logger = logging.getLogger("zt_auth_api")
        self.previous_level = logger.level
        logger.setLevel(logging.DEBUG)
        logger.addHandler(self.logs)

    def tearDown(self):
        logger = logging.getLogger("zt_auth_api")
        logger.removeHandler(self.logs)
        logger.setLevel(self.previous_level)
        super().tearDown()

    def test_bot_api_errors_are_reported_as_readable_reasons(self):
        channel = self.create_telegram()
        cases = [
            (401, "Unauthorized", "telegram_invalid_token"),
            (404, "Not Found", "telegram_invalid_token"),
            (400, "Bad Request: chat not found", "telegram_chat_not_found"),
            (403, "Forbidden: bot was blocked by the user", "telegram_forbidden"),
            (403, "Forbidden: bot is not a member of the channel chat", "telegram_forbidden"),
            (429, "Too Many Requests: retry after 7", "telegram_rate_limited"),
            (400, "Bad Request: message text is empty", "telegram_bad_request"),
            (502, "Bad Gateway", "http_status_502"),
        ]
        for status, description, reason in cases:
            self.bot_api.fail(status, description)
            _, body = self.call("POST", f"/v1/notifications/channels/{channel['id']}/test")
            self.assertEqual(body["result"], {"ok": False, "reason": reason}, description)
            self.assertEqual(self.channels()[0]["lastResult"]["reason"], reason)

    def test_a_failed_alert_is_audited_with_its_reason_and_never_the_token(self):
        channel = self.create_telegram()
        self.tick()
        self.bot_api.fail(400, "Bad Request: chat not found")
        self.join(NEWCOMER)
        self.tick()
        self.tick()
        self.assertEqual(len(self.bot_api.requests), 2)

        failures = [e for e in self.audit() if e["type"] == "channel.delivery_failed"]
        self.assertEqual(
            [(e["channelId"], e["nodeId"], e["reason"]) for e in failures],
            [(channel["id"], NEWCOMER, "telegram_chat_not_found")],
        )
        secret = BOT_TOKEN.split(":")[1]
        self.assertNotIn(secret, json.dumps(self.audit()))
        self.assertNotIn(secret, json.dumps(self.channels()))
        self.assertTrue(self.logs.lines)
        self.assertFalse([line for line in self.logs.lines if secret in line])

    def test_an_unreachable_bot_api_is_a_connection_failure(self):
        channel = self.create_telegram()
        self.bot_api.stop()
        _, body = self.call("POST", f"/v1/notifications/channels/{channel['id']}/test")
        self.assertEqual(body["result"], {"ok": False, "reason": "connection_failed"})
        self.bot_api = TelegramBotApi()


if __name__ == "__main__":
    unittest.main()
