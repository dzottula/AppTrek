"""Standalone, single-use AppTrek L1 document integrity check. No code checkout.

Run on the external executor only. Inputs are data, never shell commands.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
import uuid
from urllib.parse import urlsplit


# Fixed program. The guest receives only pairs of revision IDs and UTF-8 text.
GUEST = """
import hashlib, json, os, sys
if os.getuid() == 0 or not (os.statvfs('/').f_flag & os.ST_RDONLY):
    sys.exit(2)
if set(os.listdir('/sys/class/net')) - {'lo'} or any(k.startswith('APPTREK_') for k in os.environ):
    sys.exit(3)
lines = []
for key, content in json.load(sys.stdin):
    lines.append(key + ':' + hashlib.sha256(content.encode('utf-8')).hexdigest())
print(hashlib.sha256(chr(10).join(sorted(lines)).encode('ascii')).hexdigest())
"""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def digest_in_container(image, entries):
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", image):
        raise ValueError("use a pinned local image ID")
    name = "apptrek-preflight-" + uuid.uuid4().hex
    # Neither the runtime client nor the guest receives application credentials.
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("APPTREK_")}
    command = [
        "docker", "run", "--rm", "--pull=never", "--name", name,
        "--network=none", "--read-only", "--cap-drop=ALL", "--ipc=none",
        "--security-opt=no-new-privileges", "--user=65534:65534",
        "--memory=96m", "--memory-swap=96m", "--cpus=0.5", "--pids-limit=16",
        "--log-driver=none", "--entrypoint=/usr/local/bin/python", "-i",
        image, "-I", "-B", "-S", "-c", GUEST,
    ]
    try:
        process = subprocess.run(
            command, input=json.dumps(entries, ensure_ascii=False).encode("utf-8"),
            capture_output=True, timeout=20, env=env,
        )
    except subprocess.TimeoutExpired:
        subprocess.run(["docker", "rm", "-f", name], capture_output=True, timeout=10, env=env)
        raise
    digest = process.stdout.strip()
    if process.returncode or not re.fullmatch(rb"[0-9a-f]{64}", digest):
        raise ValueError("isolated check failed")
    return digest.decode("ascii")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", required=True, type=uuid.UUID)
    parser.add_argument("--assignment", required=True, type=uuid.UUID)
    parser.add_argument("--version", required=True, type=int)
    parser.add_argument("--image", required=True)
    args = parser.parse_args()
    base = os.environ["APPTREK_URL"].rstrip("/")
    parts = urlsplit(base)
    if (not parts.hostname or parts.username is not None or parts.password is not None
            or parts.query or parts.fragment or parts.path
            or not (parts.scheme == "https" or (
                parts.scheme == "http" and parts.hostname in ("localhost", "127.0.0.1", "::1")
            ))):
        raise ValueError("expected HTTPS or loopback origin")
    token = os.environ.pop("APPTREK_HARNESS_TOKEN")
    if not token.startswith("ap_") or not re.fullmatch(r"sha256:[0-9a-f]{64}", args.image):
        raise ValueError("check token and image")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    path = f"{base}/api/v1/harness/assignments/{args.assignment}"

    def request(suffix="", body=None):
        headers = {"Authorization": "Bearer " + token, "Accept": "application/json"}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers.update({"Content-Type": "application/json", "Idempotency-Key": uuid.uuid4().hex})
        req = urllib.request.Request(path + suffix, data=data, headers=headers)
        for attempt in range(2):
            try:
                with opener.open(req, timeout=10) as response:
                    raw = response.read(16 * 1024 * 1024 + 1)
                    if len(raw) > 16 * 1024 * 1024:
                        raise ValueError("response too large")
                    return json.loads(raw)["assignment"]
            except urllib.error.HTTPError:
                raise
            except (TimeoutError, ConnectionError):
                if attempt:
                    raise

    def valid(item):
        return (item["project_id"] == str(args.project) and item["id"] == str(args.assignment)
                and item["task"]["state"] == "in_progress" and not item["task"]["archived"])

    work = request()
    if (not valid(work) or not work["token_bound_to_assignment"]
            or work["status"] != "open" or work["version"] != args.version
            or work["blockers"] or not work["spec_revision"]):
        raise ValueError("assignment not ready")
    spec = work["spec_revision"]
    claimed = request("/claim", {"version": args.version})
    if (not valid(claimed) or claimed["status"] != "claimed"
            or claimed["claim_spec_revision_id"] != spec["id"]
            or claimed["version"] != args.version + 1):
        raise ValueError("unexpected claim")
    renewed = request("/renew", {"version": claimed["version"]})
    if not valid(renewed) or renewed["claim_spec_revision_id"] != spec["id"]:
        raise ValueError("lost revision")
    entries = [(spec["id"], spec["body"])]
    for doc in work["context_documents"]:
        revision = doc["latest_revision"]
        entries.append((revision["id"], revision["content"]))
    digest = digest_in_container(args.image, entries)
    result = request("/preflight", {
        "version": renewed["version"], "spec_revision_id": spec["id"], "manifest_sha256": digest,
    })
    if not valid(result) or result["status"] != "open" or result["version"] != renewed["version"] + 1:
        raise ValueError("unexpected confirmation")
    print(json.dumps({"assignment_id": result["id"], "version": result["version"],
                      "sha256": digest, "documents": len(entries) - 1, "status": "recorded"}))


if __name__ == "__main__":
    try:
        main()
    except urllib.error.HTTPError as error:
        sys.exit(f"Preflight refused (HTTP {error.code}). Check current assignment status.")
    except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f"Preflight stopped ({type(error).__name__}). Check assignment status before retrying.")
