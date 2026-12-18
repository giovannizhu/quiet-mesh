#!/usr/bin/env python3
"""Run the fake ZeroTier Controller from api/tests as a standalone service.

Used by scripts/docker_smoke_test.py. It hosts two example Networks on one Controller so
the container's discovery, enable, claim and member flows can run without a real
zerotier-one. The token is the fake service's fixed example token.
"""
from __future__ import annotations

import argparse
import signal
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "api" / "tests"))

from fake_zerotier_service import (  # noqa: E402
    NWID,
    ZT_TOKEN,
    FakeZeroTierService,
    member,
)

OTHER_NWID = "deadbeef00facade"
CONTROLLER_NODE = NWID[:10]


def build_service() -> FakeZeroTierService:
    now = int(time.time() * 1000)
    service = FakeZeroTierService(
        members=[
            member("aaaaaaaaaa", authorized=True, name="laptop", ips=("192.0.2.10",),
                   creation_time=now - 60_000),
            member("bbbbbbbbbb", authorized=False, name="", creation_time=now - 30_000),
            member(CONTROLLER_NODE, authorized=True, ips=("192.0.2.1",),
                   creation_time=now - 90_000),
        ],
        peers=[],
        controller_config={
            "routes": [{"target": "192.0.2.0/24", "via": None}],
            "ipAssignmentPools": [{"ipRangeStart": "192.0.2.1", "ipRangeEnd": "192.0.2.254"}],
        },
    )
    service.add_network(
        OTHER_NWID,
        members=[
            member("cccccccccc", authorized=True, ips=("198.51.100.20",),
                   creation_time=now - 10_000),
        ],
        controller_config={
            "routes": [{"target": "198.51.100.0/24", "via": None}],
            "ipAssignmentPools": [
                {"ipRangeStart": "198.51.100.1", "ipRangeEnd": "198.51.100.254"}
            ],
        },
    )
    return service


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--token-file", help="also write the fake token to this file")
    args = parser.parse_args()

    if args.token_file:
        Path(args.token_file).write_text(ZT_TOKEN + "\n", encoding="utf-8")
    service = build_service().start(args.host, args.port)
    print(f"fake controller on {service.base_url}", flush=True)

    stopped = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stopped.set())
    signal.signal(signal.SIGINT, lambda *_: stopped.set())
    stopped.wait()
    service.stop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
