import pathlib
import unittest


class DeployScriptTests(unittest.TestCase):
    def test_deploy_restarts_services_after_installing_new_files(self):
        root = pathlib.Path(__file__).resolve().parents[1]
        script = (root / "scripts" / "deploy.sh").read_text(encoding="utf-8")

        self.assertIn("systemctl restart zt-auth-api.service", script)
        self.assertIn("systemctl restart cloudflared-zt-api.service", script)
        self.assertNotIn("systemctl enable --now", script)

    def test_unit_keeps_state_in_a_state_directory_under_strict_sandboxing(self):
        root = pathlib.Path(__file__).resolve().parents[1]
        unit = (root / "deploy" / "zt-auth-api.service").read_text(encoding="utf-8")
        config = (root / "deploy" / "config.env.example").read_text(encoding="utf-8")

        self.assertIn("\nStateDirectory=zt-auth-api\n", unit)
        self.assertIn("\nDynamicUser=yes\n", unit)
        self.assertIn("\nProtectSystem=strict\n", unit)
        self.assertNotIn("ReadWritePaths", unit)
        self.assertIn("\nSTATE_DIR=/var/lib/zt-auth-api\n", config)


if __name__ == "__main__":
    unittest.main()
