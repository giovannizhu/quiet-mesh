#!/bin/bash
set -Eeuo pipefail
umask 077

if [[ ${EUID:-$(id -u)} -ne 0 ]]; then
  echo "snapshot_readonly.sh must run as root" >&2
  exit 1
fi

NWID=${NWID:-deadbeef00c0ffee}
ZT_HOST=${ZT_HOST:-http://127.0.0.1:9993}
ZT_TOKEN_FILE=${ZT_TOKEN_FILE:-/var/lib/zerotier-one/authtoken.secret}
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
SNAPSHOT_DIR=${1:-/var/backups/zt-auth-api/discovery-${STAMP}}
mkdir -p "$SNAPSHOT_DIR/system" "$SNAPSHOT_DIR/controller"
chmod 0700 "$SNAPSHOT_DIR"

capture() {
  local name=$1
  shift
  { "$@"; } >"$SNAPSHOT_DIR/system/$name" 2>&1 || true
}

capture timestamp.txt date -u --iso-8601=seconds
capture uname.txt uname -a
capture os-release.txt cat /etc/os-release
capture python-version.txt python3 --version
capture zerotier-version.txt zerotier-one -v
capture zerotier-cli-version.txt zerotier-cli -v
capture cloudflared-version.txt cloudflared --version
capture uptime.txt uptime
capture memory.txt free -h
capture disk.txt df -h
capture listeners.txt ss -lntup
capture zerotier-service.txt systemctl status zerotier-one.service --no-pager --full
capture zerotier-unit.txt systemctl cat zerotier-one.service
capture ssh-effective-config.txt sshd -T
capture nft-ruleset.txt nft list ruleset
capture iptables.txt iptables-save
capture ufw.txt ufw status verbose
capture zerotier-info.json zerotier-cli -j info

if [[ ! -r "$ZT_TOKEN_FILE" ]]; then
  echo "ZeroTier token is not readable: $ZT_TOKEN_FILE" >&2
  exit 1
fi

if [[ -d /var/lib/zerotier-one/controller.d ]]; then
  tar -C /var/lib/zerotier-one -czf "$SNAPSHOT_DIR/controller/controller.d.tar.gz" controller.d
  find /var/lib/zerotier-one/controller.d -type f -print0 \
    | sort -z \
    | xargs -0 sha256sum >"$SNAPSHOT_DIR/controller/controller-files.sha256.before"
fi

SNAPSHOT_DIR="$SNAPSHOT_DIR" NWID="$NWID" ZT_HOST="$ZT_HOST" \
ZT_TOKEN_FILE="$ZT_TOKEN_FILE" python3 - <<'PY'
import json
import os
import pathlib
import urllib.request

root = pathlib.Path(os.environ["SNAPSHOT_DIR"]) / "controller"
nwid = os.environ["NWID"]
host = os.environ["ZT_HOST"].rstrip("/")
token = pathlib.Path(os.environ["ZT_TOKEN_FILE"]).read_text().strip()
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

def get(path):
    request = urllib.request.Request(
        host + path,
        headers={"X-ZT1-Auth": token, "Accept": "application/json"},
    )
    with opener.open(request, timeout=10) as response:
        return json.load(response)

def write(name, value):
    (root / name).write_text(json.dumps(value, indent=2, sort_keys=True) + "\n")

network = get(f"/controller/network/{nwid}")
local_network = get(f"/network/{nwid}")
listing = get(f"/controller/network/{nwid}/member")
if not isinstance(listing, dict):
    raise RuntimeError("unexpected member listing")
members = []
for node in sorted(listing):
    item = get(f"/controller/network/{nwid}/member/{node}")
    if isinstance(item, dict):
        item = dict(item)
        item.setdefault("nodeId", item.get("id", node))
        item.pop("physicalAddress", None)
    members.append(item)

peers = get("/peer")
sanitized_peers = []
for peer in peers if isinstance(peers, list) else []:
    if not isinstance(peer, dict):
        continue
    clean = {
        key: peer.get(key)
        for key in (
            "address", "role", "latency", "versionMajor", "versionMinor",
            "versionRev", "isBonded", "bondingPolicy",
        )
        if key in peer
    }
    paths = []
    for path in peer.get("paths") or []:
        if isinstance(path, dict):
            paths.append({
                key: path.get(key)
                for key in ("lastReceive", "lastSend", "active", "expired", "trusted", "preferred")
                if key in path
            })
    clean["paths"] = paths
    sanitized_peers.append(clean)

write("network.json", network)
write(
    "local-network.sanitized.json",
    {"mac": local_network.get("mac") if isinstance(local_network, dict) else None},
)
write("member-revisions.json", listing)
write("members.sanitized.json", members)
write("peers.sanitized.json", sanitized_peers)
PY

if [[ -d /var/lib/zerotier-one/controller.d ]]; then
  find /var/lib/zerotier-one/controller.d -type f -print0 \
    | sort -z \
    | xargs -0 sha256sum >"$SNAPSHOT_DIR/controller/controller-files.sha256.after"
fi

chmod -R go-rwx "$SNAPSHOT_DIR"
echo "Read-only snapshot saved: $SNAPSHOT_DIR"
