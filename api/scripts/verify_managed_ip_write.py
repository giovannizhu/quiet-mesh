#!/usr/bin/env python3
"""Exercise managed-IP writes with disposable controller-only members."""

from __future__ import annotations

import argparse
import ipaddress
import json
import pathlib
import secrets
import urllib.error
import urllib.request
from typing import Any


def request_json(
    url: str,
    method: str,
    headers: dict[str, str],
    payload: dict[str, Any] | None = None,
) -> tuple[int, Any]:
    body = None if payload is None else json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(url, data=body, headers=headers, method=method)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(request, timeout=10) as response:
            raw = response.read()
            return response.status, json.loads(raw) if raw else None
    except urllib.error.HTTPError as error:
        raw = error.read()
        return error.code, json.loads(raw) if raw else None


def require_status(status: int, expected: int, operation: str, body: Any) -> None:
    if status != expected:
        raise RuntimeError(f"{operation} returned {status}: {body!r}")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--nwid", default="deadbeef00c0ffee")
    parser.add_argument("--subnet", default="192.0.2.0/24")
    parser.add_argument("--api-url", default="http://127.0.0.1:8090")
    parser.add_argument("--controller-url", default="http://127.0.0.1:9993")
    parser.add_argument(
        "--api-token-file",
        default="/etc/zt-auth-api/credentials/api-token",
    )
    parser.add_argument(
        "--controller-token-file",
        default="/var/lib/zerotier-one/authtoken.secret",
    )
    args = parser.parse_args()

    api_token = pathlib.Path(args.api_token_file).read_text(encoding="utf-8").strip()
    controller_token = (
        pathlib.Path(args.controller_token_file).read_text(encoding="utf-8").strip()
    )
    api_headers = {
        "Authorization": f"Bearer {api_token}",
        "Accept": "application/json",
        "Content-Type": "application/json",
        "X-ZT-Network-ID": args.nwid,
    }
    controller_headers = {
        "X-ZT1-Auth": controller_token,
        "Accept": "application/json",
        "Content-Type": "application/json",
    }
    api_url = args.api_url.rstrip("/")
    controller_url = args.controller_url.rstrip("/")
    member_root = f"{controller_url}/controller/network/{args.nwid}/member"

    status, initial_snapshot = request_json(
        f"{api_url}/v1/members",
        "GET",
        api_headers,
    )
    require_status(status, 200, "initial member snapshot", initial_snapshot)
    initial_members = {
        member["nodeId"]: {
            "authorized": member["authorized"],
            "ipAssignments": tuple(member["ipAssignments"]),
        }
        for member in initial_snapshot["members"]
    }
    used_ips = {
        ip
        for member in initial_snapshot["members"]
        for ip in member["ipAssignments"]
    }
    subnet = ipaddress.ip_network(args.subnet, strict=True)
    test_ip = next(
        str(candidate)
        for candidate in reversed(list(subnet.hosts()))
        if candidate.packed[-1] >= 100 and str(candidate) not in used_ips
    )

    disposable_nodes: list[str] = []
    while len(disposable_nodes) < 2:
        candidate = secrets.token_hex(5)
        if candidate not in initial_members and candidate not in disposable_nodes:
            disposable_nodes.append(candidate)
    primary, conflicting = disposable_nodes

    def direct_delete(node: str) -> None:
        request_json(f"{member_root}/{node}", "DELETE", controller_headers)

    try:
        for node in disposable_nodes:
            status, body = request_json(
                f"{member_root}/{node}",
                "POST",
                controller_headers,
                {
                    "authorized": False,
                    "ipAssignments": [],
                    "name": "",
                    "noAutoAssignIps": True,
                },
            )
            require_status(status, 200, f"create disposable member {node}", body)

        status, set_result = request_json(
            f"{api_url}/v1/members/{primary}",
            "PATCH",
            {**api_headers, "X-Request-ID": "managed-ip-smoke-set"},
            {"ip": test_ip},
        )
        require_status(status, 200, "set managed IP above .99", set_result)

        status, conflict_result = request_json(
            f"{api_url}/v1/members/{conflicting}",
            "PATCH",
            {**api_headers, "X-Request-ID": "managed-ip-smoke-conflict"},
            {"ip": test_ip},
        )
        require_status(status, 409, "duplicate managed IP", conflict_result)
        if conflict_result.get("error", {}).get("code") != "ip_conflict":
            raise RuntimeError(f"unexpected conflict response: {conflict_result!r}")

        status, snapshot = request_json(
            f"{api_url}/v1/members",
            "GET",
            api_headers,
        )
        require_status(status, 200, "set readback", snapshot)
        current = {member["nodeId"]: member for member in snapshot["members"]}
        if current[primary]["ipAssignments"] != [test_ip]:
            raise RuntimeError("managed IP was not present after write")

        status, clear_result = request_json(
            f"{api_url}/v1/members/{primary}",
            "PATCH",
            {**api_headers, "X-Request-ID": "managed-ip-smoke-clear"},
            {"ip": None},
        )
        require_status(status, 200, "clear managed IP", clear_result)
        if clear_result.get("ipAssignments") != []:
            raise RuntimeError("managed IP was not cleared")

        for node in disposable_nodes:
            status, body = request_json(
                f"{api_url}/v1/members/{node}",
                "DELETE",
                {**api_headers, "X-Request-ID": f"managed-ip-smoke-delete-{node}"},
            )
            require_status(status, 200, f"delete disposable member {node}", body)

        status, final_snapshot = request_json(
            f"{api_url}/v1/members",
            "GET",
            api_headers,
        )
        require_status(status, 200, "final member snapshot", final_snapshot)
        final_members = {
            member["nodeId"]: {
                "authorized": member["authorized"],
                "ipAssignments": tuple(member["ipAssignments"]),
            }
            for member in final_snapshot["members"]
        }
        if any(node in final_members for node in disposable_nodes):
            raise RuntimeError("a disposable member remained after cleanup")
        for node, initial in initial_members.items():
            if final_members.get(node) != initial:
                raise RuntimeError(f"existing member changed during smoke test: {node}")

        print(
            json.dumps(
                {
                    "cleared": True,
                    "conflictCode": "ip_conflict",
                    "deleted": True,
                    "existingMembersUnchanged": True,
                    "setReadback": True,
                    "testIp": test_ip,
                },
                sort_keys=True,
            )
        )
    finally:
        for node in disposable_nodes:
            direct_delete(node)


if __name__ == "__main__":
    main()
