"""Operator maintenance for chat attachment storage (UX-CHAT-02 E1).

Run against the maintenance environment of the installation::

    python -m app.cli.attachments purge --dry-run
    python -m app.cli.attachments purge

``purge`` removes staged attachments (rows with no message) whose staging
deadline has passed together with their files, then removes stored files
under ``Settings.attachments_dir`` that no ``attachment`` row claims — for
example files left behind when a project was deleted and its rows cascaded
away. Only the production layout ``<attachments_dir>/<project uuid>/<attachment
uuid>.bin`` is touched: other extensions, unexpected directories and stray
files are counted as ignored and never deleted. Rows whose file is missing
are counted in ``missing_files`` and kept, so a repeated run converges.

``--dry-run`` reports the same JSON summary without deleting anything. The
summary on stdout holds counters only (``expired_removed``,
``orphans_removed``, ``missing_files``, ``ignored_files``, ``dry_run``).
No server processes are started; pass the database connection through
``DATABASE_URL`` and the storage root through ``ATTACHMENTS_DIR``.

Exit codes: ``0`` success, ``1`` failed (database error), ``2`` invalid
configuration.
"""

from __future__ import annotations

import argparse
import json
import sys

from pydantic import ValidationError
from sqlalchemy.exc import SQLAlchemyError

from app.config import Settings
from app.db import build_engine, build_sessionmaker
from app.services import attachments

EXIT_OK = 0
EXIT_FAILED = 1
EXIT_USAGE = 2


def purge(settings: Settings, *, dry_run: bool) -> dict:
    """Run the purge (or the dry run) and return the JSON summary."""
    engine = build_engine(settings.database_url)
    try:
        session_factory = build_sessionmaker(engine)
        with session_factory() as db:
            expired_removed = attachments.purge_expired_all(
                db, settings, dry_run=dry_run)
            orphans = attachments.purge_orphan_files(db, settings, dry_run=dry_run)
            if dry_run:
                db.rollback()
            else:
                db.commit()
        return {
            "expired_removed": expired_removed,
            "orphans_removed": orphans["orphans_removed"],
            "missing_files": orphans["missing_files"],
            "ignored_files": orphans["ignored_files"],
            "dry_run": dry_run,
        }
    finally:
        engine.dispose()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m app.cli.attachments",
        description="Maintenance for chat attachment storage.",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)
    purge_parser = subparsers.add_parser(
        "purge",
        help="delete expired staged attachments and orphaned files",
    )
    purge_parser.add_argument(
        "--dry-run",
        action="store_true",
        help="only count what would be removed; change nothing",
    )
    args = parser.parse_args(argv)

    try:
        settings = Settings()
    except ValidationError as exc:
        fields = ", ".join(
            ".".join(str(part) for part in error["loc"]) for error in exc.errors()
        )
        print(f"error: invalid configuration ({fields})", file=sys.stderr)
        return EXIT_USAGE
    if args.command != "purge":  # unreachable while only one subcommand exists
        parser.error(f"unknown command: {args.command}")
        return EXIT_USAGE

    try:
        summary = purge(settings, dry_run=args.dry_run)
    except SQLAlchemyError as exc:
        print(
            f"error: database operation failed ({type(exc).__name__})",
            file=sys.stderr,
        )
        return EXIT_FAILED

    print(json.dumps(summary, sort_keys=True))
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
