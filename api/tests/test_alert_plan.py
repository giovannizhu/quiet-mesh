"""plan_alerts: the new Pending member alert rules, without I/O."""

from __future__ import annotations

import unittest

from test_http_api import api

NWID = "deadbeef00c0ffee"
CONTROLLER = "deadbeef00"
NODE = "aaaaaaaaaa"
NEWCOMER = "bbbbbbbbbb"
LATECOMER = "cccccccccc"
NOW = 1_700_000_000_000
COOLDOWN = 3_600_000
FIRST = "0000000000000001"
SECOND = "0000000000000002"


def view(node, *, authorized=False, controller=False, created=NOW - 2_000, version="1.14.2"):
    return {
        "nodeId": node,
        "authorized": authorized,
        "controller": controller,
        "creationTime": created,
        "clientVersion": version,
    }


def snapshot(*views, now=NOW):
    return api.NetworkSnapshot(NWID, now, "ok", tuple(views))


def channel(channel_id=FIRST, created=NOW - 60_000):
    return {"id": channel_id, "created_ms": created}


def alert(node, alerted, *, open_=True, delivered=(), failed=(), first_seen=None):
    return {
        "node_id": node,
        "alerted_ms": alerted,
        "first_seen_ms": alerted if first_seen is None else first_seen,
        "client_version": None,
        "open": open_,
        "delivered": set(delivered),
        "failed": set(failed),
    }


def plan(previous, members, alerts=(), channels=(channel(),), now=NOW):
    return api.plan_alerts(
        previous, snapshot(*members, now=now), list(alerts), list(channels), now, COOLDOWN
    )


def delivered_to(result):
    return [
        (delivery.alert["node_id"], [c["id"] for c in delivery.channels])
        for delivery in result.deliveries
    ]


class WatchTests(unittest.TestCase):
    def test_without_enabled_channels_the_network_is_not_watched(self):
        result = plan({NODE}, [view(NODE), view(NEWCOMER)], channels=())
        self.assertIsNone(result.watch)
        self.assertEqual((result.opened, result.closed, result.deliveries), ((), (), ()))

    def test_every_member_seen_is_watched(self):
        result = plan(set(), [view(NODE), view(CONTROLLER, authorized=True, controller=True)])
        self.assertEqual(result.watch, {NODE, CONTROLLER})


class OpenTests(unittest.TestCase):
    def test_the_first_watched_poll_only_records_a_baseline(self):
        result = plan(None, [view(NODE), view(NEWCOMER)])
        self.assertEqual((result.opened, result.deliveries), ((), ()))

    def test_a_new_pending_member_opens_an_alert_and_is_delivered(self):
        result = plan({NODE}, [view(NODE), view(NEWCOMER, created=NOW - 5_000)])
        [opened] = result.opened
        self.assertEqual(
            (opened["node_id"], opened["alerted_ms"], opened["first_seen_ms"], opened["client_version"]),
            (NEWCOMER, NOW, NOW - 5_000, "1.14.2"),
        )
        self.assertEqual(delivered_to(result), [(NEWCOMER, [FIRST])])

    def test_a_missing_creation_time_is_first_seen_now(self):
        for created in (None, 0, "yesterday"):
            with self.subTest(created=created):
                [opened] = plan(set(), [view(NEWCOMER, created=created)]).opened
                self.assertEqual(opened["first_seen_ms"], NOW)

    def test_authorized_members_and_the_controller_are_not_pending(self):
        result = plan(
            set(),
            [view(NODE, authorized=True), view(CONTROLLER, authorized=False, controller=True)],
        )
        self.assertEqual(result.opened, ())

    def test_members_seen_at_the_previous_poll_are_not_new(self):
        self.assertEqual(plan({NEWCOMER}, [view(NEWCOMER)]).opened, ())

    def test_a_node_alerted_within_the_cooldown_is_not_alerted_again(self):
        earlier = alert(NEWCOMER, NOW - COOLDOWN + 1, open_=False)
        result = plan(set(), [view(NEWCOMER)], alerts=[earlier])
        self.assertEqual((result.opened, result.deliveries), ((), ()))

    def test_after_the_cooldown_the_same_node_is_alerted_afresh(self):
        earlier = alert(NEWCOMER, NOW - COOLDOWN, open_=True, delivered={FIRST})
        result = plan(set(), [view(NEWCOMER)], alerts=[earlier])
        [opened] = result.opened
        self.assertEqual((opened["alerted_ms"], opened["delivered"]), (NOW, set()))
        self.assertEqual(delivered_to(result), [(NEWCOMER, [FIRST])])
        self.assertEqual(result.closed, ())


class DeliveryTests(unittest.TestCase):
    def test_an_open_alert_is_retried_only_on_channels_that_have_not_accepted_it(self):
        open_alert = alert(NEWCOMER, NOW - 60_000, delivered={FIRST}, failed={SECOND})
        result = plan(
            {NEWCOMER},
            [view(NEWCOMER)],
            alerts=[open_alert],
            channels=[channel(FIRST, NOW - 120_000), channel(SECOND, NOW - 120_000)],
        )
        self.assertEqual(delivered_to(result), [(NEWCOMER, [SECOND])])
        self.assertIs(result.deliveries[0].alert, open_alert)

    def test_a_channel_created_after_the_alert_does_not_get_it(self):
        open_alert = alert(NEWCOMER, NOW - 60_000, delivered={FIRST})
        result = plan(
            {NEWCOMER},
            [view(NEWCOMER)],
            alerts=[open_alert],
            channels=[channel(FIRST, NOW - 120_000), channel(SECOND, NOW - 60_000 + 1)],
        )
        self.assertEqual(result.deliveries, ())
        self.assertEqual([a["node_id"] for a in result.closed], [NEWCOMER])

    def test_a_channel_created_in_the_same_millisecond_does_get_it(self):
        open_alert = alert(NEWCOMER, NOW - 60_000)
        result = plan(
            {NEWCOMER}, [view(NEWCOMER)], alerts=[open_alert], channels=[channel(FIRST, NOW - 60_000)]
        )
        self.assertEqual(delivered_to(result), [(NEWCOMER, [FIRST])])

    def test_alerts_are_delivered_oldest_first(self):
        result = plan(
            {NODE, NEWCOMER},
            [view(NODE), view(NEWCOMER), view(LATECOMER)],
            alerts=[alert(NEWCOMER, NOW - 1_000), alert(NODE, NOW - 2_000)],
            channels=[channel(created=NOW - 120_000)],
        )
        self.assertEqual(
            [node for node, _ in delivered_to(result)], [NODE, NEWCOMER, LATECOMER]
        )


class CloseTests(unittest.TestCase):
    def test_an_alert_closes_once_its_member_is_no_longer_pending(self):
        approved = alert(NEWCOMER, NOW - 60_000)
        gone = alert(LATECOMER, NOW - 60_000)
        result = plan(
            {NEWCOMER, LATECOMER},
            [view(NEWCOMER, authorized=True)],
            alerts=[approved, gone],
        )
        self.assertEqual([a["node_id"] for a in result.closed], [NEWCOMER, LATECOMER])
        self.assertEqual(result.deliveries, ())

    def test_an_alert_closes_when_the_cooldown_has_passed(self):
        result = plan({NEWCOMER}, [view(NEWCOMER)], alerts=[alert(NEWCOMER, NOW - COOLDOWN)])
        self.assertEqual([a["node_id"] for a in result.closed], [NEWCOMER])

    def test_an_alert_every_channel_accepted_closes(self):
        result = plan(
            {NEWCOMER}, [view(NEWCOMER)], alerts=[alert(NEWCOMER, NOW - 60_000, delivered={FIRST})]
        )
        self.assertEqual([a["node_id"] for a in result.closed], [NEWCOMER])

    def test_closed_alerts_are_not_reconsidered(self):
        result = plan({NEWCOMER}, [view(NEWCOMER)], alerts=[alert(NEWCOMER, NOW - 60_000, open_=False)])
        self.assertEqual((result.closed, result.deliveries), ((), ()))


class AlertBookTests(unittest.TestCase):
    """The plan applied to a real StateStore, across polls."""

    def setUp(self):
        self.store = api.StateStore(None)
        self.addCleanup(self.store.close)
        self.book = api.AlertBook(self.store, COOLDOWN)
        self.channels = [channel(created=NOW - 120_000)]

    def poll(self, now, *members, channels=None):
        deliveries = self.book.plan(
            snapshot(*members, now=now), self.channels if channels is None else channels
        )
        for delivery in deliveries:
            delivery.alert["delivered"].update(c["id"] for c in delivery.channels)
            self.book.settle(NWID, delivery)
        return [d.alert["node_id"] for d in deliveries]

    def test_a_device_rejoining_within_the_cooldown_is_announced_only_after_it(self):
        self.assertEqual(self.poll(NOW, view(NODE)), [])
        self.assertEqual(self.poll(NOW + 1, view(NODE), view(NEWCOMER)), [NEWCOMER])
        self.assertEqual(self.poll(NOW + 2, view(NODE)), [])
        self.assertEqual(self.poll(NOW + 600_000, view(NODE), view(NEWCOMER)), [])
        self.assertEqual(self.poll(NOW + 600_001, view(NODE)), [])
        self.assertEqual(
            self.poll(NOW + 1 + COOLDOWN, view(NODE), view(NEWCOMER)), [NEWCOMER]
        )
        [stored] = self.store.alerts(NWID)
        self.assertEqual((stored["alerted_ms"], stored["open"]), (NOW + 1 + COOLDOWN, False))

    def test_an_undelivered_alert_stays_open_for_the_next_poll(self):
        self.poll(NOW, view(NODE))
        deliveries = self.book.plan(snapshot(view(NODE), view(NEWCOMER), now=NOW + 1), self.channels)
        self.book.settle(NWID, deliveries[0])
        self.assertEqual(self.poll(NOW + 2, view(NODE), view(NEWCOMER)), [NEWCOMER])
        self.assertEqual(self.poll(NOW + 3, view(NODE), view(NEWCOMER)), [])

    def test_without_channels_the_network_is_unwatched_and_starts_a_fresh_baseline(self):
        self.poll(NOW, view(NODE))
        self.assertEqual(self.poll(NOW + 1, view(NODE), view(NEWCOMER), channels=[]), [])
        self.assertIsNone(self.store.watched_members(NWID))
        self.assertEqual(self.poll(NOW + 2, view(NODE), view(NEWCOMER)), [])


if __name__ == "__main__":
    unittest.main()
