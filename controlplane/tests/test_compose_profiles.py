"""F11: the default compose stack is the Vault PKI path only (D1)."""

import pathlib
import unittest

import yaml  # PyYAML, installed by uvicorn[standard] in requirements.txt

COMPOSE = pathlib.Path(__file__).resolve().parents[1] / "docker-compose.yml"
DEPRECATED = {
    "opa",
    "minio",
    "event-store",
    "policy-engine",
    "autonomy-manager",
    "approval-system",
    "automation-platform",
}


class ComposeProfilesTest(unittest.TestCase):
    def setUp(self):
        self.services = yaml.safe_load(COMPOSE.read_text())["services"]

    def test_default_stack_is_pki_only(self):
        default = {name for name, svc in self.services.items() if not svc.get("profiles")}
        self.assertEqual(default, {"postgres", "vault", "identity-service"})

    def test_non_pki_services_are_behind_the_deprecated_profile(self):
        for name in DEPRECATED:
            self.assertEqual(self.services[name].get("profiles"), ["deprecated"], name)

    def test_default_services_do_not_depend_on_deprecated_ones(self):
        for name in ("postgres", "vault", "identity-service"):
            deps = set(self.services[name].get("depends_on") or {})
            self.assertFalse(deps & DEPRECATED, name)

    def test_identity_service_requires_a_jwt_secret(self):
        env = self.services["identity-service"]["environment"]
        secret = [e for e in env if e.startswith("AEGIS_AUTH__JWT_SECRET=")]
        self.assertEqual(len(secret), 1)
        self.assertIn("${AEGIS_AUTH__JWT_SECRET:?", secret[0])
        # Settings only read AEGIS_-prefixed variables.
        self.assertTrue(all(e.startswith("AEGIS_") for e in env), env)


if __name__ == "__main__":
    unittest.main()
