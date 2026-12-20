"""Verified GitHub adapter (ТЗ-03 stage 3).

The adapter is the only code that talks to GitHub. It never trusts a report
from an executor: every claim is turned into a request, the response is
normalised, and an append-only ``git_fact`` row is written with the fetch time
and the observed sha. A missing response yields ``unknown`` (or an error code),
never a silent success.

Security properties:

* the token is decrypted in memory from ``token_encrypted`` for one request and
  is never placed in a fact, audit entry or log;
* redirects are never followed, so an allowlisted host cannot bounce the
  request (and the bearer token) to another origin;
* only the configured ``api_base_url`` is contacted; plain HTTP is limited to
  hosts in the installation egress allowlist;
* at most one retry, and only for a 5xx response.
"""

from __future__ import annotations

import hashlib
import json
import re
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from urllib.parse import quote, urlsplit

import httpx
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import Settings
from app.core.errors import DomainError
from app.models.repository import GitFact, Publication, RepositoryBinding
from app.models.task import Task
from app.models.work import Submission
from app.security.crypto import SecretCipherError, decrypt_secret_any
from app.services.gateway import (
    EgressTarget,
    _host_allowed,
    _http_client,
    parse_egress_allowlist,
    resolve_egress,
)

ERROR_UNREACHABLE = "github_unreachable"
ERROR_AUTH = "github_auth_failed"
ERROR_NOT_FOUND = "github_not_found"
ERROR_RATE_LIMITED = "github_rate_limited"
ERROR_INVALID = "github_invalid_response"
ERROR_TOKEN = "github_token_invalid"

FAILED_CONCLUSIONS = frozenset(
    {
        "failure",
        "timed_out",
        "cancelled",
        "action_required",
        "startup_failure",
        "stale",
    }
)
PENDING_STATUSES = frozenset(
    {"queued", "in_progress", "waiting", "requested", "pending"}
)
SUCCESS_CONCLUSIONS = frozenset({"success", "neutral", "skipped"})

# ``checks_state`` stored in ``publication`` is constrained by the database;
# a richer verdict from the Actions fallback is normalised before persistence.
PUBLICATION_STATE = {
    "passed": "success",
    "failed": "failure",
    "absent": "unknown",
    "pending": "pending",
    "success": "success",
    "failure": "failure",
    "unknown": "unknown",
}


def publication_checks_state(state: str | None) -> str:
    return PUBLICATION_STATE.get(state or "", "unknown")


def _now() -> datetime:
    return datetime.now(timezone.utc)


# --- Egress validation -----------------------------------------------------


def _invalid_base_url(message: str) -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="invalid_base_url",
        message=message,
        reasons=[
            {
                "check": "egress",
                "decision": "deny",
                "reason_code": "invalid_base_url",
                "message": message,
            }
        ],
    )


def validate_github_base_url(base_url: str, settings: Settings) -> str:
    """Validate the GitHub endpoint without requiring live DNS.

    ``https`` is allowed for ``api.github.com`` and for explicitly allowlisted
    hosts (GitHub Enterprise). Plain ``http`` is allowed only for allowlisted
    hosts such as a local test double. Embedded credentials and other schemes
    are rejected. DNS is intentionally not resolved so configuration does not
    depend on network access.
    """

    raw = (base_url or settings.github_default_api_base_url or "").strip()
    parts = urlsplit(raw)
    if parts.scheme not in ("http", "https"):
        raise _invalid_base_url(
            "api_base_url must use https (http only for allowlisted hosts)"
        )
    host = parts.hostname
    if not host:
        raise _invalid_base_url("api_base_url must contain a host")
    if parts.username or parts.password:
        raise _invalid_base_url("api_base_url must not embed credentials")
    try:
        port = parts.port or (443 if parts.scheme == "https" else 80)
    except ValueError as exc:
        raise _invalid_base_url("api_base_url has an invalid port") from exc

    allowlist = parse_egress_allowlist(settings.gateway_egress_allowlist)
    if (
        parts.scheme == "https"
        and host.lower() != "api.github.com"
        and not _host_allowed(host, port, allowlist)
    ):
        raise _invalid_base_url(
            "https api_base_url host must be api.github.com or allowlisted"
        )

    # Resolve and pin every address; a public GitHub host that points at a
    # private/metadata address must not be contacted.
    resolve_egress(raw, settings)
    return raw.rstrip("/")


# --- Fact journal ----------------------------------------------------------


def _clip(value, depth: int = 0):
    """Bound a payload so a hostile diff cannot bloat the database."""

    if depth > 4:
        return None
    if isinstance(value, str):
        return value[:2000]
    if isinstance(value, bool) or value is None:
        return value
    if isinstance(value, (int, float)):
        return value
    if isinstance(value, list):
        return [_clip(item, depth + 1) for item in value[:100]]
    if isinstance(value, dict):
        return {
            str(key)[:100]: _clip(item, depth + 1)
            for key, item in list(value.items())[:100]
        }
    return str(value)[:2000]


def record_fact(
    db: Session,
    *,
    project_id: uuid.UUID,
    kind: str,
    subject: str,
    payload: dict,
    ok: bool,
    error_code: str | None,
) -> GitFact:
    fact = GitFact(
        id=uuid.uuid4(),
        project_id=project_id,
        kind=kind,
        subject=(subject or "")[:255],
        payload=_clip(payload or {}),
        fetched_at=_now(),
        ok=ok,
        error_code=error_code,
    )
    db.add(fact)
    db.flush()
    return fact


def failed_check_names(db: Session, publication: Publication) -> list[str]:
    fact = db.execute(
        select(GitFact)
        .where(
            GitFact.project_id == publication.project_id,
            GitFact.kind == "checks",
            GitFact.subject == publication.head_sha,
        )
        .order_by(GitFact.fetched_at.desc())
        .limit(1)
    ).scalar_one_or_none()
    if fact is None or not isinstance(fact.payload, dict):
        return []
    names = fact.payload.get("failed_names")
    if not isinstance(names, list):
        return []
    return [str(name)[:120] for name in names][:20]


# --- HTTP client -----------------------------------------------------------


@dataclass
class _Http:
    response: httpx.Response | None
    error_code: str | None


def _error_for_response(response: httpx.Response) -> str:
    if response.status_code == 403 and response.headers.get(
        "x-ratelimit-remaining"
    ) == "0":
        return ERROR_RATE_LIMITED
    if response.status_code in (401, 403):
        return ERROR_AUTH
    if response.status_code == 404:
        return ERROR_NOT_FOUND
    if response.status_code == 429:
        return ERROR_RATE_LIMITED
    if response.status_code >= 500:
        return ERROR_UNREACHABLE
    return ERROR_INVALID


class _Client:
    def __init__(
        self,
        binding: RepositoryBinding,
        settings: Settings,
        transport: httpx.BaseTransport | None,
    ) -> None:
        validated = validate_github_base_url(
            binding.api_base_url or settings.github_default_api_base_url,
            settings,
        )
        self.target: EgressTarget = resolve_egress(validated, settings)
        self.base_url = self.target.base_url
        self.timeout = min(settings.github_timeout_seconds, 10)
        self.transport = transport
        self.headers = {
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "AppTrek-GitHub-Adapter",
        }
        if binding.token_encrypted:
            try:
                token = decrypt_secret_any(settings, binding.token_encrypted)
            except SecretCipherError as exc:
                raise DomainError(
                    status_code=409,
                    reason_code=ERROR_TOKEN,
                    message="the stored GitHub token cannot be decrypted",
                ) from exc
            self.headers["Authorization"] = f"Bearer {token}"

    def get(self, path: str, params: dict | None = None) -> _Http:
        url = f"{self.base_url}{path}"
        for attempt in (1, 2):
            try:
                with _http_client(
                    self.target,
                    timeout=self.timeout,
                    transport=self.transport,
                ) as client:
                    response = client.get(
                        url, headers=self.headers, params=params
                    )
            except httpx.TimeoutException:
                return _Http(None, ERROR_UNREACHABLE)
            except httpx.HTTPError:
                return _Http(None, ERROR_UNREACHABLE)
            if 300 <= response.status_code < 400:
                # Never follow a redirect, even to the same origin: the token
                # must only ever reach the configured endpoint.
                return _Http(None, ERROR_INVALID)
            if response.status_code >= 500 and attempt == 1:
                continue
            return _Http(response, None)
        return _Http(None, ERROR_UNREACHABLE)


def _parse(response: httpx.Response):
    try:
        body = response.json()
    except ValueError:
        return None
    return body


def _is_missing_commit_response(response: httpx.Response) -> bool:
    """GitHub reports an unknown sha (or unrelated history) as ``422`` with a
    human-readable ``message``.

    That is a *fact* — the commit/ancestor is absent — not a malformed response.
    ``github_invalid_response`` is therefore reserved for unreadable JSON and
    structure, while these 422s become ``github_not_found``.
    """

    if response.status_code != 422:
        return False
    body = _parse(response)
    if not isinstance(body, dict):
        return False
    message = body.get("message")
    if not isinstance(message, str):
        return False
    text = message.lower()
    return (
        "no commit found" in text
        or "no common ancestor" in text
        or "not found" in text
    )


def _repo_path(binding: RepositoryBinding, suffix: str) -> str:
    owner = quote(binding.owner, safe="")
    name = quote(binding.name, safe="")
    return f"/repos/{owner}/{name}{suffix}"


def _fail(
    db: Session,
    binding: RepositoryBinding,
    *,
    kind: str,
    subject: str,
    payload: dict,
    error_code: str,
) -> dict:
    record_fact(
        db,
        project_id=binding.project_id,
        kind=kind,
        subject=subject,
        payload=payload,
        ok=False,
        error_code=error_code,
    )
    result = {
        "ok": False,
        "error_code": error_code,
    }
    result.update(payload)
    return result


# --- Public observations ---------------------------------------------------


def fetch_commit(
    db: Session,
    binding: RepositoryBinding,
    sha: str,
    *,
    settings: Settings,
    transport: httpx.BaseTransport | None = None,
) -> dict:
    subject = (sha or "")[:255]
    client = _Client(binding, settings, transport)
    suffix = f"/commits/{quote(sha or '', safe='')}"
    http = client.get(_repo_path(binding, suffix))
    if http.error_code:
        return _fail(
            db,
            binding,
            kind="commit",
            subject=subject,
            payload={"exists": False},
            error_code=http.error_code,
        )
    response = http.response
    assert response is not None
    if response.status_code >= 400:
        code = (
            ERROR_NOT_FOUND
            if _is_missing_commit_response(response)
            else _error_for_response(response)
        )
        return _fail(
            db,
            binding,
            kind="commit",
            subject=subject,
            payload={"exists": False},
            error_code=code,
        )
    body = _parse(response)
    if not isinstance(body, dict) or not isinstance(body.get("sha"), str):
        return _fail(
            db,
            binding,
            kind="commit",
            subject=subject,
            payload={"exists": False},
            error_code=ERROR_INVALID,
        )
    commit = body.get("commit") if isinstance(body.get("commit"), dict) else {}
    message = commit.get("message") if isinstance(commit.get("message"), str) else ""
    author = commit.get("author") if isinstance(commit.get("author"), dict) else {}
    tree = commit.get("tree") if isinstance(commit.get("tree"), dict) else {}
    parents: list[str] = []
    raw_parents = body.get("parents")
    if isinstance(raw_parents, list):
        for parent in raw_parents[:2]:
            if isinstance(parent, dict) and isinstance(parent.get("sha"), str):
                parents.append(parent["sha"])
    result = {
        "ok": True,
        "error_code": None,
        "exists": True,
        "sha": body["sha"],
        "parents": parents,
        "message_subject": (message.splitlines()[0] if message else "")[:255],
        "author_date": author.get("date")
        if isinstance(author.get("date"), str)
        else None,
        "tree_sha": tree.get("sha") if isinstance(tree.get("sha"), str) else None,
    }
    record_fact(
        db,
        project_id=binding.project_id,
        kind="commit",
        subject=subject,
        payload=result,
        ok=True,
        error_code=None,
    )
    return result


def compare(
    db: Session,
    binding: RepositoryBinding,
    base: str,
    head: str,
    *,
    settings: Settings,
    transport: httpx.BaseTransport | None = None,
) -> dict:
    subject = f"{base}...{head}"[:255]
    client = _Client(binding, settings, transport)
    suffix = (
        f"/compare/{quote(base or '', safe='')}..."
        f"{quote(head or '', safe='')}"
    )
    http = client.get(_repo_path(binding, suffix))
    empty = {
        "status": None,
        "ahead_by": 0,
        "behind_by": 0,
        "files_changed": 0,
        "additions": 0,
        "deletions": 0,
        "truncated": False,
        "files": [],
        "merge_base_sha": None,
        "base_commit_sha": None,
        "head_commit_sha": None,
    }
    if http.error_code:
        return _fail(
            db,
            binding,
            kind="compare",
            subject=subject,
            payload=empty,
            error_code=http.error_code,
        )
    response = http.response
    assert response is not None
    if response.status_code >= 400:
        return _fail(
            db,
            binding,
            kind="compare",
            subject=subject,
            payload=empty,
            error_code=(
                ERROR_NOT_FOUND
                if _is_missing_commit_response(response)
                else _error_for_response(response)
            ),
        )
    body = _parse(response)
    if not isinstance(body, dict):
        return _fail(
            db,
            binding,
            kind="compare",
            subject=subject,
            payload=empty,
            error_code=ERROR_INVALID,
        )
    status = body.get("status")
    if status not in ("identical", "ahead", "behind", "diverged"):
        return _fail(
            db,
            binding,
            kind="compare",
            subject=subject,
            payload=empty,
            error_code=ERROR_INVALID,
        )
    files = body.get("files") if isinstance(body.get("files"), list) else []
    filenames = [
        item.get("filename")
        for item in files[:100]
        if isinstance(item, dict) and isinstance(item.get("filename"), str)
    ]
    files_changed = len(files)
    truncated = len(filenames) < files_changed or files_changed >= settings.github_max_diff_files
    merge_base = (
        body.get("merge_base_commit")
        if isinstance(body.get("merge_base_commit"), dict)
        else {}
    )
    base_commit = (
        body.get("base_commit")
        if isinstance(body.get("base_commit"), dict)
        else {}
    )
    head_commit = (
        body.get("head_commit")
        if isinstance(body.get("head_commit"), dict)
        else {}
    )
    result = {
        "ok": True,
        "error_code": None,
        "status": status,
        "ahead_by": int(body.get("ahead_by") or 0),
        "behind_by": int(body.get("behind_by") or 0),
        "files_changed": files_changed,
        "additions": int(body.get("additions") or 0),
        "deletions": int(body.get("deletions") or 0),
        "truncated": truncated,
        "files": filenames,
        "merge_base_sha": merge_base.get("sha")
        if isinstance(merge_base.get("sha"), str)
        else None,
        "base_commit_sha": base_commit.get("sha")
        if isinstance(base_commit.get("sha"), str)
        else None,
        "head_commit_sha": head_commit.get("sha")
        if isinstance(head_commit.get("sha"), str)
        else None,
    }
    record_fact(
        db,
        project_id=binding.project_id,
        kind="compare",
        subject=subject,
        payload=result,
        ok=True,
        error_code=None,
    )
    return result


def _checks_state(
    total: int, runs: list[dict]
) -> tuple[str, list[str]]:
    if total == 0:
        return "unknown", []
    failed: list[str] = []
    pending = False
    unknown = False
    for run in runs:
        name = run.get("name") if isinstance(run.get("name"), str) else "check"
        conclusion = run.get("conclusion")
        status = run.get("status")
        if conclusion in FAILED_CONCLUSIONS:
            failed.append(name)
        elif conclusion is None or status in PENDING_STATUSES:
            pending = True
        elif conclusion not in SUCCESS_CONCLUSIONS:
            unknown = True
    if failed:
        return "failure", failed
    if pending:
        return "pending", []
    if unknown or total != len(runs):
        return "unknown", []
    return "success", []


def _actions_state(
    total: int, runs: list[dict]
) -> tuple[str, list[str]]:
    """Map GitHub Actions workflow runs to a CI verdict.

    Unlike the Checks API, an empty Actions result is a distinct fact
    (``absent``), not ``unknown``: there simply is no workflow to report. It is
    deliberately *not* ``passed`` — no response never means green.
    """

    if total == 0:
        return "absent", []
    if not runs:
        return "unknown", []
    failed: list[str] = []
    pending = False
    unknown = False
    for run in runs:
        name = (
            run.get("name")
            if isinstance(run.get("name"), str)
            else "workflow"
        )
        conclusion = run.get("conclusion")
        status = run.get("status")
        if conclusion in FAILED_CONCLUSIONS:
            failed.append(name)
        elif conclusion in SUCCESS_CONCLUSIONS:
            continue
        elif conclusion is None or status in PENDING_STATUSES:
            pending = True
        else:
            unknown = True
    if failed:
        return "failed", failed
    if pending:
        return "pending", []
    if unknown or total != len(runs):
        return "unknown", []
    return "passed", []


def _checks_via_actions(
    db: Session,
    binding: RepositoryBinding,
    client: _Client,
    sha: str,
    subject: str,
) -> dict:
    """Fallback CI verdict through the Actions API.

    A fine-grained GitHub PAT cannot carry the ``Checks`` permission at all, so
    ``/commits/{sha}/check-runs`` answers ``403``. That denial is *not* a green
    verdict; the workflow runs for the exact ``head_sha`` are inspected instead.
    The result is tagged ``source="actions"`` so a fact or the UI can tell where
    the verdict came from. A transport/HTTP failure here yields ``unknown`` with
    the previous error code, never ``passed``.
    """

    empty = {
        "state": "unknown",
        "total": 0,
        "failed_names": [],
        "source": "actions",
    }
    http = client.get(
        _repo_path(binding, "/actions/runs"),
        params={"head_sha": sha or "", "per_page": 100},
    )
    if http.error_code:
        return _fail(
            db,
            binding,
            kind="checks",
            subject=subject,
            payload=empty,
            error_code=http.error_code,
        )
    response = http.response
    assert response is not None
    if response.status_code >= 400:
        return _fail(
            db,
            binding,
            kind="checks",
            subject=subject,
            payload=empty,
            error_code=_error_for_response(response),
        )
    body = _parse(response)
    if not isinstance(body, dict):
        return _fail(
            db,
            binding,
            kind="checks",
            subject=subject,
            payload=empty,
            error_code=ERROR_INVALID,
        )
    raw_runs = body.get("workflow_runs")
    runs = (
        [run for run in raw_runs if isinstance(run, dict)]
        if isinstance(raw_runs, list)
        else []
    )
    total = body.get("total_count")
    if not isinstance(total, int):
        total = len(runs)
    state, failed_names = _actions_state(total, runs)
    result = {
        "ok": True,
        "error_code": None,
        "state": state,
        "total": total,
        "failed_names": failed_names,
        "source": "actions",
    }
    record_fact(
        db,
        project_id=binding.project_id,
        kind="checks",
        subject=subject,
        payload=result,
        ok=True,
        error_code=None,
    )
    return result


def checks(
    db: Session,
    binding: RepositoryBinding,
    sha: str,
    *,
    settings: Settings,
    transport: httpx.BaseTransport | None = None,
) -> dict:
    """Observe CI for an exact ``sha``.

    The Checks API is asked first (``source="checks"``). When it is forbidden —
    a fine-grained PAT has no ``Checks`` permission — the Actions API is used as
    a fallback (``source="actions"``) with the richer verdict ``passed`` /
    ``failed`` / ``pending`` / ``absent`` / ``unknown``. An ``absent`` verdict
    means there are simply no workflow runs for this commit; it is deliberately
    kept distinct from ``passed`` so an unprotected branch with no CI still
    requires a manual merge instead of being treated as green. A missing answer
    (network, 5xx, unreadable body) is always ``unknown``/an error code, never
    a silent success.
    """

    subject = (sha or "")[:255]
    client = _Client(binding, settings, transport)
    suffix = f"/commits/{quote(sha or '', safe='')}/check-runs"
    http = client.get(_repo_path(binding, suffix), params={"per_page": 100})
    empty = {
        "state": "unknown",
        "total": 0,
        "failed_names": [],
        "source": "checks",
    }
    if http.error_code:
        return _fail(
            db,
            binding,
            kind="checks",
            subject=subject,
            payload=empty,
            error_code=http.error_code,
        )
    response = http.response
    assert response is not None
    if _error_for_response(response) == ERROR_AUTH:
        # No ``checks`` permission (or a rejected token): try the Actions API
        # rather than treating the 403 as a green result.
        return _checks_via_actions(db, binding, client, sha, subject)
    if response.status_code >= 400:
        return _fail(
            db,
            binding,
            kind="checks",
            subject=subject,
            payload=empty,
            error_code=(
                ERROR_NOT_FOUND
                if _is_missing_commit_response(response)
                else _error_for_response(response)
            ),
        )
    body = _parse(response)
    if not isinstance(body, dict):
        return _fail(
            db,
            binding,
            kind="checks",
            subject=subject,
            payload=empty,
            error_code=ERROR_INVALID,
        )
    raw_runs = body.get("check_runs")
    runs = (
        [run for run in raw_runs if isinstance(run, dict)]
        if isinstance(raw_runs, list)
        else []
    )
    total = body.get("total_count")
    if not isinstance(total, int):
        total = len(runs)
    state, failed_names = _checks_state(total, runs)
    result = {
        "ok": True,
        "error_code": None,
        "state": state,
        "total": total,
        "failed_names": failed_names,
        "source": "checks",
    }
    record_fact(
        db,
        project_id=binding.project_id,
        kind="checks",
        subject=subject,
        payload=result,
        ok=True,
        error_code=None,
    )
    return result


def branch_protection(
    db: Session,
    binding: RepositoryBinding,
    branch: str,
    *,
    settings: Settings,
    transport: httpx.BaseTransport | None = None,
) -> dict:
    subject = (branch or "")[:255]
    client = _Client(binding, settings, transport)
    suffix = f"/branches/{quote(branch or '', safe='')}/protection"
    http = client.get(_repo_path(binding, suffix))
    unprotected = {
        "protected": False,
        "required_checks": [],
        "required_reviews": 0,
        "weak_protection": True,
    }
    if http.error_code:
        return _fail(
            db,
            binding,
            kind="branch_protection",
            subject=subject,
            payload=unprotected,
            error_code=http.error_code,
        )
    response = http.response
    assert response is not None
    if response.status_code == 404:
        # No protection is a successful observation, not a transport error.
        record_fact(
            db,
            project_id=binding.project_id,
            kind="branch_protection",
            subject=subject,
            payload=unprotected,
            ok=True,
            error_code=None,
        )
        return {"ok": True, "error_code": None, **unprotected}
    if response.status_code >= 400:
        return _fail(
            db,
            binding,
            kind="branch_protection",
            subject=subject,
            payload=unprotected,
            error_code=_error_for_response(response),
        )
    body = _parse(response)
    if not isinstance(body, dict):
        return _fail(
            db,
            binding,
            kind="branch_protection",
            subject=subject,
            payload=unprotected,
            error_code=ERROR_INVALID,
        )
    required: list[str] = []
    status_checks = body.get("required_status_checks")
    if isinstance(status_checks, dict):
        raw_checks = status_checks.get("checks")
        if isinstance(raw_checks, list):
            for item in raw_checks:
                if isinstance(item, dict) and isinstance(
                    item.get("context"), str
                ):
                    required.append(item["context"])
        raw_contexts = status_checks.get("contexts")
        if isinstance(raw_contexts, list):
            for item in raw_contexts:
                if isinstance(item, str) and item not in required:
                    required.append(item)
    reviews = body.get("required_pull_request_reviews")
    required_reviews = 0
    if isinstance(reviews, dict):
        count = reviews.get("required_approving_review_count")
        if isinstance(count, int):
            required_reviews = count
    result = {
        "ok": True,
        "error_code": None,
        "protected": True,
        "required_checks": required,
        "required_reviews": required_reviews,
        "weak_protection": len(required) == 0 or required_reviews < 1,
    }
    record_fact(
        db,
        project_id=binding.project_id,
        kind="branch_protection",
        subject=subject,
        payload=result,
        ok=True,
        error_code=None,
    )
    return result


def pull_request(
    db: Session,
    binding: RepositoryBinding,
    number: int,
    *,
    settings: Settings,
    transport: httpx.BaseTransport | None = None,
) -> dict:
    subject = str(number)
    client = _Client(binding, settings, transport)
    http = client.get(_repo_path(binding, f"/pulls/{number}"))
    empty = {
        "number": number,
        "state": None,
        "merged": None,
        "merge_commit_sha": None,
        "head_sha": None,
        "base_ref": None,
        "title": None,
        "merged_at": None,
    }
    if http.error_code:
        return _fail(
            db,
            binding,
            kind="pull_request",
            subject=subject,
            payload=empty,
            error_code=http.error_code,
        )
    response = http.response
    assert response is not None
    if response.status_code >= 400:
        return _fail(
            db,
            binding,
            kind="pull_request",
            subject=subject,
            payload=empty,
            error_code=_error_for_response(response),
        )
    body = _parse(response)
    if not isinstance(body, dict):
        return _fail(
            db,
            binding,
            kind="pull_request",
            subject=subject,
            payload=empty,
            error_code=ERROR_INVALID,
        )
    head = body.get("head") if isinstance(body.get("head"), dict) else {}
    base = body.get("base") if isinstance(body.get("base"), dict) else {}
    result = {
        "ok": True,
        "error_code": None,
        "number": body.get("number", number),
        "state": body.get("state"),
        "merged": body.get("merged"),
        "merge_commit_sha": body.get("merge_commit_sha"),
        "head_sha": head.get("sha"),
        "base_ref": base.get("ref"),
        "title": body.get("title"),
        "merged_at": body.get("merged_at"),
    }
    record_fact(
        db,
        project_id=binding.project_id,
        kind="pull_request",
        subject=subject,
        payload=result,
        ok=True,
        error_code=None,
    )
    return result


def test_access(
    db: Session,
    binding: RepositoryBinding,
    *,
    settings: Settings,
    transport: httpx.BaseTransport | None = None,
) -> dict:
    """Read the base branch as a cheap, token-exercising access check."""

    result = fetch_commit(
        db,
        binding,
        binding.base_branch,
        settings=settings,
        transport=transport,
    )
    return {
        "ok": result["ok"],
        "error_code": result["error_code"],
        "branch": binding.base_branch,
        "sha": result.get("sha"),
    }


def submission_head_sha(submission: Submission | None) -> str | None:
    """The executor-reported commit, read from the immutable submission row."""

    if submission is None:
        return None
    payload = submission.payload if isinstance(submission.payload, dict) else {}
    value = payload.get("head_sha") or payload.get("head")
    if isinstance(value, str) and value.strip():
        return value.strip()[:64]
    return None


def base_sha(
    db: Session,
    binding: RepositoryBinding,
    *,
    settings: Settings,
    transport: httpx.BaseTransport | None = None,
) -> str | None:
    """Current head of the bound base branch, or ``None`` when unobservable."""

    result = fetch_commit(
        db,
        binding,
        binding.base_branch,
        settings=settings,
        transport=transport,
    )
    if result.get("ok") and result.get("exists"):
        return result.get("sha")
    return None


def repository_identity(binding: RepositoryBinding) -> dict:
    # Never disclose provider credentials or the private API endpoint.
    fields = [str(binding.id), binding.provider, binding.api_base_url,
              binding.owner, binding.name, binding.base_branch]
    return {
        "id": str(binding.id), "provider": binding.provider,
        "owner": binding.owner, "name": binding.name, "base_branch": binding.base_branch,
        "fingerprint": hashlib.sha256(json.dumps(fields).encode()).hexdigest(),
    }


def require_same_repository(binding: RepositoryBinding | None, snapshot: dict | None) -> None:
    if snapshot and (not binding or not binding.is_enabled
                     or snapshot.get("fingerprint") != repository_identity(binding)["fingerprint"]):
        raise DomainError(status_code=409, reason_code="repository_changed",
                          message="the repository binding changed after authorization")


def review_comparison(
    db: Session,
    binding: RepositoryBinding,
    submission: Submission,
    *,
    settings: Settings,
    transport: httpx.BaseTransport | None = None,
) -> dict:
    """Compare resolved base to immutable submission, separately from merge checks."""
    require_same_repository(binding, submission.repository_snapshot)
    payload = submission.payload if isinstance(submission.payload, dict) else {}
    head = payload.get("head_sha") or payload.get("head")
    if not isinstance(head, str) or not re.fullmatch(r"[a-fA-F0-9]{40}", head):
        raise DomainError(status_code=409, reason_code="full_sha_required",
                          message="review comparison requires a full commit SHA")
    head = head.lower()
    args = {"settings": settings, "transport": transport}
    base = base_sha(db, binding, **args)
    commit = fetch_commit(db, binding, head, **args)
    if (not base or not re.fullmatch(r"[a-fA-F0-9]{40}", base)
            or not commit.get("ok") or commit.get("sha") != head):
        raise DomainError(status_code=409, reason_code="commit_unverified",
                          message="cannot confirm exact base and submission commits")
    comparison = compare(db, binding, base, head, **args)
    checks_result = checks(db, binding, head, **args)
    url = None
    if (comparison.get("ok") and binding.api_base_url.rstrip("/") == "https://api.github.com"
            and all(re.fullmatch(r"[a-zA-Z0-9_-][a-zA-Z0-9_.-]*", part)
                    for part in (binding.owner, binding.name))):
        url = f"https://github.com/{binding.owner}/{binding.name}/compare/{base}...{head}"
    return {
        "submission_id": str(submission.id), "base_sha": base, "head_sha": head,
        "base_branch": binding.base_branch, "compare": comparison,
        "checks": checks_result, "url": url,
    }


def resolve_publication(
    db: Session,
    binding: RepositoryBinding,
    task: Task,
    merged_sha: str,
    *,
    settings: Settings,
    transport: httpx.BaseTransport | None = None,
    reviewed_head_sha: str | None = None,
    base_sha_at_create: str | None = None,
    task_files: list[str] | None = None,
    pr_number: int | None = None,
) -> dict:
    """Check that ``merged_sha`` really contains the reviewed work.

    Containment in the base branch is necessary but not sufficient: the commit
    must also descend from the reviewed head (merge commit) or carry exactly the
    same tree (squash/rebase). A stale base or a mismatched pull request is
    reported explicitly instead of being silently accepted.
    """

    del task  # the observation is derived from the binding snapshot only
    merged_sha = (merged_sha or "").strip()
    base_branch = binding.base_branch
    reviewed = (reviewed_head_sha or merged_sha).strip()
    proof: dict = {
        "kind": None,
        "reviewed_head_sha": reviewed,
        "merged_sha": merged_sha,
        "task_files": sorted(set(task_files or [])),
        "pr_number": pr_number,
    }
    result = {
        "status": "unconfirmed",
        "reason_code": None,
        "merged_sha": merged_sha,
        "reviewed_head_sha": reviewed,
        "branch": None,
        "base_branch": base_branch,
        "commit_found": False,
        "checks_state": "unknown",
        "failed_names": [],
        "compare_status": None,
        "weak_protection": True,
        "manual_merge_required": True,
        "warning": None,
        "ancestry_proof": proof,
        "base_sha_at_confirm": None,
        "base_drift": False,
        "pr_number": pr_number,
    }

    commit = fetch_commit(
        db, binding, merged_sha, settings=settings, transport=transport
    )
    if not commit["ok"]:
        result["reason_code"] = commit["error_code"] or ERROR_UNREACHABLE
        return result
    if not commit.get("exists"):
        result["reason_code"] = "publication_not_observed"
        result["compare_status"] = "missing"
        return result
    result["commit_found"] = True

    comparison = compare(
        db,
        binding,
        merged_sha,
        base_branch,
        settings=settings,
        transport=transport,
    )
    if not comparison["ok"]:
        result["reason_code"] = comparison["error_code"] or ERROR_UNREACHABLE
        return result
    result["compare_status"] = comparison["status"]
    if comparison["status"] == "diverged":
        result["reason_code"] = "rebase_required"
        return result
    if comparison["status"] not in ("ahead", "identical"):
        result["reason_code"] = "publication_not_observed"
        return result

    current_base = base_sha(
        db, binding, settings=settings, transport=transport
    )
    result["base_sha_at_confirm"] = current_base
    proof["base_sha_at_create"] = base_sha_at_create
    proof["base_sha_at_confirm"] = current_base
    if (
        base_sha_at_create
        and current_base
        and base_sha_at_create != current_base
    ):
        drift = compare(
            db,
            binding,
            base_sha_at_create,
            current_base,
            settings=settings,
            transport=transport,
        )
        drift_files = set(drift.get("files") or []) if drift.get("ok") else set()
        overlap = drift_files.intersection(task_files or [])
        proof["base_drift"] = True
        proof["drift_files"] = sorted(drift_files)
        result["base_drift"] = True
        if overlap:
            proof["overlap_files"] = sorted(overlap)
            result["reason_code"] = "rebase_required"
            return result

    if reviewed == merged_sha:
        proof["kind"] = "identical"
        proof["reviewed_tree_sha"] = commit.get("tree_sha")
        proof["merged_tree_sha"] = commit.get("tree_sha")
    else:
        reviewed_commit = fetch_commit(
            db, binding, reviewed, settings=settings, transport=transport
        )
        if not reviewed_commit.get("ok"):
            result["reason_code"] = (
                reviewed_commit.get("error_code") or ERROR_UNREACHABLE
            )
            return result
        if not reviewed_commit.get("exists"):
            result["reason_code"] = "publication_unverified"
            return result
        ancestry = compare(
            db,
            binding,
            reviewed,
            merged_sha,
            settings=settings,
            transport=transport,
        )
        proof["ancestry_compare_status"] = ancestry.get("status")
        proof["merge_base_sha"] = ancestry.get("merge_base_sha")
        proof["reviewed_tree_sha"] = reviewed_commit.get("tree_sha")
        proof["merged_tree_sha"] = commit.get("tree_sha")
        if (
            ancestry.get("ok")
            and ancestry.get("status") == "ahead"
            and ancestry.get("merge_base_sha") == reviewed
        ):
            proof["kind"] = "merge_commit"
        elif (
            proof["reviewed_tree_sha"]
            and proof["merged_tree_sha"]
            and proof["reviewed_tree_sha"] == proof["merged_tree_sha"]
        ):
            proof["kind"] = "tree_equivalent"
        else:
            result["reason_code"] = "merge_mismatch"
            return result

    if pr_number is not None:
        pull = pull_request(
            db, binding, pr_number, settings=settings, transport=transport
        )
        if not pull["ok"]:
            result["reason_code"] = pull.get("error_code") or ERROR_UNREACHABLE
            return result
        proof["pull_request_head_sha"] = pull.get("head_sha")
        proof["pull_request_merged"] = pull.get("merged")
        if pull.get("head_sha") != reviewed:
            result["reason_code"] = "pull_request_mismatch"
            return result

    check_result = checks(
        db, binding, merged_sha, settings=settings, transport=transport
    )
    if check_result["ok"]:
        # Normalise a richer verdict (Actions fallback) to the database
        # vocabulary used by ``publication.checks_state``.
        result["checks_state"] = publication_checks_state(check_result["state"])
        result["failed_names"] = check_result["failed_names"]
    protection = branch_protection(
        db, binding, base_branch, settings=settings, transport=transport
    )
    if protection["ok"]:
        result["weak_protection"] = bool(protection["weak_protection"])
    result["manual_merge_required"] = result["weak_protection"]
    if result["weak_protection"]:
        result["warning"] = "weak_protection"
    result["status"] = "confirmed"
    result["reason_code"] = None
    return result


# --- Persistence helpers ---------------------------------------------------


def find_publication(
    db: Session, *, task_id: uuid.UUID, merged_sha: str
) -> Publication | None:
    return db.execute(
        select(Publication).where(
            Publication.task_id == task_id,
            Publication.merged_sha == merged_sha,
        )
    ).scalar_one_or_none()


def latest_publication(
    db: Session, *, task_id: uuid.UUID
) -> Publication | None:
    return db.execute(
        select(Publication)
        .where(Publication.task_id == task_id)
        .order_by(
            Publication.confirmed_at.desc().nulls_last(),
            Publication.id.desc(),
        )
        .limit(1)
    ).scalar_one_or_none()


def latest_submission(db: Session, *, task_id: uuid.UUID) -> Submission | None:
    return db.execute(
        select(Submission)
        .join(Task, Task.id == Submission.task_id)
        .where(Submission.task_id == task_id, Submission.team_revision == Task.team_revision)
        .order_by(Submission.created_at.desc(), Submission.id.desc())
        .limit(1)
    ).scalar_one_or_none()


def create_publication(
    db: Session,
    *,
    task: Task,
    binding: RepositoryBinding,
    submission: Submission | None,
    merged_sha: str,
    reviewed_head_sha: str,
    branch: str,
    method: str,
    checks_state: str,
    actor_id: uuid.UUID,
    now: datetime,
    state: str = "confirmed",
    repo_full_name: str | None = None,
    base_branch_snapshot: str | None = None,
    base_sha_at_create: str | None = None,
    base_sha_at_confirm: str | None = None,
    ancestry_proof: dict | None = None,
    deadline_at: datetime | None = None,
    reason: str | None = None,
    assignment_id: uuid.UUID | None = None,
) -> Publication:
    publication = Publication(
        id=uuid.uuid4(),
        project_id=task.project_id,
        task_id=task.id,
        submission_id=submission.id if submission is not None else None,
        assignment_id=assignment_id,
        spec_revision_id=(
            submission.spec_revision_id if submission is not None else None
        ),
        branch=branch,
        head_sha=reviewed_head_sha,
        base_branch=binding.base_branch,
        merged_sha=merged_sha,
        reviewed_head_sha=reviewed_head_sha,
        repo_full_name=repo_full_name
        or f"{binding.owner}/{binding.name}",
        base_branch_snapshot=base_branch_snapshot or binding.base_branch,
        base_sha_at_create=base_sha_at_create,
        base_sha_at_confirm=base_sha_at_confirm,
        ancestry_proof=ancestry_proof,
        deadline_at=deadline_at,
        reason=reason,
        confirmed_at=now if state == "confirmed" else None,
        confirmed_by=actor_id if state == "confirmed" else None,
        method=method,
        checks_state=checks_state,
        state=state,
    )
    db.add(publication)
    db.flush()
    return publication
