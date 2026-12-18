#!/usr/bin/env python3
"""Smoke-test the Quiet Mesh Docker image against the fake ZeroTier Controller.

Walks the first-run flow end to end through the real container, started with no
ADMIN_PASSWORD_HASH and no SESSION_SECRET: read the one-time Admin Setup link from the
container logs and choose the Administrator password with it, Network auto-discovery,
enable a Network, issue a claim Setup link, Network Owner claim with only a password,
Member list, then a container restart to prove the Registry, the Administrator password and
the generated SESSION_SECRET persist on the data volume and no new Admin Setup link appears.
Last, `create-network` runs once through the entrypoint and its Network is discovered.
With --insecure-http the same flow runs with INSECURE_HTTP=true (plain cookie names).

Modes:
  netns (default)  The fake Controller runs in its own container on 127.0.0.1:9993 of a
                   private network namespace; the app container joins that namespace.
                   Nothing touches the host's port 9993 or any real zerotier-one.
  host             The documented production layout: the app container uses host
                   networking and reaches a fake Controller started on the host at
                   127.0.0.1:<--zt-port>. Meant for CI runners; refuses port 9993.

Every Docker resource it creates is named qm-test-smoke-<random>-* and removed at the end
(unless --keep).
"""
from __future__ import annotations

import argparse
import http.client
import json
import os
import secrets
import socket
import subprocess
import sys
import tempfile
import time
import urllib.parse
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
NETWORK_A = "deadbeef00c0ffee"
NETWORK_B = "deadbeef00facade"
ZT_TOKEN = "fake-controller-token"
ADMIN_PASSWORD = "smoke-admin-password-example"
OWNER_PASSWORD = "smoke-owner-password-example"
ADMIN_SETUP_MARKER = "/admin/setup/#token="


class SmokeFailure(Exception):
    pass


def docker(*args: str, check: bool = True, stdin: str | None = None) -> str:
    result = subprocess.run(["docker", *args], input=stdin, capture_output=True, text=True)
    if check and result.returncode != 0:
        raise SmokeFailure(f"docker {args[0]} failed: {result.stderr.strip()}")
    return result.stdout.strip()


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def port_in_use(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.settimeout(0.5)
        return probe.connect_ex(("127.0.0.1", port)) == 0


def check(condition: bool, message: str) -> None:
    if not condition:
        raise SmokeFailure(message)
    print(f"  ok  {message}", flush=True)


class Client:
    """Minimal HTTP client that keeps the __Host- cookies urllib would drop over http."""

    def __init__(self, base_url: str):
        self.base_url = base_url.rstrip("/")
        parsed = urllib.parse.urlsplit(self.base_url)
        self.host, self.port = parsed.hostname or "127.0.0.1", parsed.port or 80
        self.cookies: dict[str, str] = {}

    def request(self, method: str, path: str, body: object | None = None,
                cookies: tuple[str, ...] | None = None) -> tuple[int, dict, bytes]:
        headers = {"Accept": "application/json"}
        names = tuple(self.cookies) if cookies is None else cookies
        jar = "; ".join(f"{name}={self.cookies[name]}" for name in names if name in self.cookies)
        if jar:
            headers["Cookie"] = jar
        payload = None
        if method not in {"GET", "HEAD"}:
            headers["Origin"] = self.base_url
            if body is not None:
                payload = json.dumps(body).encode()
                headers["Content-Type"] = "application/json"
        connection = http.client.HTTPConnection(self.host, self.port, timeout=15)
        try:
            connection.request(method, path, body=payload, headers=headers)
            response = connection.getresponse()
            data = response.read()
            for header, value in response.getheaders():
                if header.lower() == "set-cookie":
                    name, _, rest = value.partition("=")
                    cookie_value = rest.split(";", 1)[0]
                    if cookie_value:
                        self.cookies[name] = cookie_value
                    else:
                        self.cookies.pop(name, None)
            return response.status, dict(response.getheaders()), data
        finally:
            connection.close()

    def json(self, method: str, path: str, body: object | None = None, expect: int = 200,
             cookies: tuple[str, ...] | None = None) -> dict:
        status, _, data = self.request(method, path, body, cookies)
        if status != expect:
            raise SmokeFailure(f"{method} {path}: expected {expect}, got {status}: {data[:300]!r}")
        return json.loads(data) if data else {}


def container_logs(container: str) -> str:
    result = subprocess.run(["docker", "logs", container], capture_output=True, text=True)
    if result.returncode != 0:
        raise SmokeFailure(f"docker logs failed: {result.stderr.strip()}")
    return result.stdout + result.stderr


def admin_setup_links(container: str) -> list[str]:
    links = []
    for line in container_logs(container).splitlines():
        start = line.find("http")
        if ADMIN_SETUP_MARKER in line and start >= 0:
            links.append(line[start:].split()[0])
    return links


def wait_until_ready(client: Client, container: str, timeout: float = 60.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        state = docker("inspect", "-f", "{{.State.Running}}", container, check=False)
        if state != "true":
            raise SmokeFailure(f"container {container} is not running")
        try:
            status, _, _ = client.request("GET", "/api/public/deployment")
            if status == 200:
                return
        except OSError:
            pass
        time.sleep(0.5)
    raise SmokeFailure("the console did not become ready in time")


def run_flow(client: Client, app_container: str, insecure_http: bool) -> None:
    admin_cookie = "zt_admin" if insecure_http else "__Host-zt_admin"
    network_cookie = "zt_network" if insecure_http else "__Host-zt_network"

    print("smoke: static console and security headers", flush=True)
    status, headers, body = client.request("GET", "/")
    check(status == 200 and b"<html" in body.lower(), "GET / serves the exported console")
    lowered = {key.lower(): value for key, value in headers.items()}
    check("frame-ancestors 'none'" in lowered.get("content-security-policy", ""),
          "GET / carries the _headers CSP")
    deployment = client.json("GET", "/api/public/deployment")
    check(deployment == {"deployment": "docker", "publicDirectory": False, "insecureHttp": insecure_http},
          "deployment reports Docker, no public directory, INSECURE_HTTP as configured")
    status, _, _ = client.request("GET", "/api/public/networks")
    check(status == 404, "the public directory is off by default")

    print("smoke: first run through the Admin Setup link from the logs", flush=True)
    logs = container_logs(app_container)
    check("generated SESSION_SECRET" in logs, "SESSION_SECRET generated on first start")
    check(("INSECURE_HTTP" in logs) == insecure_http, "INSECURE_HTTP warning logged only when enabled")
    status, _, _ = client.request("POST", "/api/admin/session", {"password": ADMIN_PASSWORD})
    check(status == 409, "Administrator login is refused until the Admin Setup link is used")
    links = admin_setup_links(app_container)
    check(len(links) == 1, "exactly one Admin Setup link logged")
    admin_token = urllib.parse.parse_qs(urllib.parse.urlsplit(links[0]).fragment)["token"][0]
    client.json("POST", "/api/admin/setup", {"token": admin_token, "password": ADMIN_PASSWORD})
    check(admin_cookie in client.cookies, f"Admin Setup signs the Administrator in ({admin_cookie})")
    status, _, _ = client.request("POST", "/api/admin/setup",
                                  {"token": admin_token, "password": "smoke-other-password-example"},
                                  cookies=())
    check(status == 410, "the Admin Setup link works only once")

    print("smoke: Administrator login and Network discovery", flush=True)
    client.cookies.clear()
    client.json("POST", "/api/admin/session", {"password": ADMIN_PASSWORD})
    check(admin_cookie in client.cookies, "Administrator signs in with the chosen password")
    listing = client.json("GET", "/api/admin/networks")
    discovered = sorted(item["networkId"] for item in listing.get("discovered", []))
    check(discovered == [NETWORK_A, NETWORK_B], "both Controller Networks discovered as not enabled")
    check(listing["networks"] == [], "Registry starts empty")

    print("smoke: enable a Network and issue a claim Setup link", flush=True)
    client.json("POST", "/api/admin/networks", {"networkId": NETWORK_A}, expect=201)
    listing = client.json("GET", "/api/admin/networks")
    record = next(item for item in listing["networks"] if item["networkId"] == NETWORK_A)
    check(record["status"] == "pending_claim", "enabled Network is pending claim")
    check([item["networkId"] for item in listing["discovered"]] == [NETWORK_B],
          "enabled Network left the discovered list")
    grant = client.json("POST", f"/api/admin/networks/{NETWORK_A}/grants", {
        "purpose": "claim", "adminPassword": ADMIN_PASSWORD, "revision": record["revision"],
    }, expect=201)["grant"]
    setup_url = urllib.parse.urlsplit(grant["setupUrl"])
    check(f"{setup_url.scheme}://{setup_url.netloc}" == client.base_url,
          "Setup link points at this console")
    token = urllib.parse.parse_qs(setup_url.fragment)["token"][0]

    print("smoke: Network Owner claim with only a password", flush=True)
    inspect = client.json("POST", "/api/setup/inspect", {"token": token}, cookies=())
    check(inspect.get("preloaded") is True, "setup page is told the backend is preloaded")
    client.cookies.pop(network_cookie, None)
    claim = client.json("POST", "/api/setup/claim", {"token": token, "password": OWNER_PASSWORD},
                        cookies=())
    check(claim.get("authenticated") is True and claim["context"]["networkId"] == NETWORK_A,
          "claim activates the Network and signs the Owner in")
    check(claim["context"].get("managedSubnet") == "192.0.2.0/24",
          "managed subnet comes from the Controller routes")

    print("smoke: Member list through the co-located backend", flush=True)
    check(network_cookie in client.cookies, f"claim issues the Network session cookie ({network_cookie})")
    members = client.json("GET", f"/api/network/{NETWORK_A}/members", cookies=(network_cookie,))
    node_ids = {item["nodeId"] for item in members["members"]}
    check("aaaaaaaaaa" in node_ids and "cccccccccc" not in node_ids,
          "Owner sees only this Network's Members")
    status, _, _ = client.request("GET", f"/api/network/{NETWORK_A}/members", cookies=(admin_cookie,))
    check(status == 401, "Administrator session cannot read Members")
    status, _, _ = client.request("GET", f"/api/network/{NETWORK_B}/members", cookies=(network_cookie,))
    check(status == 401, "Owner session cannot read another Network")

    print("smoke: Registry, Administrator and SESSION_SECRET persist across a restart", flush=True)
    docker("restart", "-t", "10", app_container)
    wait_until_ready(client, app_container)
    check(len(admin_setup_links(app_container)) == 1, "no new Admin Setup link after the restart")
    session = client.json("GET", "/api/admin/session", cookies=(admin_cookie,))
    check(session.get("authenticated") is True, "the stored SESSION_SECRET keeps the Administrator signed in")
    client.cookies.clear()
    client.json("POST", "/api/admin/session", {"password": ADMIN_PASSWORD})
    check(admin_cookie in client.cookies, "Administrator password survives the restart")
    client.json("POST", f"/api/network/{NETWORK_A}/session", {"password": OWNER_PASSWORD})
    members = client.json("GET", f"/api/network/{NETWORK_A}/members", cookies=(network_cookie,))
    check(any(item["nodeId"] == "aaaaaaaaaa" for item in members["members"]),
          "Owner signs in again and lists Members after restart")


def create_network(app_container: str) -> subprocess.CompletedProcess[str]:
    """`create-network` through the image's entrypoint, as a self-hoster runs it."""
    return subprocess.run(
        ["docker", "exec", app_container, "node", "/app/server.mjs", "create-network",
         "--name", "smoke-office", "--subnet", "198.51.100.0/24"],
        capture_output=True, text=True,
    )


def run_create_network(client: Client, app_container: str) -> None:
    print("smoke: create-network through the entrypoint", flush=True)
    result = create_network(app_container)
    output = result.stdout + result.stderr
    if result.returncode != 0:
        raise SmokeFailure(f"create-network failed: {result.stderr.strip()[:300]}")
    check(True, "create-network exits 0")
    check(ZT_TOKEN not in output, "create-network never prints the Controller token")
    created = next((word for word in result.stdout.split()
                    if len(word) == 16 and word.startswith(NETWORK_A[:10])), None)
    check(created is not None and created not in {NETWORK_A, NETWORK_B},
          "create-network prints the new Network ID")
    listing = client.json("GET", "/api/admin/networks")
    check(created in [item["networkId"] for item in listing.get("discovered", [])],
          "the new Network is discovered in the Registry")
    result = create_network(app_container)
    check(result.returncode != 0 and "already exists" in result.stderr,
          "create-network refuses a name already used on the Controller")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--image", default="qm-test-quiet-mesh:smoke")
    parser.add_argument("--build", action="store_true", help="build --image from the repository first")
    parser.add_argument("--mode", choices=("netns", "host"), default="netns")
    parser.add_argument("--port", type=int, default=0, help="host port for the console (default: free)")
    parser.add_argument("--zt-port", type=int, default=0, help="host mode: fake Controller port (default: free)")
    parser.add_argument("--insecure-http", action="store_true", help="run with INSECURE_HTTP=true")
    parser.add_argument("--keep", action="store_true", help="leave the containers running for inspection")
    args = parser.parse_args()

    prefix = f"qm-test-smoke-{secrets.token_hex(3)}"
    containers: list[str] = []
    volume = f"{prefix}-data"
    fake_process: subprocess.Popen | None = None
    workdir = tempfile.mkdtemp(prefix="qm-test-smoke-")
    token_file = Path(workdir) / "authtoken.secret"
    token_file.write_text(ZT_TOKEN + "\n", encoding="utf-8")
    # World-readable inside a private 0700 temp dir: the container runs as root with every
    # capability dropped, so it cannot read a 0600 file owned by another uid (CI runners are
    # not root). On real hosts authtoken.secret is root-owned, which root can read.
    os.chmod(token_file, 0o644)
    app = f"{prefix}-app"
    failed = True

    try:
        if args.build:
            print(f"smoke: building {args.image}", flush=True)
            subprocess.run(["docker", "build", "-t", args.image, str(REPO)], check=True)
        admin_hash = docker("run", "--rm", "-i", "--name", f"{prefix}-hash", args.image, "hash-password",
                            stdin=ADMIN_PASSWORD + "\n")
        check(admin_hash.startswith("pbkdf2-sha256$"), "hash-password still prints a verifier")
        docker("volume", "create", "--label", "qm-test=smoke", volume)
        common = [
            "--label", "qm-test=smoke",
            "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
            "--read-only", "--tmpfs", "/tmp",
            "-v", f"{token_file}:/var/lib/zerotier-one/authtoken.secret:ro",
            "-v", f"{volume}:/data",
            "-e", f"INSECURE_HTTP={'true' if args.insecure_http else 'false'}",
        ]

        if args.mode == "netns":
            port = args.port or free_port()
            fake = f"{prefix}-zt"
            containers.append(fake)
            docker("run", "-d", "--name", fake, "--label", "qm-test=smoke",
                   "-p", f"127.0.0.1:{port}:8380",
                   "-v", f"{REPO / 'api' / 'tests'}:/qm/api/tests:ro",
                   "-v", f"{REPO / 'scripts'}:/qm/scripts:ro",
                   "-e", "PYTHONDONTWRITEBYTECODE=1",
                   "--entrypoint", "python3", args.image,
                   "/qm/scripts/fake_controller.py", "--port", "9993")
            containers.append(app)
            docker("run", "-d", "--name", app, *common,
                   "--network", f"container:{fake}",
                   "-e", "LISTEN_HOST=0.0.0.0",
                   args.image)
        else:
            zt_port = args.zt_port or free_port()
            if zt_port == 9993:
                raise SmokeFailure("host mode never uses port 9993; it belongs to a real zerotier-one")
            if port_in_use(zt_port):
                raise SmokeFailure(f"port {zt_port} is in use; refusing to start the fake Controller there")
            fake_process = subprocess.Popen(
                [sys.executable, str(REPO / "scripts" / "fake_controller.py"), "--port", str(zt_port)],
                env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
            )
            port = args.port or free_port()
            backend_port = free_port()
            containers.append(app)
            docker("run", "-d", "--name", app, *common,
                   "--network", "host",
                   "-e", "LISTEN_HOST=127.0.0.1",
                   "-e", f"PORT={port}",
                   "-e", f"BACKEND_PORT={backend_port}",
                   "-e", f"ZT_HOST=http://127.0.0.1:{zt_port}",
                   args.image)

        client = Client(f"http://127.0.0.1:{port}")
        wait_until_ready(client, app)
        run_flow(client, app, args.insecure_http)
        run_create_network(client, app)
        failed = False
        print("smoke: PASS", flush=True)
        return 0
    except (SmokeFailure, subprocess.CalledProcessError, KeyError, StopIteration, ValueError) as error:
        print(f"smoke: FAIL: {type(error).__name__}: {error}", file=sys.stderr, flush=True)
        return 1
    finally:
        if failed:
            for container in containers:
                print(f"--- docker logs {container} ---", file=sys.stderr, flush=True)
                subprocess.run(["docker", "logs", "--tail", "80", container], stdout=sys.stderr,
                               stderr=sys.stderr, check=False)
        if fake_process is not None:
            fake_process.terminate()
            fake_process.wait(timeout=10)
        if args.keep:
            print(f"smoke: kept {', '.join(containers)} and volume {volume}", flush=True)
        else:
            for container in reversed(containers):
                docker("rm", "-f", "-v", container, check=False)
            docker("volume", "rm", "-f", volume, check=False)
        token_file.unlink(missing_ok=True)
        os.rmdir(workdir)


if __name__ == "__main__":
    sys.exit(main())
