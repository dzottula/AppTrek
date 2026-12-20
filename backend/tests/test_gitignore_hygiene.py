"""Hygiene of ``.gitignore`` and the Git-tracked tree (AT-001).

Regression test promised in ``TZ-02.1_VERDICT.md``: the mandatory ignore
patterns for secrets and local artifacts must never silently disappear from
the root ``.gitignore``, and no secret-like file may ever be tracked by Git.
Pure file reading and ``git ls-files``; no database required.
"""

import fnmatch
import subprocess
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
GITIGNORE_PATH = REPO_ROOT / ".gitignore"

MANDATORY_PATTERNS = (
    ".env",
    ".env.*",
    "!.env.example",
    "ghtoken.txt",
    "*.pat",
    "*.token",
    "*.log",
    ".venv/",
    "node_modules/",
    ".hermes/",
)

SECRET_LIKE_BASENAME_GLOBS = ("*.pem", "*.key", "ghtoken.txt")
FORBIDDEN_DIR_COMPONENTS = {".venv", "node_modules", ".hermes"}


def test_gitignore_mandatory_patterns() -> None:
    rules = {
        line.strip()
        for line in GITIGNORE_PATH.read_text(encoding="utf-8").splitlines()
    }
    missing = [pattern for pattern in MANDATORY_PATTERNS if pattern not in rules]
    assert not missing, f".gitignore lost mandatory patterns: {missing}"


def _tracked_files() -> list[str]:
    try:
        result = subprocess.run(
            ["git", "ls-files", "-z"],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=True,
        )
    except (OSError, subprocess.CalledProcessError) as exc:
        pytest.skip(f"git ls-files is not available: {exc}")
    return [name for name in result.stdout.split("\0") if name]


def test_no_secret_like_files_tracked() -> None:
    offenders = []
    for raw in _tracked_files():
        posix = raw.replace("\\", "/")
        basename = posix.rsplit("/", 1)[-1]
        if basename == ".env" or (
            basename.startswith(".env.") and basename != ".env.example"
        ):
            offenders.append(posix)
            continue
        if any(fnmatch.fnmatch(basename, glob) for glob in SECRET_LIKE_BASENAME_GLOBS):
            offenders.append(posix)
            continue
        if any(part in FORBIDDEN_DIR_COMPONENTS for part in posix.split("/")):
            offenders.append(posix)
    assert not offenders, f"secret-like files are tracked by Git: {offenders}"
