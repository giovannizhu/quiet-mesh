#!/bin/bash
set -Eeuo pipefail
umask 077

if [[ ${EUID:-$(id -u)} -ne 0 ]]; then
  echo "verify_readonly.sh must run as root" >&2
  exit 1
fi

API_TOKEN_FILE=${API_TOKEN_FILE:-/etc/zt-auth-api/credentials/api-token}
ZT_TOKEN_FILE=${ZT_TOKEN_FILE:-/var/lib/zerotier-one/authtoken.secret}
NWID=${NWID:-deadbeef00c0ffee}
API_HOST=${API_HOST:-http://127.0.0.1:8090}
ZT_HOST=${ZT_HOST:-http://127.0.0.1:9993}
ZT_PUBLIC_HOST=${ZT_PUBLIC_HOST:-http://198.51.100.200:9993}

systemctl is-active --quiet zerotier-one.service
systemctl is-active --quiet zt-auth-api.service
if [[ -s /etc/zt-auth-api/credentials/tunnel-token ]]; then
  systemctl is-active --quiet cloudflared-zt-api.service
fi

if ss -ltnH | awk '{print $4}' | grep -Eq '(^|[^0-9])0\.0\.0\.0:8090$|^\[::\]:8090$|^[^:]+:8090$' \
  && ! ss -ltnH | awk '{print $4}' | grep -Eq '^127\.0\.0\.1:8090$|^\[::1\]:8090$'; then
  echo "Refusing verification: the wrapper is not loopback-only" >&2
  exit 1
fi

mapfile -t api_listeners < <(ss -ltnH | awk '$4 ~ /:8090$/ {print $4}')
if [[ ${#api_listeners[@]} -eq 0 ]]; then
  echo "Refusing verification: no wrapper listener found on port 8090" >&2
  exit 1
fi
for listener in "${api_listeners[@]}"; do
  if [[ "$listener" != "127.0.0.1:8090" && "$listener" != "[::1]:8090" ]]; then
    echo "Refusing verification: non-loopback wrapper listener: $listener" >&2
    exit 1
  fi
done

API_TOKEN_FILE="$API_TOKEN_FILE" ZT_TOKEN_FILE="$ZT_TOKEN_FILE" \
NWID="$NWID" API_HOST="$API_HOST" ZT_HOST="$ZT_HOST" \
ZT_PUBLIC_HOST="$ZT_PUBLIC_HOST" python3 - <<'PY'
import ipaddress
import json
import os
import pathlib
import re
import urllib.error
import urllib.request

api_token = pathlib.Path(os.environ["API_TOKEN_FILE"]).read_text().strip()
zt_token = pathlib.Path(os.environ["ZT_TOKEN_FILE"]).read_text().strip()
api_host = os.environ["API_HOST"].rstrip("/")
zt_host = os.environ["ZT_HOST"].rstrip("/")
zt_public_host = os.environ["ZT_PUBLIC_HOST"].rstrip("/")
nwid = os.environ["NWID"]
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

def get(url, headers=None):
    request = urllib.request.Request(url, headers=headers or {})
    with opener.open(request, timeout=10) as response:
        return response.status, dict(response.headers.items()), json.load(response)

def status_only(url, headers=None):
    request = urllib.request.Request(url, headers=headers or {})
    try:
        with opener.open(request, timeout=10) as response:
            response.read(4096)
            return response.status
    except urllib.error.HTTPError as exc:
        exc.read(4096)
        return exc.code

status, _, health = get(api_host + "/healthz")
assert status == 200 and health["status"] == "ok"
auth = {
    "Authorization": "Bearer " + api_token,
    "X-Caller": "operator-test",
    "X-ZT-Network-ID": nwid,
}
status, network_headers, network = get(api_host + "/v1/network", auth)
assert status == 200
assert network_headers["X-ZT-Network-ID"] == nwid
assert network == {
    "apiVersion": 1,
    "networkId": nwid,
    "controllerNodeId": nwid[:10],
    "managedSubnet": network["managedSubnet"],
    "usableIpRange": network["usableIpRange"],
    "requestId": network["requestId"],
}
managed_subnet = ipaddress.ip_network(network["managedSubnet"], strict=True)
usable_first = ipaddress.ip_address(network["usableIpRange"]["first"])
usable_last = ipaddress.ip_address(network["usableIpRange"]["last"])
assert isinstance(managed_subnet, ipaddress.IPv4Network)
assert usable_first in managed_subnet and usable_last in managed_subnet
assert int(usable_first) <= int(usable_last)

status, ready_headers, ready = get(api_host + "/v1/ready", auth)
assert status == 200 and ready["controller"]["status"] == "ok"
assert ready_headers["X-ZT-Network-ID"] == nwid
status, wrapped_headers, wrapped = get(api_host + "/v1/members", auth)
assert status == 200 and wrapped["peerTelemetry"]["status"] in {"ok", "unavailable"}
assert wrapped_headers["X-ZT-Network-ID"] == nwid

zt_headers = {"X-ZT1-Auth": zt_token}
status, _, zt_status = get(zt_host + "/status", zt_headers)
assert status == 200 and isinstance(zt_status, dict)

# ZeroTier 1.16.x may bind TCP 9993 on wildcard addresses because the same
# socket also carries TCP fallback traffic. Management exposure is governed by
# allowManagementFrom. Prove the boundary by requiring the public-address path
# to reject even a valid local management token.
assert status_only(zt_public_host + "/status") == 401
assert status_only(zt_public_host + "/status", zt_headers) == 401

_, _, revisions = get(zt_host + f"/controller/network/{nwid}/member", zt_headers)
_, _, local_network = get(zt_host + f"/network/{nwid}", zt_headers)
direct = {}
for node in revisions:
    _, _, value = get(zt_host + f"/controller/network/{nwid}/member/{node}", zt_headers)
    direct[node.lower()] = value
wrapped_by_id = {item["nodeId"]: item for item in wrapped["members"]}
assert set(wrapped_by_id) == set(direct)
for node, value in direct.items():
    assert wrapped_by_id[node]["authorized"] is (value.get("authorized") is True)
    assert wrapped_by_id[node]["ipAssignments"] == sorted(map(str, value.get("ipAssignments") or []))
    assert "physicalAddress" not in wrapped_by_id[node]
    for key in ("online", "lastSeenMs", "lastSeenAgoMs", "latency"):
        assert key in wrapped_by_id[node]
    device_info = wrapped_by_id[node]["deviceInfo"]
    assert set(device_info) == {"virtualMac", "physicalIp", "os", "architecture"}
    assert device_info["os"] is None
    assert device_info["architecture"] is None
    if device_info["physicalIp"] is not None:
        ipaddress.ip_address(device_info["physicalIp"])

controller_node = nwid[:10].lower()
assert controller_node in direct, f"controller member missing: {controller_node}"
for node, value in wrapped_by_id.items():
    is_controller = node == controller_node
    assert value["controller"] is is_controller
    assert value["protected"] is is_controller
    if not is_controller:
        assert value["deviceInfo"]["virtualMac"] is None
assert wrapped_by_id[controller_node]["online"] is True
expected_mac = local_network.get("mac") if isinstance(local_network, dict) else None
if isinstance(expected_mac, str):
    expected_mac = expected_mac.strip().lower()
    if not re.fullmatch(r"(?:[0-9a-f]{2}:){5}[0-9a-f]{2}", expected_mac):
        expected_mac = None
else:
    expected_mac = None
assert wrapped_by_id[controller_node]["deviceInfo"]["virtualMac"] == expected_mac

print(json.dumps({
    "status": "ok",
    "memberCount": len(wrapped_by_id),
    "readiness": ready["status"],
    "peerTelemetry": wrapped["peerTelemetry"]["status"],
    "networkDiscoveryVerified": True,
    "controllerPolicyVerified": True,
    "wrapperLoopbackOnly": True,
    "zerotierManagementLocalOnly": True,
}, sort_keys=True))
PY

echo "Read-only verification passed"
