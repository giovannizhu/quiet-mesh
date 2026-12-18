"""Small, stateful stand-in for ZeroTier's local controller/service API."""
from __future__ import annotations
import copy
import json
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

NWID = "deadbeef00c0ffee"
ZT_TOKEN = "fake-controller-token"

def member(node_id, *, authorized=False, name="", ips=(), creation_time=1_700_000_000_000, **extra):
    value = {"nodeId": node_id, "authorized": authorized, "name": name,
             "ipAssignments": list(ips), "creationTime": creation_time, "revision": 1}
    value.update(extra)
    return value

class FakeZeroTierService:
    """One fake Controller hosting the primary NWID plus any added Networks."""

    def __init__(self, members=None, peers=None, network=None, token=ZT_TOKEN,
                 controller_config=None):
        self.networks = {}
        self.add_network(NWID, members=members, network=network,
                         controller_config=controller_config)
        self.peers = copy.deepcopy(peers or [])
        self.token = token
        self.calls = []
        self.peer_calls = 0
        self.member_writes = 0
        self.config_writes = []
        self.config_ignored_fields = ()
        self.peer_status = 200
        self.peer_raw_body = None
        self.peer_delay = 0.0
        self.controller_status = None
        self.controller_raw_body = None
        self.controller_delay = 0.0
        # The Controller's node ID, which every Network ID it creates starts with.
        self.address = NWID[:10]
        self._lock = threading.RLock()
        self._server = self._thread = None

    def add_network(self, nwid, *, members=None, network=None, controller_config=None):
        """Host another Network; ``controller_config`` is its /controller/network/{id} body."""
        self.networks[nwid] = {
            "members": {item["nodeId"]: copy.deepcopy(item) for item in (members or [])},
            "network": copy.deepcopy(network or {}),
            "config": {"id": nwid, "nwid": nwid, "routes": [], "ipAssignmentPools": [],
                       **copy.deepcopy(controller_config or {})},
        }
        return self

    def members_of(self, nwid):
        return self.networks[nwid]["members"]

    @property
    def members(self):
        return self.networks[NWID]["members"]

    @property
    def network(self):
        return self.networks[NWID]["network"]

    @property
    def base_url(self):
        host, port = self._server.server_address
        return f"http://{host}:{port}"

    def start(self, host="127.0.0.1", port=0):
        owner = self
        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            def do_GET(self): owner._handle(self)
            def do_POST(self): owner._handle(self)
            def do_DELETE(self): owner._handle(self)
            def log_message(self, _format, *args): pass
        self._server = ThreadingHTTPServer((host, port), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self

    def stop(self):
        if self._server:
            self._server.shutdown()
            self._server.server_close()
            self._thread.join(timeout=2)
            self._server = None

    def __enter__(self): return self.start()
    def __exit__(self, *_): self.stop()

    def reset_calls(self):
        with self._lock:
            self.calls.clear(); self.peer_calls = 0; self.member_writes = 0

    def _handle(self, request):
        path = urlsplit(request.path).path
        length = int(request.headers.get("Content-Length", "0") or "0")
        body = request.rfile.read(length) if length else b""
        with self._lock: self.calls.append((request.command, path, body))
        if request.headers.get("X-ZT1-Auth") != self.token:
            return self._json(request, 401, {"error": "unauthorized"})
        if path == "/status" and request.command == "GET":
            return self._json(request, 200, {"address": self.address, "online": True,
                                             "version": "1.14.2"})
        if path == "/peer":
            with self._lock: self.peer_calls += 1
            if self.peer_delay: time.sleep(self.peer_delay)
            if self.peer_raw_body is not None:
                return self._raw(request, self.peer_status, self.peer_raw_body)
            return self._json(request, self.peer_status, copy.deepcopy(self.peers))
        if path == "/controller/network" and request.command == "GET":
            with self._lock: listing = sorted(self.networks)
            return self._json(request, 200, listing)
        parts = path.split("/")
        if len(parts) == 3 and parts[1] == "network" and request.command == "GET":
            hosted = self.networks.get(parts[2])
            if hosted is None: return self._json(request, 404, {"error": "not found"})
            return self._json(request, 200, copy.deepcopy(hosted["network"]))
        if len(parts) == 4 and parts[1:3] == ["controller", "network"] and request.command == "GET":
            hosted = self.networks.get(parts[3])
            if hosted is None: return self._json(request, 404, {"error": "not found"})
            return self._json(request, 200, copy.deepcopy(hosted["config"]))
        if (len(parts) == 4 and parts[1:3] == ["controller", "network"]
                and request.command == "POST" and parts[3] == self.address + "______"):
            return self._create_network(request, body)
        if len(parts) == 4 and parts[1:3] == ["controller", "network"] and request.command == "POST":
            hosted = self.networks.get(parts[3])
            if hosted is None: return self._json(request, 404, {"error": "not found"})
            try: update = json.loads(body)
            except (UnicodeDecodeError, json.JSONDecodeError):
                return self._json(request, 400, {"error": "bad json"})
            with self._lock:
                # A Controller that silently drops a field, for read-back verification tests.
                for field in self.config_ignored_fields: update.pop(field, None)
                hosted["config"].update(update)
                hosted["config"]["revision"] = hosted["config"].get("revision", 0) + 1
                self.config_writes.append(update)
            return self._json(request, 200, copy.deepcopy(hosted["config"]))
        if len(parts) < 5 or parts[1:3] != ["controller", "network"] or parts[4] != "member":
            return self._json(request, 404, {"error": "not found"})
        hosted = self.networks.get(parts[3])
        if hosted is None:
            return self._json(request, 404, {"error": "not found"})
        members = hosted["members"]
        prefix = f"/controller/network/{parts[3]}/member"
        if not (path == prefix or path.startswith(prefix + "/")):
            return self._json(request, 404, {"error": "not found"})
        if self.controller_delay: time.sleep(self.controller_delay)
        if self.controller_status is not None:
            if self.controller_raw_body is not None:
                return self._raw(request, self.controller_status, self.controller_raw_body)
            return self._json(request, self.controller_status, {"error": "upstream"})
        if path == prefix and request.command == "GET":
            with self._lock:
                listing = {node: value.get("revision", 0) for node, value in members.items()}
            return self._json(request, 200, listing)
        node_id = path[len(prefix) + 1:] if path.startswith(prefix + "/") else ""
        with self._lock:
            current = members.get(node_id)
            if request.command == "GET":
                return self._json(request, 200, copy.deepcopy(current)) if current else self._json(request, 404, {"error": "missing"})
            if request.command == "POST":
                if current is None: return self._json(request, 404, {"error": "missing"})
                try: update = json.loads(body)
                except (UnicodeDecodeError, json.JSONDecodeError):
                    return self._json(request, 400, {"error": "bad json"})
                current.update(update)
                current["revision"] = current.get("revision", 0) + 1
                self.member_writes += 1
                return self._json(request, 200, copy.deepcopy(current))
            if request.command == "DELETE":
                if current is None: return self._json(request, 404, {"error": "missing"})
                del members[node_id]
                self.member_writes += 1
                return self._json(request, 200, {})
        return self._json(request, 405, {"error": "method"})

    def _create_network(self, request, body):
        """POST /controller/network/{address}______: a new Network with a generated ID.

        Like the real Controller, the new Network starts from its defaults and the body's
        fields are applied on top.
        """
        try: update = json.loads(body) if body else {}
        except (UnicodeDecodeError, json.JSONDecodeError):
            return self._json(request, 400, {"error": "bad json"})
        with self._lock:
            nwid = self.address + secrets.token_hex(3)
            while nwid in self.networks: nwid = self.address + secrets.token_hex(3)
            self.add_network(nwid, controller_config={
                "name": "", "private": True, "enableBroadcast": True, "mtu": 2800,
                "multicastLimit": 32, "v4AssignMode": {"zt": False},
                "v6AssignMode": {"zt": False, "6plane": False, "rfc4193": False},
                "dns": [], "rules": [{"not": False, "or": False, "type": "ACTION_ACCEPT"}],
                "capabilities": [], "tags": [], "revision": 1,
            })
            for field in self.config_ignored_fields: update.pop(field, None)
            self.networks[nwid]["config"].update(update)
            self.config_writes.append(update)
            return self._json(request, 200, copy.deepcopy(self.networks[nwid]["config"]))

    @staticmethod
    def _json(request, status, value):
        return FakeZeroTierService._raw(request, status, json.dumps(value, separators=(",", ":")).encode())

    @staticmethod
    def _raw(request, status, body):
        if isinstance(body, str): body = body.encode()
        request.send_response(status)
        request.send_header("Content-Type", "application/json")
        request.send_header("Content-Length", str(len(body)))
        request.end_headers()
        try: request.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError): pass
