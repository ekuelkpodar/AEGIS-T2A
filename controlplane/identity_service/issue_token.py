"""
Mint a control-plane token for bootstrapping (F11).

Registration needs a caller holding ``agents:register``, so the first
registrar's token comes from here, signed with AEGIS_AUTH__JWT_SECRET.
Refused when AEGIS_ENVIRONMENT=production.

    python -m controlplane.identity_service.issue_token \\
        --subject bootstrap-admin --permission agents:register --permission read:reports
"""

import argparse
import sys
from typing import List, Optional

from ..common.auth.middleware import create_agent_token
from ..common.config.settings import Settings, get_settings

DEFAULT_PERMISSIONS = ["agents:register"]


def issue(subject: str, permissions: List[str], ttl_seconds: int, settings: Settings) -> str:
    if settings.is_production():
        raise ValueError("issue_token is refused when AEGIS_ENVIRONMENT=production")
    if ttl_seconds <= 0:
        raise ValueError("--ttl must be positive")
    return create_agent_token(
        agent_id=subject,
        permissions=permissions,
        metadata={"issued_by": "issue_token"},
        ttl_seconds=ttl_seconds,
        settings=settings,
    )


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Mint a bootstrap control-plane token (non-production only).")
    parser.add_argument("--subject", default="bootstrap-admin", help="token subject (default: bootstrap-admin)")
    parser.add_argument(
        "--permission",
        action="append",
        dest="permissions",
        help="permission to include; repeatable (default: agents:register)",
    )
    parser.add_argument("--ttl", type=int, default=3600, help="lifetime in seconds (default: 3600)")
    args = parser.parse_args(argv)
    try:
        token = issue(args.subject, args.permissions or DEFAULT_PERMISSIONS, args.ttl, get_settings())
    except ValueError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    print(token)
    return 0


if __name__ == "__main__":
    sys.exit(main())
