"""Operator commands. Run on the server, never exposed over HTTP.

    python -m app.cli reset-password someone@example.com

Prints a one-time password to stdout (and nothing else on success), signs the account out of every
device, and records an audit row. Give the password to the user over a trusted channel; they should
change it immediately with POST /api/v1/auth/change-password.
"""

import argparse
import sys

from app.database.session import SessionLocal
from app.services import auth_service


def reset_password(email: str) -> int:
    with SessionLocal() as db:
        password = auth_service.operator_reset_password(db, email)
    if password is None:
        print("No account with that email.", file=sys.stderr)
        return 1
    print(password)
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m app.cli", description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    reset = sub.add_parser("reset-password", help="set a random one-time password for an account")
    reset.add_argument("email")
    args = parser.parse_args(argv)
    if args.command == "reset-password":
        return reset_password(args.email)
    return 2


if __name__ == "__main__":
    sys.exit(main())
