"""Minimal external harness client for AppTrek REST L1 (ТЗ-03 D1).

Dependency-free on purpose: the harness is an external process and AppTrek never
runs it. Put the real token in the environment, never in Git.

    set APPTREK_URL=http://127.0.0.1:8000
    set APPTREK_HARNESS_TOKEN=ap_...
    python scripts/harness_example.py list
    python scripts/harness_example.py claim <assignment_id> --version 1
    python scripts/harness_example.py submit <assignment_id> --version 2 \
        --branch feature/at-123 --head-sha <sha> --criterion unit-tests=passed
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
import uuid

SCOPES = [
    "assignment:read",
    "assignment:claim",
    "submission:write",
    "blocker:write",
    "review:request",
]


def _base_url() -> str:
    return os.environ.get("APPTREK_URL", "http://127.0.0.1:8000").rstrip("/")


def _token() -> str:
    token = os.environ.get("APPTREK_HARNESS_TOKEN", "").strip()
    if not token:
        sys.exit(
            "APPTREK_HARNESS_TOKEN is not set; issue a project token first"
        )
    return token


def _request(
    method: str,
    path: str,
    *,
    body: dict | None = None,
    idempotent: bool = False,
) -> dict:
    headers = {
        "Authorization": f"Bearer {_token()}",
        "Accept": "application/json",
    }
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode("utf-8")
    if idempotent:
        headers["Idempotency-Key"] = os.environ.get("APPTREK_IDEMPOTENCY_KEY") or uuid.uuid4().hex
    request = urllib.request.Request(
        f"{_base_url()}{path}", data=data, headers=headers, method=method
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            raw = response.read()
    except urllib.error.HTTPError as error:
        payload = error.read().decode("utf-8", "replace")
        sys.exit(f"HTTP {error.code}: {payload}")
    except urllib.error.URLError as error:
        sys.exit(f"network error: {error.reason}")
    return json.loads(raw) if raw else {}


def _print(payload: dict) -> None:
    print(json.dumps(payload, indent=2, sort_keys=True))


def _parse_criteria(values: list[str] | None) -> list[dict]:
    criteria = []
    for value in values or []:
        try:
            key, status = value.split("=", 1)
        except ValueError:
            sys.exit(f"criterion must be key=status, got {value!r}")
        criteria.append({"key": key, "status": status})
    return criteria


def cmd_list(_args) -> None:
    _print(_request("GET", "/api/v1/harness/assignments"))


def cmd_get(args) -> None:
    _print(
        _request("GET", f"/api/v1/harness/assignments/{args.assignment_id}")
    )


def cmd_status(args) -> None:
    _print(
        _request(
            "GET",
            f"/api/v1/harness/assignments/{args.assignment_id}/status",
        )
    )


def cmd_claim(args) -> None:
    body = {"version": args.version}
    if getattr(args, "work_started", False):
        body["work_started"] = True
    _print(
        _request(
            "POST",
            f"/api/v1/harness/assignments/{args.assignment_id}/{args.command}",
            body=body,
            idempotent=True,
        )
    )


def cmd_submit(args) -> None:
    criteria = _parse_criteria(args.criterion)
    evidence = [
        {
            "kind": entry.split(":", 1)[0],
            "uri_or_text": entry.split(":", 1)[1]
            if ":" in entry
            else entry,
            "criterion": item["key"],
            "status": item["status"],
        }
        for item, entry in zip(criteria, args.evidence or [])
    ]
    _print(
        _request(
            "POST",
            f"/api/v1/harness/assignments/{args.assignment_id}/submissions",
            body={
                "version": args.version,
                "branch": args.branch,
                "head_sha": args.head_sha,
                "summary": args.summary,
                "criteria": criteria,
                "evidence": evidence,
            },
            idempotent=True,
        )
    )


def cmd_blocker(args) -> None:
    _print(
        _request(
            "POST",
            f"/api/v1/harness/assignments/{args.assignment_id}/blockers",
            body={
                "version": args.version,
                "reason": args.reason,
                "needs_human": not args.no_human,
                "links": args.link or [],
            },
            idempotent=True,
        )
    )


def cmd_review(args) -> None:
    _print(
        _request(
            "POST",
            f"/api/v1/harness/submissions/{args.submission_id}/review",
            body={"version": args.version},
            idempotent=True,
        )
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("list", help="pull active assignments")
    sub.add_parser("scopes", help="print the harness scope set")

    get = sub.add_parser("get", help="get one assignment")
    get.add_argument("assignment_id")

    status = sub.add_parser("status", help="assignment waiting status")
    status.add_argument("assignment_id")

    claim = sub.add_parser("claim", help="atomically claim an assignment")
    claim.add_argument("assignment_id")
    claim.add_argument("--version", type=int, required=True)

    renew = sub.add_parser("renew", help="extend an active lease at the current revision")
    renew.add_argument("assignment_id")
    renew.add_argument("--version", type=int, required=True)
    renew.add_argument("--work-started", action="store_true", help="record that execution has begun")

    submit = sub.add_parser("submit", help="submit branch and head SHA")
    submit.add_argument("assignment_id")
    submit.add_argument("--version", type=int, required=True)
    submit.add_argument("--branch", required=True)
    submit.add_argument("--head-sha", required=True)
    submit.add_argument("--summary", default=None)
    submit.add_argument(
        "--criterion",
        action="append",
        metavar="KEY=STATUS",
        help="report a spec criterion; repeat as needed",
    )
    submit.add_argument(
        "--evidence",
        action="append",
        metavar="KIND:TEXT",
        help="evidence for the matching criterion, in the same order",
    )

    blocker = sub.add_parser("blocker", help="report a blocker")
    blocker.add_argument("assignment_id")
    blocker.add_argument("--version", type=int, required=True)
    blocker.add_argument("--reason", required=True)
    blocker.add_argument("--link", action="append")
    blocker.add_argument("--no-human", action="store_true")

    review = sub.add_parser("review", help="request an independent review")
    review.add_argument("submission_id")
    review.add_argument("--version", type=int, required=True)
    return parser


def main() -> None:
    args = build_parser().parse_args()
    if args.command == "scopes":
        _print({"scopes": SCOPES})
        return
    handlers = {
        "list": cmd_list,
        "get": cmd_get,
        "status": cmd_status,
        "claim": cmd_claim,
        "renew": cmd_claim,
        "submit": cmd_submit,
        "blocker": cmd_blocker,
        "review": cmd_review,
    }
    handlers[args.command](args)


if __name__ == "__main__":
    main()
