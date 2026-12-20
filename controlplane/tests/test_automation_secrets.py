"""F11: the deprecated automation service no longer resolves secrets from the environment."""

import os
import unittest
from types import SimpleNamespace

from controlplane.automation.models.automation import ConnectorAuthType
from controlplane.automation.services.integration_service import (
    HTTPIntegrationAdapter,
    IntegrationExecutionError,
)


class SecretResolverTest(unittest.TestCase):
    def setUp(self):
        os.environ["F11_CANARY_SECRET"] = "canary-value-should-never-leave"

    def tearDown(self):
        os.environ.pop("F11_CANARY_SECRET", None)

    def test_env_var_names_are_not_resolved(self):
        with self.assertRaises(IntegrationExecutionError) as ctx:
            HTTPIntegrationAdapter._resolve_secret("F11_CANARY_SECRET")
        self.assertIn("disabled", str(ctx.exception))
        self.assertNotIn("canary-value", str(ctx.exception))

    def test_no_secret_ref_still_means_no_secret(self):
        self.assertIsNone(HTTPIntegrationAdapter._resolve_secret(None))
        self.assertIsNone(HTTPIntegrationAdapter._resolve_secret(""))

    def test_authenticated_connectors_fail_instead_of_sending_env_values(self):
        adapter = HTTPIntegrationAdapter()
        for auth_type in (
            ConnectorAuthType.API_KEY,
            ConnectorAuthType.BEARER,
            ConnectorAuthType.OAUTH2_CLIENT_CREDENTIALS,
        ):
            connector = SimpleNamespace(auth_type=auth_type, secret_ref="F11_CANARY_SECRET", auth_config={})
            with self.assertRaises(IntegrationExecutionError):
                adapter._build_auth_headers(connector)

    def test_unauthenticated_connectors_are_unaffected(self):
        connector = SimpleNamespace(auth_type=ConnectorAuthType.NONE, secret_ref=None, auth_config={})
        self.assertEqual(HTTPIntegrationAdapter()._build_auth_headers(connector), {})


if __name__ == "__main__":
    unittest.main()
