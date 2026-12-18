"""Notification channel kinds: what each accepts, stores and shows."""

from __future__ import annotations

import json
import unittest

from test_http_api import api

TOKEN = "123456789:" + "A" * 35
HMAC_KEY = "example-signing-key-0123456789"


def blank(kind: str) -> dict:
    return {"type": kind, "settings": {}, "secrets": {}}


def transport(allow_private: bool = False) -> "api.WebhookTransport":
    return api.WebhookTransport(allow_private, lambda host: [], 5)


class ChannelKindTestCase(unittest.TestCase):
    def assert_invalid(self, code: str, fn) -> None:
        with self.assertRaises(api.ApiError) as caught:
            fn()
        self.assertEqual((caught.exception.status, caught.exception.code), (400, code))


class WebhookKindTests(ChannelKindTestCase):
    def setUp(self):
        self.kind = api.WebhookKind(transport(), clock=lambda: 1_700_000_000)

    def parse(self, raw, channel=None, *, creating=True) -> dict:
        channel = channel or blank("webhook")
        self.kind.parse(raw, channel, creating=creating)
        return channel

    def test_a_public_https_url_and_key_are_stored_as_secrets(self):
        channel = self.parse({"url": "https://hooks.example.com/x", "hmacKey": HMAC_KEY})
        self.assertEqual(
            channel["secrets"], {"url": "https://hooks.example.com/x", "hmacKey": HMAC_KEY}
        )
        self.assertEqual(channel["settings"], {})

    def test_a_new_webhook_needs_a_url(self):
        self.assert_invalid("invalid_webhook_url", lambda: self.parse({}))

    def test_only_url_and_key_are_accepted(self):
        self.assert_invalid("invalid_channel", lambda: self.parse({"url": "https://a.example", "x": 1}))
        self.assert_invalid("invalid_channel", lambda: self.parse("https://a.example"))

    def test_private_and_non_http_targets_are_refused(self):
        self.assert_invalid("target_not_allowed", lambda: self.parse({"url": "https://10.0.0.1/x"}))
        self.assert_invalid("target_not_allowed", lambda: self.parse({"url": "http://hooks.example.com"}))
        self.assert_invalid("invalid_webhook_url", lambda: self.parse({"url": "ftp://hooks.example.com"}))

    def test_a_private_target_is_allowed_when_configured(self):
        kind = api.WebhookKind(transport(allow_private=True), clock=lambda: 0)
        channel = blank("webhook")
        kind.parse({"url": "http://10.0.0.1/x"}, channel, creating=True)
        self.assertEqual(channel["secrets"]["url"], "http://10.0.0.1/x")

    def test_an_update_keeps_the_url_and_null_clears_the_key(self):
        channel = self.parse({"url": "https://hooks.example.com/x", "hmacKey": HMAC_KEY})
        self.parse({"hmacKey": None}, channel, creating=False)
        self.assertEqual(channel["secrets"], {"url": "https://hooks.example.com/x"})

    def test_a_short_or_non_printable_key_is_refused(self):
        self.assert_invalid("invalid_channel", lambda: self.parse({"url": "https://a.example", "hmacKey": "short"}))
        self.assert_invalid(
            "invalid_channel",
            lambda: self.parse({"url": "https://a.example", "hmacKey": "k" * 15 + " x"}),
        )

    def test_the_summary_shows_only_the_origin_and_whether_a_key_is_set(self):
        channel = self.parse({"url": "https://hooks.example.com:8443/secret-path?t=1", "hmacKey": HMAC_KEY})
        summary = self.kind.summary(channel)
        self.assertEqual(
            summary, {"urlSummary": "https://hooks.example.com:8443/…", "hmacKeySet": True}
        )
        self.assertNotIn("secret-path", json.dumps(summary))
        self.assertFalse(self.kind.summary(self.parse({"url": "https://a.example"}))["hmacKeySet"])

    def test_the_kind_names_its_stored_fields(self):
        self.assertEqual(self.kind.name, "webhook")
        self.assertEqual(set(self.kind.secret_keys), {"url", "hmacKey"})
        self.assertEqual(tuple(self.kind.setting_keys), ())


class TelegramKindTests(ChannelKindTestCase):
    def setUp(self):
        self.kind = api.TelegramKind(transport(), "https://api.telegram.org")

    def parse(self, raw, channel=None, *, creating=True) -> dict:
        channel = channel or blank("telegram")
        self.kind.parse(raw, channel, creating=creating)
        return channel

    def test_the_token_is_a_secret_and_the_chat_a_setting(self):
        channel = self.parse({"botToken": TOKEN, "chatId": "-100123"})
        self.assertEqual(channel["secrets"], {"botToken": TOKEN})
        self.assertEqual(channel["settings"], {"chatId": "-100123"})

    def test_a_new_channel_needs_both_a_token_and_a_chat(self):
        self.assert_invalid("invalid_telegram_bot_token", lambda: self.parse({"chatId": "@example_chan"}))
        self.assert_invalid("invalid_telegram_chat_id", lambda: self.parse({"botToken": TOKEN}))

    def test_malformed_values_and_other_fields_are_refused(self):
        self.assert_invalid("invalid_telegram_bot_token", lambda: self.parse({"botToken": "abc", "chatId": "1"}))
        self.assert_invalid(
            "invalid_telegram_bot_token", lambda: self.parse({"botToken": f"{TOKEN}/../x", "chatId": "1"})
        )
        self.assert_invalid("invalid_telegram_chat_id", lambda: self.parse({"botToken": TOKEN, "chatId": "chat"}))
        self.assert_invalid("invalid_telegram_chat_id", lambda: self.parse({"botToken": TOKEN, "chatId": 12345}))
        self.assert_invalid("invalid_channel", lambda: self.parse({"botToken": TOKEN, "chatId": "1", "url": "x"}))
        self.assert_invalid("invalid_channel", lambda: self.parse(None))

    def test_an_update_may_change_only_the_chat(self):
        channel = self.parse({"botToken": TOKEN, "chatId": "1"})
        self.parse({"chatId": "@example_chan"}, channel, creating=False)
        self.assertEqual(channel["secrets"], {"botToken": TOKEN})
        self.assertEqual(channel["settings"], {"chatId": "@example_chan"})

    def test_the_summary_shows_the_chat_but_never_the_token(self):
        summary = self.kind.summary(self.parse({"botToken": TOKEN, "chatId": "-100123"}))
        self.assertEqual(summary, {"chatId": "-100123", "botTokenSet": True})
        self.assertNotIn(TOKEN, json.dumps(summary))

    def test_the_kind_names_its_stored_fields(self):
        self.assertEqual(self.kind.name, "telegram")
        self.assertEqual(tuple(self.kind.secret_keys), ("botToken",))
        self.assertEqual(tuple(self.kind.setting_keys), ("chatId",))


if __name__ == "__main__":
    unittest.main()
