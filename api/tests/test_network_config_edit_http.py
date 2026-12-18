"""Editing the Network config, observed through the HTTP API."""

from __future__ import annotations

import copy
import json
import unittest

from fake_zerotier_service import NWID, FakeZeroTierService, member
from test_network_config_http import CONTROLLER_CONFIG, OTHER_NWID, NetworkConfigTestCase


class EditTestCase(NetworkConfigTestCase):
    def patch(self, body, nwid=NWID, request_id=None):
        headers = self.headers(nwid)
        if request_id:
            headers["X-Request-ID"] = request_id
        status, _, response = self.api.request(
            "PATCH", "/v1/network/config", body=body, headers=headers
        )
        return status, response

    def edit(self, nwid=NWID, **changes):
        """PATCH ``changes`` against the revision just read."""
        return self.patch({"expectedRevision": self.read(nwid)["revision"], **changes}, nwid)

    def controller(self, nwid=NWID):
        return self.fake.networks[nwid]["config"]

    def audit(self, query="", nwid=NWID):
        status, _, body = self.api.request("GET", f"/v1/audit{query}", headers=self.headers(nwid))
        self.assertEqual(status, 200, body)
        return body


class SaveTests(EditTestCase):
    def test_saving_a_new_name_updates_the_controller_and_returns_the_new_snapshot(self):
        before = self.read()
        status, body = self.edit(name="renamed-lab")
        self.assertEqual(status, 200, body)
        self.assertEqual(self.controller()["name"], "renamed-lab")
        self.assertEqual(body["config"]["name"], "renamed-lab")
        self.assertEqual(body["networkId"], NWID)
        self.assertNotEqual(body["revision"], before["revision"])
        self.assertEqual(body["revision"], self.read()["revision"])
        self.assertEqual(body["changedFields"], ["name"])


class EditableFieldTests(EditTestCase):
    CHANGES = {
        "name": "  renamed-lab  ",
        "mtu": 1400,
        "multicastLimit": 64,
        "enableBroadcast": False,
        "v4AssignMode": {"zt": False},
        "v6AssignMode": {"zt": True, "6plane": False, "rfc4193": False},
        "routes": [
            {"target": "192.0.2.0/24", "via": None},
            {"target": "203.0.113.0/24", "via": "192.0.2.20"},
            {"target": "2001:db8::/64", "via": None},
        ],
        "ipAssignmentPools": [
            {"ipRangeStart": "192.0.2.10", "ipRangeEnd": "192.0.2.200"},
            {"ipRangeStart": "2001:db8::1", "ipRangeEnd": "2001:db8::ffff"},
        ],
        "dns": {"domain": "corp.example.com", "servers": ["192.0.2.1", "2001:db8::53"]},
    }

    def test_every_editable_field_is_written_and_read_back(self):
        status, body = self.edit(**self.CHANGES)
        self.assertEqual(status, 200, body)
        expected = {**self.CHANGES, "name": "renamed-lab"}
        for field, value in expected.items():
            self.assertEqual(body["config"][field], value, field)
        self.assertEqual(body["changedFields"], sorted(self.CHANGES))
        self.assertEqual(self.read()["config"], body["config"])
        # Read-only fields are never sent to the Controller.
        self.assertEqual(len(self.fake.config_writes), 1)
        self.assertEqual(set(self.fake.config_writes[0]), set(self.CHANGES))

    def test_only_the_fields_that_differ_are_sent(self):
        status, body = self.edit(name="example-lab", mtu=1400)
        self.assertEqual(status, 200, body)
        self.assertEqual(body["changedFields"], ["mtu"])
        self.assertEqual(self.fake.config_writes, [{"mtu": 1400}])

    def test_clearing_dns_is_sent_as_an_empty_domain_and_no_servers(self):
        status, body = self.edit(dns=None)
        self.assertEqual(status, 200, body)
        self.assertIsNone(body["config"]["dns"])
        self.assertEqual(self.fake.config_writes, [{"dns": {"domain": "", "servers": []}}])

    def test_malformed_values_are_rejected_with_the_field_located(self):
        cases = [
            ("name", 7, None),
            ("name", "x" * 128, None),
            ("name", "bad\u0001name", None),
            ("mtu", 1279, None),
            ("mtu", 10001, None),
            ("mtu", "1400", None),
            ("multicastLimit", -1, None),
            ("multicastLimit", True, None),
            ("enableBroadcast", "yes", None),
            ("v4AssignMode", {"zt": "true"}, None),
            ("v4AssignMode", {"zt": True, "extra": True}, None),
            ("v6AssignMode", {"zt": True}, None),
            ("routes", {"target": "192.0.2.0/24"}, None),
            ("routes", [{"target": "192.0.2.0/24", "via": None}, {"target": "192.0.2.1/24", "via": None}], 1),
            ("routes", [{"target": "not-a-cidr", "via": None}], 0),
            ("routes", [{"target": "192.0.2.0/24", "via": "not-an-ip"}], 0),
            ("routes", [{"target": "192.0.2.0/24", "via": None},
                        {"target": "203.0.113.0/24", "via": "2001:db8::1"}], 1),
            ("routes", [{"target": "192.0.2.0/24", "via": None, "metric": 1}], 0),
            ("routes", [{"target": "192.0.2.0/24", "via": None}] * 2, 1),
            ("routes", [{"target": f"10.{i}.0.0/16", "via": None} for i in range(65)], None),
            ("ipAssignmentPools", [{"ipRangeStart": "192.0.2.9", "ipRangeEnd": "192.0.2.1"}], 0),
            ("ipAssignmentPools", [{"ipRangeStart": "192.0.2.1", "ipRangeEnd": "2001:db8::1"}], 0),
            ("ipAssignmentPools", [{"ipRangeStart": "192.0.2.1"}], 0),
            ("ipAssignmentPools", [{"ipRangeStart": "192.0.2.1", "ipRangeEnd": "192.0.2.2"}] * 33, None),
            ("dns", [], None),
            ("dns", {"domain": "lab.example.com", "servers": ["not-an-ip"]}, None),
            ("dns", {"domain": "bad domain", "servers": ["192.0.2.53"]}, None),
            ("dns", {"domain": "lab.example.com", "servers": ["192.0.2.53"] * 5}, None),
            ("dns", {"domain": "lab.example.com"}, None),
        ]
        for field, value, index in cases:
            with self.subTest(field=field, value=value):
                status, body = self.edit(**{field: value})
                self.assertEqual(status, 400, body)
                self.assertEqual(body["error"]["code"], "invalid_config_field")
                self.assertEqual(body["error"]["field"], field)
                self.assertEqual(body["error"].get("index"), index)
        self.assertEqual(self.fake.config_writes, [])


MANAGED_ROUTE = {"target": "192.0.2.0/24", "via": None}
GATEWAY_ROUTE = {"target": "198.51.100.0/24", "via": "192.0.2.10"}
LOCAL_ROUTE = {"target": "203.0.113.0/24", "via": None}


class SafetyRuleTests(EditTestCase):
    def setUp(self):
        super().setUp()
        self.fake.members.update({
            # An authorized Member numbered behind the gateway route, one inside the
            # managed subnet, and a pending Member that does not count.
            "aaaaaaaaaa": member("aaaaaaaaaa", authorized=True, ips=("198.51.100.5",)),
            "bbbbbbbbbb": member("bbbbbbbbbb", authorized=True, ips=("192.0.2.30",)),
            "cccccccccc": member("cccccccccc", authorized=False, ips=("203.0.113.9",)),
        })

    def assert_rejected(self, status, body, code, field):
        self.assertEqual(status, 422, body)
        self.assertEqual(body["error"]["code"], code)
        self.assertEqual(body["error"]["field"], field)
        self.assertEqual(self.fake.config_writes, [])

    def test_removing_the_managed_subnet_route_is_rejected(self):
        for routes in ([GATEWAY_ROUTE, LOCAL_ROUTE],
                       [{"target": "192.0.2.0/24", "via": "192.0.2.1"}, GATEWAY_ROUTE]):
            with self.subTest(routes=routes):
                status, body = self.edit(routes=routes)
                self.assert_rejected(status, body, "managed_route_removed", "routes")

    def test_a_pool_outside_every_route_without_a_gateway_is_rejected(self):
        pools = [
            {"ipRangeStart": "192.0.2.1", "ipRangeEnd": "192.0.2.254"},
            {"ipRangeStart": "198.51.100.10", "ipRangeEnd": "198.51.100.20"},
        ]
        status, body = self.edit(ipAssignmentPools=pools)
        self.assert_rejected(status, body, "pool_outside_routes", "ipAssignmentPools")
        self.assertEqual(body["error"]["index"], 1)

    def test_a_pool_spanning_two_routes_is_rejected(self):
        self.set_controller(routes=[MANAGED_ROUTE, {"target": "192.0.3.0/24", "via": None}])
        status, body = self.edit(
            ipAssignmentPools=[{"ipRangeStart": "192.0.2.200", "ipRangeEnd": "192.0.3.20"}]
        )
        self.assert_rejected(status, body, "pool_outside_routes", "ipAssignmentPools")

    def test_removing_the_route_a_pool_lives_in_is_rejected(self):
        self.set_controller(
            routes=[MANAGED_ROUTE, GATEWAY_ROUTE, LOCAL_ROUTE],
            ipAssignmentPools=[{"ipRangeStart": "203.0.113.10", "ipRangeEnd": "203.0.113.20"}],
        )
        status, body = self.edit(routes=[MANAGED_ROUTE, GATEWAY_ROUTE])
        self.assert_rejected(status, body, "pool_outside_routes", "ipAssignmentPools")
        self.assertEqual(body["error"]["index"], 0)

    def test_dns_with_only_a_domain_or_only_servers_is_rejected(self):
        for dns in ({"domain": "lab.example.com", "servers": []},
                    {"domain": "", "servers": ["192.0.2.53"]}):
            with self.subTest(dns=dns):
                status, body = self.edit(dns=dns)
                self.assert_rejected(status, body, "dns_incomplete", "dns")

    def test_uncovering_an_authorized_members_ip_is_rejected_with_the_affected_members(self):
        status, body = self.edit(routes=[MANAGED_ROUTE])
        self.assert_rejected(status, body, "members_outside_routes", "routes")
        self.assertEqual(
            body["error"]["members"], [{"nodeId": "aaaaaaaaaa", "ips": ["198.51.100.5"]}]
        )

    def test_routes_that_still_cover_every_authorized_member_are_accepted(self):
        status, body = self.edit(
            routes=[MANAGED_ROUTE, {"target": "198.51.100.0/25", "via": "192.0.2.10"}]
        )
        self.assertEqual(status, 200, body)

    def test_unrelated_edits_are_not_blocked_by_members_already_outside_every_route(self):
        self.fake.members["dddddddddd"] = member("dddddddddd", authorized=True, ips=("10.9.9.9",))
        status, body = self.edit(name="renamed-lab", routes=[MANAGED_ROUTE, GATEWAY_ROUTE, LOCAL_ROUTE])
        self.assertEqual(status, 200, body)


class ReadBackTests(EditTestCase):
    def test_a_controller_that_does_not_apply_the_change_is_an_error(self):
        self.fake.config_ignored_fields = ("mtu",)
        status, body = self.edit(name="renamed-lab", mtu=1400)
        self.assertEqual(status, 502, body)
        self.assertEqual(body["error"]["code"], "controller_state_mismatch")
        self.assertEqual(self.audit()["events"], [])


class ConfigAuditTests(EditTestCase):
    def test_a_successful_change_records_which_fields_changed_and_nothing_else(self):
        status, _ = self.patch(
            {"expectedRevision": self.read()["revision"], "name": "renamed-lab",
             "dns": {"domain": "corp.example.com", "servers": ["192.0.2.1"]}, "mtu": 2800},
            request_id="config-1",
        )
        self.assertEqual(status, 200)
        events = self.audit()["events"]
        self.assertEqual(len(events), 1)
        event = events[0]
        self.assertEqual(event["type"], "config.updated")
        self.assertIsNone(event["nodeId"])
        self.assertEqual(event["changedFields"], ["dns", "name"])
        self.assertEqual(event["requestId"], "config-1")
        raw = json.dumps(events)
        for value in ("renamed-lab", "corp.example.com", "192.0.2.1", "example-lab"):
            self.assertNotIn(value, raw)

    def test_config_events_can_be_filtered_by_type(self):
        self.edit(name="renamed-lab")
        self.assertEqual(
            [event["type"] for event in self.audit("?type=config.updated")["events"]],
            ["config.updated"],
        )
        self.assertEqual(self.audit("?type=member.approved")["events"], [])

    def test_no_ops_and_rejected_changes_are_not_recorded(self):
        self.edit(name="example-lab")
        self.edit(rules=[])
        self.patch({"expectedRevision": "0" * 64, "name": "x"})
        self.assertEqual(self.audit()["events"], [])

    def test_stdout_audit_log_is_kept(self):
        with self.assertLogs("zt_auth_api.audit", level="INFO") as captured:
            self.edit(mtu=1400)
        line = json.loads(captured.records[-1].getMessage())
        self.assertEqual(line["event"], "network_config_mutation")
        self.assertEqual(line["outcome"], "success")
        self.assertEqual(line["changedFields"], ["mtu"])
        with self.assertLogs("zt_auth_api.audit", level="INFO") as captured:
            self.patch({"expectedRevision": "0" * 64, "mtu": 1500})
        line = json.loads(captured.records[-1].getMessage())
        self.assertEqual(line["outcome"], "denied")
        self.assertEqual(line["code"], "revision_conflict")


class MultiNetworkEditTests(EditTestCase):
    def setUp(self):
        self.fake = FakeZeroTierService(controller_config=copy.deepcopy(CONTROLLER_CONFIG))
        self.fake.add_network(
            OTHER_NWID,
            controller_config={
                **copy.deepcopy(CONTROLLER_CONFIG),
                "name": "other-lab",
                "routes": [{"target": "203.0.113.0/24", "via": None}],
                "ipAssignmentPools": [
                    {"ipRangeStart": "203.0.113.1", "ipRangeEnd": "203.0.113.254"}
                ],
            },
        )
        self.fake.start()
        self.api = self.start_api(nwid=None, network_scope="all")

    def test_an_edit_changes_only_the_scoped_network_and_is_audited_there(self):
        status, body = self.edit(OTHER_NWID, name="other-renamed")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["networkId"], OTHER_NWID)
        self.assertEqual(self.controller(OTHER_NWID)["name"], "other-renamed")
        self.assertEqual(self.controller(NWID)["name"], "example-lab")
        self.assertEqual(len(self.audit(nwid=OTHER_NWID)["events"]), 1)
        self.assertEqual(self.audit(nwid=NWID)["events"], [])

    def test_the_managed_route_is_derived_from_the_scoped_networks_routes(self):
        status, body = self.edit(
            OTHER_NWID, routes=[{"target": "198.51.100.0/24", "via": None}],
            ipAssignmentPools=[{"ipRangeStart": "198.51.100.1", "ipRangeEnd": "198.51.100.9"}],
        )
        self.assertEqual(status, 422, body)
        self.assertEqual(body["error"]["code"], "managed_route_removed")

    def test_a_revision_from_another_network_is_a_conflict(self):
        status, body = self.patch(
            {"expectedRevision": self.read(NWID)["revision"], "name": "x"}, OTHER_NWID
        )
        self.assertEqual(status, 409, body)


class RevisionConflictTests(EditTestCase):
    def test_a_stale_revision_is_a_conflict_and_nothing_is_written(self):
        stale = self.read()["revision"]
        self.set_controller(mtu=1400)  # someone else changed it since
        status, body = self.patch({"expectedRevision": stale, "name": "renamed-lab"})
        self.assertEqual(status, 409, body)
        self.assertEqual(body["error"]["code"], "revision_conflict")
        self.assertEqual(self.controller()["name"], "example-lab")
        self.assertEqual(self.fake.config_writes, [])

    def test_the_expected_revision_is_required(self):
        for body in ({"name": "renamed-lab"}, {"expectedRevision": None, "name": "x"},
                     {"expectedRevision": 7, "name": "x"}, {"expectedRevision": "short", "name": "x"}):
            with self.subTest(body=body):
                status, response = self.patch(body)
                self.assertEqual(status, 400, response)
                self.assertEqual(response["error"]["code"], "invalid_expected_revision")
        self.assertEqual(self.fake.config_writes, [])


class WhitelistTests(EditTestCase):
    def test_read_only_fields_are_rejected_by_name(self):
        for field, value in (("rules", []), ("capabilities", []), ("tags", []), ("private", False)):
            with self.subTest(field=field):
                status, body = self.edit(**{field: value})
                self.assertEqual(status, 400, body)
                self.assertEqual(body["error"]["code"], "read_only_field")
                self.assertEqual(body["error"]["field"], field)
        self.assertEqual(self.fake.config_writes, [])
        self.assertTrue(self.controller()["private"])

    def test_unknown_fields_are_rejected(self):
        for field in ("authTokens", "id", "remoteTraceTarget", "multicast"):
            with self.subTest(field=field):
                status, body = self.edit(**{field: "x"})
                self.assertEqual(status, 400, body)
                self.assertEqual(body["error"]["code"], "unknown_field")
                self.assertEqual(body["error"]["field"], field)
        self.assertEqual(self.fake.config_writes, [])

    def test_a_patch_must_name_at_least_one_editable_field(self):
        status, body = self.edit()
        self.assertEqual(status, 400, body)
        self.assertEqual(body["error"]["code"], "empty_patch")

    def test_unchanged_values_are_a_no_op_with_no_write(self):
        before = self.read()
        status, body = self.edit(name="example-lab", mtu=2800)
        self.assertEqual(status, 200, body)
        self.assertEqual(body["changedFields"], [])
        self.assertEqual(body["revision"], before["revision"])
        self.assertEqual(self.fake.config_writes, [])

    def test_bodies_follow_the_existing_write_rules(self):
        revision = self.read()["revision"]
        oversized = json.dumps({"expectedRevision": revision, "name": "x" * 9000})
        for body, headers, code in (
            (oversized, {"Content-Type": "application/json"}, "request_too_large"),
            ("name=x", {"Content-Type": "application/x-www-form-urlencoded"}, "unsupported_media_type"),
            ("[]", {"Content-Type": "application/json"}, "invalid_json"),
        ):
            with self.subTest(code=code):
                status, _, response = self.api.request(
                    "PATCH", "/v1/network/config", body=body, headers={**self.headers(), **headers}
                )
                self.assertEqual(response["error"]["code"], code)
        status, _, response = self.api.request(
            "PATCH", "/v1/network/config", body={"expectedRevision": revision, "name": "x"},
            headers={"X-ZT-Network-ID": NWID},
        )
        self.assertEqual(status, 401)
        self.assertEqual(self.fake.config_writes, [])


if __name__ == "__main__":
    unittest.main()
