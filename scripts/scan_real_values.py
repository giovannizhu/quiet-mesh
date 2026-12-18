#!/usr/bin/env python3
"""Fail if any private production value appears in the repository.

The private value list never lives in the repository. Provide it as either
  QUIET_MESH_PRIVATE_VALUES=/path/to/list          (local runs)
  QUIET_MESH_PRIVATE_VALUES_CONTENT="$(cat list)"   (CI secret)
One value per line as `category<TAB>value`; blank lines and `#` comments are
ignored. Matching is a case-insensitive substring match over git-tracked files
plus any extra paths given as arguments (e.g. a build output directory).
Values that are pure hex (IDs, MACs) also match when a single `:`, `-`, `.` or
whitespace character separates any of their characters, at any alignment, so
`a1b2c3d4e5` is found inside `fa:1b:2c:3d:4e:5f`.

Findings are reported as `path:line: category` and never include the value.
Exit codes: 0 clean, 1 findings, 2 missing or empty list.
"""

import os
import re
import subprocess
import sys
from pathlib import Path


HEX_VALUE = re.compile(rb"[0-9a-f]+")
SEPARATOR = rb"[:.\-\s]?"


def matcher(value):
    """Return a compiled pattern for one lower-cased private value."""
    if HEX_VALUE.fullmatch(value):
        return re.compile(SEPARATOR.join(re.escape(bytes([c])) for c in value))
    return re.compile(re.escape(value))


def load_values():
    content = os.environ.get("QUIET_MESH_PRIVATE_VALUES_CONTENT")
    if content is None:
        path = os.environ.get("QUIET_MESH_PRIVATE_VALUES")
        if not path or not Path(path).is_file():
            return []
        content = Path(path).read_text(encoding="utf-8")
    values = []
    for raw in content.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        category, sep, value = line.partition("\t")
        if not sep:
            category, value = "private", category
        value = value.strip()
        if value:
            values.append((category.strip() or "private", matcher(value.lower().encode("utf-8"))))
    return values


def tracked_files():
    output = subprocess.run(
        ["git", "ls-files", "-z", "--cached"], check=True, capture_output=True
    ).stdout
    return [Path(p.decode("utf-8")) for p in output.split(b"\0") if p]


def extra_files(paths):
    for root in paths:
        root = Path(root)
        if root.is_file():
            yield root
        elif root.is_dir():
            yield from sorted(p for p in root.rglob("*") if p.is_file())


def scan(path, values):
    try:
        data = path.read_bytes().lower()
    except (FileNotFoundError, IsADirectoryError):
        return []
    findings = []
    for category, pattern in values:
        for match in pattern.finditer(data):
            findings.append((data.count(b"\n", 0, match.start()) + 1, category))
    return findings


def main(argv):
    values = load_values()
    if not values:
        print(
            "real-value scan: no private value list; set QUIET_MESH_PRIVATE_VALUES "
            "or QUIET_MESH_PRIVATE_VALUES_CONTENT",
            file=sys.stderr,
        )
        return 2
    files = list(dict.fromkeys([*tracked_files(), *extra_files(argv)]))
    hits = 0
    for path in files:
        for line, category in sorted(set(scan(path, values))):
            print(f"{path.as_posix()}:{line}: {category}")
            hits += 1
    if hits:
        print(f"real-value scan: {hits} finding(s) in {len(files)} files", file=sys.stderr)
        return 1
    print(f"real-value scan passed ({len(files)} files, {len(values)} values)", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
