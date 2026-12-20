"""F11: the identity service refuses anonymous and over-reaching registration."""

import os
import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from uuid import UUID, uuid4

os.environ["AEGIS_AUTH__JWT_SECRET"] = "test-secret-for-f11-identity-tests-0123456789"
os.environ.pop("AEGIS_ENVIRONMENT", None)

import jwt
from fastapi.testclient import TestClient

from controlplane.common.config.settings import Settings, get_settings
from controlplane.common.db.database import get_session
from controlplane.identity_service.app import create_app
from controlplane.identity_service.handlers.agents import get_agent_service
from controlplane.identity_service.issue_token import issue, main as issue_main
from controlplane.common.auth.middleware import create_agent_token

SECRET = os.environ["AEGIS_AUTH__JWT_SECRET"]


class FakeSession:
    """Stands in for AsyncSession: records adds, fills DB-side defaults on flush."""

    def __init__(self):
        self.added = []

    def add(self, obj):
        self.added.append(obj)

    async def flush(self):
        now = datetime.now(timezone.utc)
        for obj in self.added:
            obj.created_at = obj.created_at or now
            obj.updated_at = obj.updated_at or now


def token(permissions, subject="registrar-1", secret=SECRET):
    return jwt.encode(
        {"sub": subject, "permissions": permissions, "exp": 4102444800},
        secret,
        algorithm="HS256",
    )


def auth(tok):
    return {"Authorization": f"Bearer {tok}"}


class IdentityAuthTest(unittest.TestCase):
    def setUp(self):
        get_settings.cache_clear()
        self.session = FakeSession()
        self.app = create_app()

        async def fake_session():
            yield self.session

        self.app.dependency_overrides[get_session] = fake_session
        # No `with`: the lifespan (Postgres connect) does not run.
        self.client = TestClient(self.app)

    def tearDown(self):
        get_settings.cache_clear()

    def register(self, headers=None, permissions=None):
        body = {"name": "agent-a", "permissions": permissions or []}
        return self.client.post("/api/v1/agents", json=body, headers=headers or {})

    def test_anonymous_registration_is_refused(self):
        r = self.register()
        self.assertEqual(r.status_code, 401)
        self.assertEqual(self.session.added, [])

    def test_forged_token_gets_401_not_500(self):
        r = self.register(auth(token(["*"], secret="wrong-secret")))
        self.assertEqual(r.status_code, 401)
        self.assertEqual(self.session.added, [])

    def test_unverified_spiffe_header_cannot_register(self):
        r = self.register({"X-SPIFFE-ID": "spiffe://aegis/agent/x"}, ["*"])
        self.assertEqual(r.status_code, 403)
        self.assertEqual(self.session.added, [])

    def test_token_without_register_permission_is_refused(self):
        r = self.register(auth(token(["read:reports"])))
        self.assertEqual(r.status_code, 403)
        self.assertIn("agents:register", r.json()["detail"])
        self.assertEqual(self.session.added, [])

    def test_registrar_cannot_grant_permissions_it_lacks(self):
        r = self.register(auth(token(["agents:register"])), ["approvals:decide", "*"])
        self.assertEqual(r.status_code, 403)
        self.assertIn("*, approvals:decide", r.json()["detail"])
        self.assertEqual(self.session.added, [])

    def test_registrar_grants_a_subset_of_its_permissions(self):
        r = self.register(auth(token(["agents:register", "read:reports"])), ["read:reports"])
        self.assertEqual(r.status_code, 201, r.text)
        body = r.json()
        self.assertEqual(body["permissions"], ["read:reports"])
        self.assertEqual(body["metadata"]["registered_by"], "registrar-1")
        self.assertEqual(body["did"]["id"], f"did:aegis:{body['id']}")
        minted = jwt.decode(body["token"], SECRET, algorithms=["HS256"])
        self.assertEqual(minted["permissions"], ["read:reports"])
        self.assertEqual(minted["sub"], body["id"])
        self.assertEqual(len(self.session.added), 1)

    def test_wildcard_registrar_may_grant_anything(self):
        r = self.register(auth(token(["*"])), ["approvals:decide"])
        self.assertEqual(r.status_code, 201, r.text)

    def test_empty_jwt_secret_refuses_every_token(self):
        os.environ["AEGIS_AUTH__JWT_SECRET"] = ""
        try:
            get_settings.cache_clear()
            app = create_app()
            client = TestClient(app)
            r = client.post(
                "/api/v1/agents",
                json={"name": "a", "permissions": []},
                headers=auth(token(["*"], secret="")),
            )
            self.assertEqual(r.status_code, 401)
            self.assertIn("not configured", r.json()["detail"])
        finally:
            os.environ["AEGIS_AUTH__JWT_SECRET"] = SECRET
            get_settings.cache_clear()


class StubService:
    def __init__(self):
        self.calls = []

    async def rotate_keys(self, **kw):
        self.calls.append(("rotate", kw))
        raise ValueError("Agent not found")

    async def revoke_agent(self, **kw):
        self.calls.append(("revoke", kw))
        raise ValueError("Agent not found")


class RotateRevokeAuthTest(unittest.TestCase):
    def setUp(self):
        get_settings.cache_clear()
        self.stub = StubService()
        self.app = create_app()
        self.app.dependency_overrides[get_agent_service] = lambda: self.stub
        self.client = TestClient(self.app)
        self.agent_id = str(uuid4())

    def rotate(self, headers=None):
        return self.client.post(
            f"/api/v1/agents/{self.agent_id}/rotate",
            json={"new_public_key": "-----BEGIN PUBLIC KEY-----\nx\n-----END PUBLIC KEY-----", "reason": "scheduled rotation"},
            headers=headers or {},
        )

    def revoke(self, headers=None):
        return self.client.post(
            f"/api/v1/agents/{self.agent_id}/revoke",
            json={"reason": "compromised credentials"},
            headers=headers or {},
        )

    def test_anonymous_rotate_and_revoke_are_refused(self):
        self.assertEqual(self.rotate().status_code, 401)
        self.assertEqual(self.revoke().status_code, 401)
        self.assertEqual(self.stub.calls, [])

    def test_other_agent_without_permission_is_refused(self):
        h = auth(token(["agents:register"], subject="someone-else"))
        self.assertEqual(self.rotate(h).status_code, 403)
        self.assertEqual(self.revoke(h).status_code, 403)
        self.assertEqual(self.stub.calls, [])

    def test_spoofed_spiffe_header_cannot_rotate_that_agents_key(self):
        r = self.rotate({"X-SPIFFE-ID": f"spiffe://aegis/agent/{self.agent_id}"})
        self.assertEqual(r.status_code, 403)
        r = self.rotate(auth(token([], subject=self.agent_id)))
        self.assertEqual(r.status_code, 403)
        self.assertEqual(self.stub.calls, [])

    def test_permissions_reach_the_service(self):
        self.assertEqual(self.rotate(auth(token(["agents:rotate"]))).status_code, 404)  # reached the service
        r = self.revoke(auth(token(["agents:revoke"])))
        self.assertEqual(r.status_code, 404)
        self.assertEqual(self.stub.calls[0][1]["rotated_by"], "registrar-1")
        self.assertEqual(self.stub.calls[1][1]["revoked_by"], "registrar-1")


class IssueTokenTest(unittest.TestCase):
    def test_mints_a_token_the_service_accepts(self):
        settings = Settings()
        tok = issue("bootstrap-admin", ["agents:register"], 600, settings)
        claims = jwt.decode(tok, SECRET, algorithms=["HS256"])
        self.assertEqual(claims["sub"], "bootstrap-admin")
        self.assertEqual(claims["permissions"], ["agents:register"])
        self.assertLessEqual(claims["exp"] - claims["iat"], 600)

    def test_refused_in_production(self):
        settings = Settings(environment="production")
        with self.assertRaisesRegex(ValueError, "production"):
            issue("x", ["agents:register"], 600, settings)

    def test_refuses_an_empty_secret(self):
        settings = Settings()
        settings.auth.jwt_secret = ""
        with self.assertRaisesRegex(ValueError, "JWT_SECRET"):
            issue("x", ["agents:register"], 600, settings)
        with self.assertRaises(ValueError):
            create_agent_token("x", settings=settings)

    def test_cli_exit_codes(self):
        get_settings.cache_clear()
        os.environ["AEGIS_ENVIRONMENT"] = "production"
        try:
            self.assertEqual(issue_main(["--subject", "x"]), 1)
        finally:
            os.environ.pop("AEGIS_ENVIRONMENT")
            get_settings.cache_clear()
        self.assertEqual(issue_main(["--subject", "x", "--ttl", "0"]), 1)


if __name__ == "__main__":
    unittest.main()
