"""`zt_auth_api.py create-network`: a self-hoster creates a private Network in one command.

Every test runs the backend module's command line in a subprocess against the stateful
fake Controller, as a self-hoster would run it on the Controller host.
"""

from __future__ import annotations

import os
import pathlib
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from fake_zerotier_service import NWID, ZT_TOKEN, FakeZeroTierService


SOURCE = pathlib.Path(__file__).resolve().parents[1] / "src" / "zt_auth_api.py"
CONTROLLER = NWID[:10]


def answering_every_request_with(status: int) -> ThreadingHTTPServer:
    """A local HTTP service that is not a ZeroTier local API: every request gets ``status``."""

    class Handler(BaseHTTPRequestHandler):
        def answer(self):
            length = int(self.headers.get("Content-Length", "0") or "0")
            if length:
                self.rfile.read(length)
            body = b'{"error":"no"}'
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        do_GET = do_POST = answer

        def log_message(self, _format, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


class CreateNetworkCommandTests(unittest.TestCase):
    def setUp(self):
        self.fake = FakeZeroTierService().start()
        self.addCleanup(self.fake.stop)
        self.zt_host = self.fake.base_url
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.token_file = pathlib.Path(self.directory.name) / "authtoken.secret"
        self.token_file.write_text(ZT_TOKEN + "\n", encoding="utf-8")

    def run_command(self, *args: str, env: dict[str, str] | None = None):
        """Run ``create-network`` with only the Controller settings in its environment."""
        environment = {
            "PATH": os.environ.get("PATH", ""),
            "ZT_HOST": self.zt_host,
            "ZT_TOKEN_FILE": str(self.token_file),
            "UPSTREAM_TIMEOUT_SECONDS": "2",
            **(env or {}),
        }
        result = subprocess.run(
            [sys.executable, str(SOURCE), "create-network", *args],
            env=environment,
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertNotIn(ZT_TOKEN, result.stdout + result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        return result

    def created_networks(self) -> list[str]:
        return sorted(set(self.fake.networks) - {NWID})

    def assert_fails(self, result, *fragments: str):
        self.assertNotEqual(result.returncode, 0)
        lines = result.stderr.strip().splitlines()
        self.assertEqual(len(lines), 1, result.stderr)
        for fragment in fragments:
            self.assertIn(fragment, lines[0])

    def test_creates_a_private_network_with_one_pool_and_route_for_the_subnet(self):
        result = self.run_command("--name", "office", "--subnet", "198.51.100.0/24")

        self.assertEqual(result.returncode, 0, result.stderr)
        [created] = self.created_networks()
        self.assertTrue(created.startswith(CONTROLLER))
        config = self.fake.networks[created]["config"]
        self.assertEqual(config["name"], "office")
        self.assertIs(config["private"], True)
        self.assertEqual(config["v4AssignMode"], {"zt": True})
        self.assertEqual(
            config["ipAssignmentPools"],
            [{"ipRangeStart": "198.51.100.1", "ipRangeEnd": "198.51.100.254"}],
        )
        self.assertEqual(config["routes"], [{"target": "198.51.100.0/24", "via": None}])
        self.assertIn(created, result.stdout)

    def test_refuses_a_name_already_used_by_a_network_on_the_controller(self):
        self.fake.networks[NWID]["config"]["name"] = "office"

        result = self.run_command("--name", "office", "--subnet", "198.51.100.0/24")

        self.assert_fails(result, '"office"', NWID, "--name")
        self.assertEqual(self.created_networks(), [])

    def test_refuses_a_subnet_that_is_not_a_canonical_ipv4_network_with_usable_hosts(self):
        cases = {
            "not-a-subnet": "canonical IPv4 network",
            "198.51.100.1/24": "canonical IPv4 network",  # host bits set
            "2001:db8::/64": "IPv4",
            "192.0.2.0/31": "usable host addresses",
            "192.0.2.7/32": "usable host addresses",
        }
        for subnet, message in cases.items():
            with self.subTest(subnet=subnet):
                result = self.run_command("--name", "office", "--subnet", subnet)

                self.assert_fails(result, "--subnet", message)
        self.assertEqual(self.created_networks(), [])
        self.assertEqual(self.fake.calls, [])

    def test_refuses_a_blank_name(self):
        result = self.run_command("--name", "  ", "--subnet", "198.51.100.0/24")

        self.assert_fails(result, "--name")
        self.assertEqual(self.fake.calls, [])

    def test_names_zt_host_when_the_controller_cannot_be_reached(self):
        self.fake.stop()

        result = self.run_command("--name", "office", "--subnet", "198.51.100.0/24")

        self.assert_fails(result, "cannot reach the Controller", self.zt_host, "ZT_HOST")

    def test_names_zt_token_file_when_the_token_is_missing(self):
        missing = str(pathlib.Path(self.directory.name) / "absent.secret")

        result = self.run_command(
            "--name", "office", "--subnet", "198.51.100.0/24", env={"ZT_TOKEN_FILE": missing}
        )

        self.assert_fails(result, "ZT_TOKEN_FILE", missing)
        self.assertEqual(self.fake.calls, [])

    def test_names_the_token_when_the_controller_rejects_the_request(self):
        self.fake.token = "another-controller-token"

        result = self.run_command("--name", "office", "--subnet", "198.51.100.0/24")

        self.assert_fails(result, "rejected", "ZT_TOKEN_FILE")
        self.assertEqual(self.created_networks(), [])

    def zt_host_answering_every_request_with(self, status: int) -> str:
        server = answering_every_request_with(status)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        host, port = server.server_address
        return f"http://{host}:{port}"

    def test_names_zt_host_when_it_is_not_a_zerotier_controller_api(self):
        stranger = self.zt_host_answering_every_request_with(404)

        result = self.run_command(
            "--name", "office", "--subnet", "198.51.100.0/24", env={"ZT_HOST": stranger}
        )

        self.assert_fails(result, stranger, "ZT_HOST", "not a ZeroTier Controller")
        self.assertNotIn("ZT_TOKEN_FILE", result.stderr)

    def test_names_the_token_when_the_controller_forbids_the_request(self):
        forbidding = self.zt_host_answering_every_request_with(403)

        result = self.run_command(
            "--name", "office", "--subnet", "198.51.100.0/24", env={"ZT_HOST": forbidding}
        )

        self.assert_fails(result, "rejected", "ZT_TOKEN_FILE")

    def test_does_not_blame_the_token_for_a_request_refused_for_another_reason(self):
        refusing = self.zt_host_answering_every_request_with(400)

        result = self.run_command(
            "--name", "office", "--subnet", "198.51.100.0/24", env={"ZT_HOST": refusing}
        )

        self.assert_fails(result, refusing, "HTTP 400", "ZT_HOST")
        self.assertNotIn("ZT_TOKEN_FILE", result.stderr)

    def test_command_line_options_override_the_controller_settings(self):
        other = pathlib.Path(self.directory.name) / "other.secret"
        other.write_text(ZT_TOKEN, encoding="utf-8")

        result = self.run_command(
            "--name", "office", "--subnet", "198.51.100.0/24",
            "--zt-host", self.fake.base_url, "--zt-token-file", str(other),
            env={"ZT_HOST": "http://127.0.0.1:9", "ZT_TOKEN_FILE": "/nonexistent"},
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.created_networks()), 1)

    def test_keeps_the_loopback_rule_for_zt_host(self):
        result = self.run_command(
            "--name", "office", "--subnet", "198.51.100.0/24",
            env={"ZT_HOST": "http://controller.example.com:9993"},
        )

        self.assert_fails(result, "ZT_HOST must use a loopback host")

    def test_reports_a_network_the_controller_did_not_configure_as_asked(self):
        self.fake.config_ignored_fields = ("ipAssignmentPools",)

        result = self.run_command("--name", "office", "--subnet", "198.51.100.0/24")

        [created] = self.created_networks()
        self.assert_fails(result, "ipAssignmentPools", created)

    def test_prints_the_next_steps_for_both_deployments(self):
        result = self.run_command("--name", "office", "--subnet", "198.51.100.0/24")

        [created] = self.created_networks()
        self.assertIn("Docker deployment", result.stdout)
        self.assertIn("Registry", result.stdout)
        self.assertIn("Cloudflare deployment", result.stdout)
        self.assertIn(f"NWID={created}", result.stdout)
        self.assertIn("SUBNET=198.51.100.0/24", result.stdout)
        self.assertEqual(result.stderr, "")

    def test_next_steps_point_to_the_controller_setup_guide(self):
        result = self.run_command("--name", "office", "--subnet", "198.51.100.0/24")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("docs/controller-setup.md", result.stdout)

    def test_never_prints_the_controller_token(self):
        # run_command checks every run; these are the runs most likely to echo it.
        ok = self.run_command("--name", "office", "--subnet", "198.51.100.0/24")
        self.fake.token = "another-controller-token"
        rejected = self.run_command("--name", "lab", "--subnet", "203.0.113.0/24")

        for result in (ok, rejected):
            self.assertNotIn(ZT_TOKEN, result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
