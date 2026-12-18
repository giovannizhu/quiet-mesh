"""The release workflow and the configuration docs stay true to the code.

Stdlib only (CI runs it with a bare Python): the workflow is checked as text, and the
documented settings are compared with the names the code actually reads.
"""

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
RELEASE = ROOT / ".github" / "workflows" / "release.yml"
SETTING = re.compile(r"\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b")

# Image-internal paths set by the Dockerfile, not operator settings.
DOCKER_INTERNAL = {"APP_DIR", "DATA_DIR", "PYTHON", "ZT_TOKEN_FILE"}
# Runtime bindings of the Pages BFF that are not configured by name.
PAGES_INTERNAL = {"ASSETS", "LOCAL_BACKEND"}


def read(path):
    return (ROOT / path).read_text(encoding="utf-8")


def docker_settings():
    """Every environment variable the Docker deployment's server reads."""
    source = read("web/server/docker/config.ts")
    names = set(re.findall(r"env\.([A-Z][A-Z0-9_]+)", source))
    names |= set(re.findall(r'\((?:env|config), "([A-Z][A-Z0-9_]+)"', source))
    passthrough = re.search(r"const BACKEND_PASSTHROUGH = \[(.*?)\];", source, re.S)
    names |= set(re.findall(r'"([A-Z][A-Z0-9_]+)"', passthrough.group(1)))
    # compose.yaml's own interpolation, e.g. ${ZT_AUTHTOKEN:-...}
    names |= set(re.findall(r"\$\{([A-Z][A-Z0-9_]+)", read("compose.yaml")))
    return names - DOCKER_INTERNAL


def backend_settings():
    source = read("api/src/zt_auth_api.py")
    return set(
        re.findall(
            r'(?:os\.environ\.get|_env_int|_env_bool)\(\s*"([A-Z][A-Z0-9_]+)"', source
        )
    )


def pages_settings():
    source = read("web/server/pages/types.ts")
    body = re.search(r"export interface PagesEnv \{(.*?)\n\}", source, re.S).group(1)
    return set(re.findall(r"^\s*([A-Z][A-Z0-9_]+)\??:", body, re.M)) - PAGES_INTERNAL


def table_settings(markdown, heading):
    """Setting names in the first column of the tables under one `##` section."""
    section = re.search(rf"^## {re.escape(heading)}\n(.*?)(?=^## |\Z)", markdown, re.M | re.S)
    if section is None:
        raise AssertionError(f"missing section: ## {heading}")
    return set(re.findall(r"^\| `([A-Z][A-Z0-9_]+)`", section.group(1), re.M))


class ReleaseWorkflowTest(unittest.TestCase):
    def setUp(self):
        self.assertTrue(RELEASE.is_file(), "missing .github/workflows/release.yml")
        self.text = RELEASE.read_text(encoding="utf-8")

    def test_runs_only_for_version_tags(self):
        on = re.search(r"^on:\n(.*?)(?=^\S)", self.text, re.M | re.S).group(1)
        self.assertRegex(on, r"push:\n\s+tags:\n\s+- \"v\*\"")
        self.assertNotIn("branches", on)
        self.assertNotIn("pull_request", on)

    def test_permissions_are_least_privilege(self):
        permissions = re.findall(r"^\s*permissions:\n((?:\s+[\w-]+: \w+\n)+)", self.text, re.M)
        self.assertTrue(permissions, "the workflow must declare permissions")
        for block in permissions:
            granted = dict(re.findall(r"([\w-]+): (\w+)", block))
            self.assertEqual(granted, {"contents": "read", "packages": "write"})
        self.assertNotIn("write-all", self.text)

    def test_publishes_both_architectures_to_ghcr(self):
        self.assertIn("docker/setup-qemu-action@", self.text)
        self.assertIn("docker/setup-buildx-action@", self.text)
        self.assertRegex(self.text, r"platforms: linux/amd64,linux/arm64\n")
        self.assertIn("registry: ghcr.io", self.text)
        self.assertIn("images: ghcr.io/${{ github.repository }}", self.text)
        self.assertRegex(self.text, r"push: true\n")

    def test_smoke_tests_the_image_before_pushing(self):
        smoke = self.text.index("scripts/docker_smoke_test.py")
        push = self.text.index("push: true")
        self.assertLess(smoke, push)

    def test_actions_are_pinned_to_a_major_version_like_ci(self):
        uses = re.findall(r"uses: ([\w./-]+)@(\S+)", self.text)
        self.assertTrue(uses)
        for action, ref in uses:
            self.assertRegex(ref, r"^v\d+$", action)
        ci = dict(re.findall(r"uses: ([\w./-]+)@(\S+)", read(".github/workflows/ci.yml")))
        for action, ref in uses:
            if action in ci:
                self.assertEqual(ref, ci[action], f"{action} differs from ci.yml")


class ConfigurationDocsTest(unittest.TestCase):
    def test_readmes_document_every_docker_setting(self):
        for readme in ("README.md", "README.zh-CN.md"):
            documented = table_settings(read(readme), "Configuration" if readme == "README.md" else "配置项")
            with self.subTest(readme=readme):
                self.assertEqual(sorted(docker_settings() - documented), [])
                self.assertEqual(sorted(documented - docker_settings()), [])

    def test_cloudflare_guide_documents_every_backend_and_pages_setting(self):
        guide = read("docs/cloudflare-deployment.md")
        backend = table_settings(guide, "Backend settings")
        pages = table_settings(guide, "Pages settings")
        self.assertEqual(sorted(backend_settings() - backend), [])
        self.assertEqual(sorted(backend - backend_settings()), [])
        self.assertEqual(sorted(pages_settings() - pages), [])
        self.assertEqual(sorted(pages - pages_settings()), [])

    def test_compose_passes_every_documented_env_setting_or_says_how(self):
        # Settings compose.yaml does not forward must be marked as needing an override.
        compose = read("compose.yaml")
        readme = read("README.md")
        section = re.search(r"^## Configuration\n(.*?)(?=^## |\Z)", readme, re.M | re.S).group(1)
        for row in re.findall(r"^\| `([A-Z][A-Z0-9_]+)` \|(.*)$", section, re.M):
            name, rest = row
            if name == "ZT_AUTHTOKEN":
                continue
            forwarded = re.search(rf"^\s+{name}: ", compose, re.M) is not None
            with self.subTest(setting=name):
                self.assertEqual(forwarded, "override" not in rest, rest)


if __name__ == "__main__":
    unittest.main()
