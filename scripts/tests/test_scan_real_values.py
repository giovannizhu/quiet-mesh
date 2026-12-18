import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCANNER = Path(__file__).resolve().parents[1] / "scan_real_values.py"
PRIVATE = "prod.internal-example.net"


def git(repo, *args):
    subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True)


class ScanRealValuesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        git(self.repo, "init", "-q")
        self.values = self.root / "private-values.txt"
        self.values.write_text(
            "# comment line\n\n"
            f"domain\t{PRIVATE}\n"
            "network-id\tfeedfacecafe1234\n"
            "controller-id\ta1b2c3d4e5\n",
            encoding="utf-8",
        )

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, name, content):
        path = self.repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        git(self.repo, "add", name)

    def scan(self, env_extra=None, args=()):
        env = {k: v for k, v in os.environ.items() if not k.startswith("QUIET_MESH_PRIVATE_VALUES")}
        env.update(env_extra if env_extra is not None else {"QUIET_MESH_PRIVATE_VALUES": str(self.values)})
        return subprocess.run(
            [sys.executable, str(SCANNER), *args],
            cwd=self.repo,
            env=env,
            capture_output=True,
            text=True,
        )

    def test_clean_repository_passes(self):
        self.write("README.md", "Point the console at https://zt.example.com\n")
        result = self.scan()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_reports_file_line_and_category_without_the_value(self):
        self.write("docs/notes.md", "first line\nconsole at https://zt." + PRIVATE + "/\n")
        result = self.scan()
        output = result.stdout + result.stderr
        self.assertEqual(result.returncode, 1)
        self.assertIn("docs/notes.md:2: domain", output)
        self.assertNotIn(PRIVATE, output)

    def test_matching_ignores_case(self):
        self.write("config.env", "NWID=FEEDFACECAFE1234\n")
        result = self.scan()
        self.assertEqual(result.returncode, 1)
        self.assertIn("config.env:1: network-id", result.stdout)
        self.assertNotIn("FEEDFACECAFE1234", result.stdout + result.stderr)

    def test_hex_value_written_as_colon_mac_at_odd_alignment_is_found(self):
        # a1b2c3d4e5 starts mid-octet inside this MAC-shaped string.
        self.write("mock.ts", "const a = 1;\nconst mac = 'FA:1B:2C:3D:4E:5F';\n")
        result = self.scan()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("mock.ts:2: controller-id", result.stdout)
        self.assertNotIn("1B:2C:3D", result.stdout + result.stderr)

    def test_hex_value_split_by_dashes_dots_or_spaces_is_found(self):
        self.write("a.txt", "x\ny\nid feed-face-cafe-1234\n")
        self.write("b.txt", "fe.ed.fa.ce.ca.fe.12.34\n")
        self.write("c.txt", "dump: a1 b2 c3 d4 e5\n")
        result = self.scan()
        self.assertEqual(result.returncode, 1)
        self.assertIn("a.txt:3: network-id", result.stdout)
        self.assertIn("b.txt:1: network-id", result.stdout)
        self.assertIn("c.txt:1: controller-id", result.stdout)

    def test_separated_match_reports_line_of_match_start(self):
        self.write("wrap.txt", "one\nfeedface\ncafe1234\n")
        result = self.scan()
        self.assertEqual(result.returncode, 1)
        self.assertIn("wrap.txt:2: network-id", result.stdout)

    def test_non_hex_values_are_not_matched_loosely(self):
        self.write("README.md", "prod:internal-example:net and prod internal example net\n")
        self.assertEqual(self.scan().returncode, 0)

    def test_unrelated_hex_is_not_a_false_positive(self):
        self.write("mock.ts", "mac: 'ab:cd:ef:01:23:45', id: 'a1b2c3d4e6', nw: 'feed-face-cafe-1235'\n")
        result = self.scan()
        self.assertEqual(result.returncode, 0, result.stdout)

    def test_scans_only_tracked_files(self):
        (self.repo / "untracked.txt").write_text(PRIVATE, encoding="utf-8")
        self.write("README.md", "clean\n")
        self.assertEqual(self.scan().returncode, 0)

    def test_extra_directories_are_scanned_too(self):
        self.write("README.md", "clean\n")
        out = self.repo / "out"
        out.mkdir()
        (out / "app.js").write_text("fetch('https://api." + PRIVATE + "')", encoding="utf-8")
        result = self.scan(args=["out"])
        self.assertEqual(result.returncode, 1)
        self.assertIn("out/app.js:1: domain", result.stdout)

    def test_list_can_come_from_secret_content(self):
        self.write("README.md", PRIVATE + "\n")
        content = self.values.read_text(encoding="utf-8")
        result = self.scan({"QUIET_MESH_PRIVATE_VALUES_CONTENT": content})
        self.assertEqual(result.returncode, 1)
        self.assertIn("README.md:1: domain", result.stdout)

    def test_missing_list_fails_closed(self):
        self.write("README.md", "clean\n")
        result = self.scan({})
        self.assertEqual(result.returncode, 2)
        self.assertIn("private value list", result.stderr)

    def test_empty_list_fails_closed(self):
        self.write("README.md", "clean\n")
        result = self.scan({"QUIET_MESH_PRIVATE_VALUES_CONTENT": "# only comments\n"})
        self.assertEqual(result.returncode, 2)

    def test_binary_files_are_scanned_too(self):
        (self.repo / "logo.png").write_bytes(b"\x89PNG\x00\xff" + PRIVATE.encode())
        git(self.repo, "add", "logo.png")
        result = self.scan()
        self.assertEqual(result.returncode, 1)
        self.assertIn("logo.png:1: domain", result.stdout)

    def test_deleted_tracked_files_do_not_crash(self):
        self.write("gone.txt", "clean\n")
        (self.repo / "gone.txt").unlink()
        self.assertEqual(self.scan().returncode, 0)


if __name__ == "__main__":
    unittest.main()
