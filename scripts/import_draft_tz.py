"""Import a trusted JSON draft manifest using the project documents API."""
import argparse
import hashlib
import json
import os
import pathlib
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def _base_url() -> str:
    return os.environ.get("APPTREK_URL", "http://127.0.0.1:8000").rstrip("/")


def _token() -> str:
    token = os.environ.get("APPTREK_TOKEN", "").strip()
    if not token:
        sys.exit("set APPTREK_TOKEN to a token with documents:write")
    return token


def _request(method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = urllib.request.Request(
        f"{_base_url()}{path}",
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {_token()}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=60) as response:
            return response.status, json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        raw = error.read().decode("utf-8") or "{}"
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError:
            payload = {"raw": raw}
        return error.code, payload


def _file_metadata(local_docs: pathlib.Path, name: str) -> tuple[str, str | None]:
    content = (local_docs / name).read_text(encoding="utf-8")
    digest = hashlib.sha256(content.encode("utf-8")).hexdigest()
    title = None
    for line in content.splitlines():
        if line.startswith("# "):
            title = line[2:].strip()[:500]
            break
    return digest, title


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--project-id",
        default=os.environ.get("APPTREK_PROJECT_ID", ""),
        help="target project UUID (or APPTREK_PROJECT_ID)",
    )
    parser.add_argument(
        "--source-root",
        default=os.environ.get("APPTREK_SOURCE_ROOT", "/docs"),
        help="AppTrek-backend path to the document directory",
    )
    parser.add_argument(
        "--local-docs",
        default=None,
        help="optional local directory used for titles and sha256",
    )
    parser.add_argument(
        "--batch",
        default="draft-import",
        help="import_batch label stored on every document",
    )
    parser.add_argument("--manifest", type=pathlib.Path, required=True,
                        help="JSON array of [key, relative Markdown path, dependency keys]")
    args = parser.parse_args()
    base = urllib.parse.urlsplit(_base_url())
    if not base.hostname or base.username or base.password or base.query or base.fragment:
        parser.error("invalid API URL")
    if base.scheme != "https" and not (base.scheme == "http" and base.hostname in
                                       ("localhost", "127.0.0.1", "::1")):
        parser.error("HTTPS is required outside loopback")
    if not args.project_id:
        sys.exit("pass --project-id or set APPTREK_PROJECT_ID")

    local_docs = (
        pathlib.Path(args.local_docs).expanduser() if args.local_docs else None
    )
    source_root = args.source_root.rstrip("/")

    documents = []
    args.project_id = str(uuid.UUID(args.project_id))
    for key, name, dependencies in json.loads(args.manifest.read_text(encoding="utf-8")):
        path = pathlib.PurePosixPath(name)
        if path.is_absolute() or ".." in path.parts or ":" in name or chr(92) in name or path.suffix != ".md":
            parser.error("expected a relative Markdown path")
        if local_docs and not (local_docs / name).resolve().is_relative_to(local_docs.resolve()):
            parser.error("document outside local root")
        item: dict = {
            "key": key,
            "dependency_keys": dependencies,
            "source_path": f"{source_root}/{name}",
        }
        if local_docs is not None:
            try:
                digest, title = _file_metadata(local_docs, name)
            except OSError as error:
                sys.exit(f"cannot read {local_docs / name}: {error}")
            item["sha256"] = digest
            if title:
                item["title"] = title
        documents.append(item)

    status, payload = _request(
        "POST",
        f"/api/v1/projects/{args.project_id}/documents/import",
        {
            "kind": "draft_tz",
            "import_batch": args.batch,
            "documents": documents,
        },
    )
    print("Document import HTTP status", status)
    return 0 if status < 400 else 1


if __name__ == "__main__":
    raise SystemExit(main())
