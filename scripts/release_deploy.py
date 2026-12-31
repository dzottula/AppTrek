"""Resumable production release deployment with safe interruption and recovery.

Runs on the Docker host that serves the installation. The release directory is
built only from an accepted public main commit (see scripts/release_prepare.py)
and contains release.json, image.tar, web.tar, SHA256SUMS and compose files.

Deployment always keeps a verified pre-upgrade PostgreSQL dump. Migration is
applied first, then verified from the *new* image, and only afterwards are the
api/worker containers and the static web tree switched. Every completed phase
is persisted in deploy-state.json, so an interrupted run can be resumed without
downgrading the schema. `recover` never touches data silently: it stops api and
worker, saves a post-upgrade dump, restores the verified pre-upgrade dump and
returns the previous image and web tree. It prints where the post-upgrade dump
is so changes made after the upgrade are not lost.
"""
import argparse
import ctypes
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import shutil
import subprocess as sp
import sys
import tarfile
import time
import urllib.request

PHASES = ("prepared", "migrated", "switched_backend", "done", "recovering", "rolled_back")
SHA = re.compile(r"^[0-9a-f]{40}$")
HEAD = re.compile(r"^([0-9A-Za-z_.-]+) \(head\)$")


class DeployError(RuntimeError):
    pass


def utc_stamp():
    return time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())


def sha256_file(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def write_json(path, data):
    path = Path(path)
    tmp = path.with_name(path.name + ".tmp-" + secrets.token_hex(4))
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        json.dump(data, stream, indent=2, sort_keys=True)
        stream.write("\n")
    os.replace(tmp, path)


def run(cmd, cwd=None, env=None, input_bytes=None, stdout_file=None, check=True):
    full_env = os.environ.copy()
    if env:
        full_env.update(env)
    with_dump = stdout_file is not None
    if with_dump:
        stream = open(stdout_file, "wb")
        proc = sp.run(cmd, cwd=cwd, env=full_env, stdin=sp.DEVNULL,
                      stdout=stream, stderr=sp.PIPE)
        stream.close()
        out = ""
        err = proc.stderr.decode("utf-8", "replace")
    elif input_bytes is not None:
        proc = sp.run(cmd, cwd=cwd, env=full_env, input=input_bytes,
                      stdout=sp.PIPE, stderr=sp.PIPE)
        out = proc.stdout.decode("utf-8", "replace")
        err = proc.stderr.decode("utf-8", "replace")
    else:
        proc = sp.run(cmd, cwd=cwd, env=full_env, stdin=sp.DEVNULL,
                      stdout=sp.PIPE, stderr=sp.PIPE, text=True)
        out = proc.stdout
        err = proc.stderr
    if check and proc.returncode:
        raise DeployError("command failed (%s): %s\n%s" % (proc.returncode, " ".join(cmd), (err or out).strip()[-2000:]))
    return proc.returncode, out, err


def parse_head(text, what):
    found = []
    for line in (text or "").splitlines():
        match = HEAD.match(line.strip())
        if match:
            found.append(match.group(1))
    found = sorted(set(found))
    if len(found) != 1:
        raise DeployError("%s: expected exactly one alembic head, got %r\n%s" % (what, found, text))
    return found[0]


def check_sha(value, what):
    if not SHA.match(value or ""):
        raise DeployError("%s must be a full 40-character lowercase Git SHA, got %r" % (what, value))
    return value


def verify_checksums(release_dir):
    sums = Path(release_dir) / "SHA256SUMS"
    if not sums.is_file():
        raise DeployError("missing SHA256SUMS in " + str(release_dir))
    seen = set()
    for raw in sums.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line:
            continue
        parts = line.split(None, 1)
        if len(parts) != 2:
            raise DeployError("bad SHA256SUMS line: " + line)
        digest, name = parts[0], parts[1].lstrip("*")
        path = Path(release_dir) / name
        if not path.is_file():
            raise DeployError("checksummed file is missing: " + name)
        actual = sha256_file(path)
        if actual != digest:
            raise DeployError("checksum mismatch for %s: %s != %s" % (name, actual, digest))
        seen.add(name)
    for required in ("release.json", "image.tar", "web.tar"):
        if required not in seen:
            raise DeployError("SHA256SUMS must cover " + required)
    return seen


class Host:
    def __init__(self, args):
        self.args = args
        self.project = args.project
        self.env_file = str(Path(args.env_file).resolve())
        self.release_dir = Path(args.release_dir).resolve()
        self.web_dir = Path(args.web_dir).resolve()
        self.backup_dir = Path(args.backup_dir).resolve()
        self.db = args.db_container or self.project + "-db-1"
        self.api = args.api_container or self.project + "-api-1"
        self.worker = args.worker_container or self.project + "-worker-1"
        self.api_url = args.api_url.rstrip("/")
        self.state_file = Path(args.state_file).resolve() if args.state_file else self.release_dir / "deploy-state.json"

    def compose(self, files, revision, arguments, check=True, input_bytes=None, stdout_file=None):
        cmd = ["docker", "compose", "-p", self.project, "--env-file", self.env_file]
        for item in files:
            cmd += ["-f", str(item)]
        cmd += list(arguments)
        return run(cmd, env={"BUILD_REVISION": revision}, check=check,
                   input_bytes=input_bytes, stdout_file=stdout_file)

    def docker(self, *arguments, check=True, input_bytes=None, stdout_file=None):
        return run(["docker", *arguments], check=check, input_bytes=input_bytes, stdout_file=stdout_file)

    def psql(self, sql):
        _, out, _ = self.docker("exec", self.db, "sh", "-ec",
                                'exec psql -X -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"',
                                "_", sql)
        return out.strip()

    def schema(self):
        value = self.psql("SELECT version_num FROM alembic_version")
        lines = [line.strip() for line in value.splitlines() if line.strip()]
        if len(lines) != 1:
            raise DeployError("unexpected alembic_version content: %r" % value)
        return lines[0]

    def container_revision(self, name):
        rc, out, _ = self.docker("inspect", "-f", '{{index .Config.Labels "org.opencontainers.image.revision"}}', name, check=False)
        value = out.strip()
        if rc != 0 or value in ("", "<no value>"):
            raise DeployError("container %s has no image revision label" % name)
        return value

    def image_revision(self, image):
        _, out, _ = self.docker("image", "inspect", "-f", '{{index .Config.Labels "org.opencontainers.image.revision"}}', image)
        return out.strip()

    def container_image(self, name):
        _, out, _ = self.docker("inspect", "-f", "{{.Config.Image}}", name)
        return out.strip()

    def image_heads(self, image):
        _, out, _ = self.docker("run", "--network", "none", "--rm", image, "alembic", "heads")
        return parse_head(out, "heads of image " + image)

    def api_get(self, path):
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(self.api_url + path, timeout=10) as response:
            return json.loads(response.read().decode("utf-8"))

    def api_revision(self):
        return self.api_get("/api/v1/version")["version"]

    def api_ready(self):
        data = self.api_get("/api/v1/ready")
        if data.get("status") != "ready" or data.get("database") != "ok":
            raise DeployError("api readiness check failed: %r" % data)

    def web_revision(self, directory=None):
        path = Path(directory or self.web_dir) / "version.json"
        if not path.is_file():
            return None
        return load_json(path).get("revision")

    def release_files(self):
        files = [self.release_dir / "compose.yaml"]
        candidate = self.release_dir / "candidate.yaml"
        if candidate.is_file():
            files.append(candidate)
        for item in files:
            if not item.is_file():
                raise DeployError("release compose file is missing: " + str(item))
        return files

    def previous_compose_files(self):
        label = '{{index .Config.Labels "com.docker.compose.project.config_files"}}'
        _, out, _ = self.docker("inspect", "-f", label, self.api)
        files = [Path(item.strip()).resolve() for item in out.strip().split(",") if item.strip()]
        if not files:
            raise DeployError("cannot determine compose files of the running api container")
        for item in files:
            if not item.is_file():
                raise DeployError("previous release compose file is missing: " + str(item))
        return [str(item) for item in files]

    def backups(self, prefix, label):
        self.backup_dir.mkdir(parents=True, exist_ok=True)
        stamp = utc_stamp()
        while True:
            name = "%s-%s-%s.dump" % (prefix, stamp, secrets.token_hex(3))
            path = self.backup_dir / name
            try:
                fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                os.close(fd)
                break
            except FileExistsError:
                continue
        self.docker("exec", self.db, "sh", "-ec",
                    'exec pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc', stdout_file=path)
        if path.stat().st_size == 0:
            raise DeployError(label + " dump is empty: " + str(path))
        self.docker("exec", "-i", self.db, "pg_restore", "--list", input_bytes=path.read_bytes())
        digest = sha256_file(path)
        checksum = path.with_name(path.name + ".sha256")
        checksum.write_text("%s  %s\n" % (digest, path.name), encoding="utf-8", newline="\n")
        os.chmod(checksum, 0o600)
        return str(path), digest

    def verify_backup(self, path, digest, label):
        path = Path(path)
        if not path.is_file():
            raise DeployError(label + " backup is missing: " + str(path))
        actual = sha256_file(path)
        if actual != digest:
            raise DeployError(label + " backup checksum mismatch: %s != %s" % (actual, digest))
        self.docker("exec", "-i", self.db, "pg_restore", "--list", input_bytes=path.read_bytes())
        return actual

    def restore_backup(self, path):
        self.docker("exec", self.db, "sh", "-ec",
                    'exec psql -X -q -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 '
                    '-c "DROP DATABASE IF EXISTS \\"$POSTGRES_DB\\" WITH (FORCE)"')
        self.docker("exec", self.db, "sh", "-ec",
                    'exec psql -X -q -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 '
                    '-c "CREATE DATABASE \\"$POSTGRES_DB\\" OWNER \\"$POSTGRES_USER\\""')
        self.docker("exec", "-i", self.db, "sh", "-ec",
                    'exec pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --no-acl --exit-on-error',
                    input_bytes=Path(path).read_bytes())

    def stop_app(self, files, revision):
        self.compose(files, revision, ["stop", "worker", "api"], check=False)

    def start_previous(self, files, revision):
        self.compose(files, revision, ["up", "-d", "--no-deps", "--no-build", "--pull", "never",
                                       "--wait", "--wait-timeout", "120", "api", "worker"])

    def pending_jobs(self):
        try:
            return int(self.psql(
                "SELECT CASE WHEN to_regclass('public.job') IS NULL THEN 0 ELSE "
                "(SELECT count(*) FROM job WHERE status IN ('pending', 'running')) END"))
        except DeployError:
            return 0


def verify_release(host, revision, accepted_main):
    check_sha(revision, "revision")
    check_sha(accepted_main, "accepted main")
    if accepted_main != revision:
        raise DeployError("only an accepted public main commit may be deployed: "
                          "accepted main %s != release revision %s" % (accepted_main, revision))
    verify_checksums(host.release_dir)
    manifest_path = host.release_dir / "release.json"
    manifest = load_json(manifest_path)
    if manifest.get("source") != "origin/main" or manifest.get("clean") is not True:
        raise DeployError("release.json must be built from a clean origin/main checkout")
    if manifest.get("revision") != revision or manifest.get("main_revision") != revision:
        raise DeployError("release.json revision/main_revision do not match " + revision)
    image = manifest.get("image") or ""
    if not image:
        raise DeployError("release.json does not name the backend image")
    host.docker("load", "-i", str(host.release_dir / "image.tar"))
    if host.image_revision(image) != revision:
        raise DeployError("loaded image %s revision label does not match %s" % (image, revision))
    target_head = host.image_heads(image)
    if manifest.get("alembic_head") and manifest["alembic_head"] != target_head:
        raise DeployError("release.json alembic_head %s != image head %s" % (manifest["alembic_head"], target_head))
    web_tar = host.release_dir / "web.tar"
    if not web_tar.is_file():
        raise DeployError("missing web.tar")
    return manifest, image, target_head


def safe_extract(tar_path, destination):
    destination = Path(destination)
    destination.mkdir(parents=True, exist_ok=False)
    with tarfile.open(tar_path) as archive:
        for member in archive.getmembers():
            name = PurePosixPath(member.name)
            if name.is_absolute() or ".." in name.parts:
                raise DeployError("unsafe path in archive: " + member.name)
            if member.issym() or member.islnk():
                raise DeployError("links are not allowed in release archive: " + member.name)
        archive.extractall(destination)
    os.chmod(destination, 0o755)


def merge_missing(source, target):
    for root, dirs, files in os.walk(source):
        relative = Path(root).relative_to(source)
        dest_dir = Path(target) / relative
        dest_dir.mkdir(parents=True, exist_ok=True)
        for name in files:
            src = Path(root) / name
            dst = dest_dir / name
            if not dst.exists():
                shutil.copy2(src, dst)


def exchange_dirs(first, second):
    first, second = Path(first).resolve(), Path(second).resolve()
    if first.parent != second.parent:
        raise DeployError("web and staged web directories must share a parent")
    if sys.platform.startswith("linux"):
        libc = ctypes.CDLL(None, use_errno=True)
        rename_exchange = 2
        if libc.renameat2(-100, os.fsencode(first), -100, os.fsencode(second), rename_exchange) == 0:
            return
    temp = first.parent / (".%s.swap-%s" % (first.name, secrets.token_hex(4)))
    os.rename(first, temp)
    try:
        os.rename(second, first)
    except Exception:
        os.rename(temp, first)
        raise
    os.rename(temp, second)


def stage_web(host, state, revision, web_tar):
    existing = state.get("web_staged")
    if existing and Path(existing).is_dir() and host.web_revision(existing) == revision:
        merge_missing(host.web_dir, existing)
        return existing
    staged = host.web_dir.parent / ("%s.next-%s-%s" % (host.web_dir.name, revision[:7], secrets.token_hex(3)))
    safe_extract(web_tar, staged)
    if host.web_revision(staged) != revision:
        raise DeployError("web.tar version.json does not match " + revision)
    merge_missing(host.web_dir, staged)
    return str(staged)


def new_state(host, args, manifest, target_head):
    return {
        "version": 1,
        "revision": args.revision,
        "accepted_main": args.accepted_main,
        "previous_revision": "",
        "previous_schema": "",
        "previous_compose_files": [],
        "target_schema": target_head,
        "project": host.project,
        "env_file": host.env_file,
        "api_url": host.api_url,
        "release_dir": str(host.release_dir),
        "web_dir": str(host.web_dir),
        "backup_dir": str(host.backup_dir),
        "backup_path": "",
        "backup_sha256": "",
        "web_staged": "",
        "previous_web_revision": "",
        "phase": "prepared",
        "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }


def prepare(host, args, state, previous_revision, target_head):
    if not state["previous_revision"]:
        state["previous_revision"] = previous_revision
        state["previous_schema"] = host.schema()
        state["previous_web_revision"] = host.web_revision()
        state["previous_compose_files"] = host.previous_compose_files()
        if state["previous_revision"] == args.revision:
            raise DeployError("running api already has revision " + args.revision)
        if host.container_revision(host.worker) != previous_revision:
            raise DeployError("worker revision differs from api; inspect before deployment")
        if state["previous_web_revision"] != previous_revision:
            raise DeployError("active web revision %r differs from running api %s" % (state["previous_web_revision"], previous_revision))
        previous_head = host.image_heads(host.container_image(host.api))
        if state["previous_schema"] != previous_head:
            raise DeployError("database schema %s differs from previous image head %s" % (state["previous_schema"], previous_head))
        if host.pending_jobs():
            raise DeployError("pending or running jobs exist; wait for them before switching releases")
        write_json(host.state_file, state)
    else:
        if state["previous_web_revision"] and host.web_revision() not in (
                state["previous_web_revision"], state["revision"], None):
            raise DeployError("unexpected active web revision " + str(host.web_revision()))
    if not state["backup_path"]:
        path, digest = host.backups("pre-" + args.revision[:7], "pre-upgrade")
        state["backup_path"], state["backup_sha256"] = path, digest
        write_json(host.state_file, state)
    else:
        host.verify_backup(state["backup_path"], state["backup_sha256"], "pre-upgrade")
    state["web_staged"] = stage_web(host, state, args.revision, host.release_dir / "web.tar")
    write_json(host.state_file, state)
    print("Backup %s (sha256 %s)" % (state["backup_path"], state["backup_sha256"]))
    print("Web staged at %s" % state["web_staged"])
    return state


def phase_index(name):
    order = ("prepared", "migrated", "switched_backend", "done")
    return order.index(name) if name in order else -1


def migrate_new_image(host, args, state):
    target = state["target_schema"]
    current = host.schema()
    if current != target:
        if current not in (state["previous_schema"], target):
            raise DeployError("database schema %s is neither previous head %s nor target head %s"
                              % (current, state["previous_schema"], target))
        files = host.release_files()
        host.compose(files, args.revision, ["run", "-T", "--rm", "--no-deps", "--pull", "never", "migrate"])
        current = host.schema()
        if current != target:
            raise DeployError("migration finished with schema %s, expected %s" % (current, target))
    else:
        print("Schema is already at target head %s; resuming after migration" % target)
    _, out, _ = host.compose(host.release_files(), args.revision,
                             ["run", "-T", "--rm", "--no-deps", "--pull", "never",
                              "migrate", "alembic", "current"])
    if parse_head(out, "alembic current in new image") != target:
        raise DeployError("new image does not report target head %s" % target)
    print("Migration verified in new image: %s (head)" % target)


def switch_backend(host, args, state, image):
    files = host.release_files()
    host.compose(files, args.revision, ["up", "-d", "--no-deps", "--no-build", "--pull", "never",
                                        "--wait", "--wait-timeout", "120", "api", "worker"])
    for name in (host.api, host.worker):
        actual = host.container_revision(name)
        if actual != args.revision:
            raise DeployError("container %s revision %s != %s" % (name, actual, args.revision))
    if host.image_revision(image) != args.revision:
        raise DeployError("running image label does not match release")
    if host.api_revision() != args.revision:
        raise DeployError("api reports revision %s, expected %s" % (host.api_revision(), args.revision))
    host.api_ready()
    _, current, _ = host.docker("exec", host.api, "alembic", "current")
    if parse_head(current, "alembic current in new api container") != state["target_schema"]:
        raise DeployError("new api container does not report target schema head")
    _, heads, _ = host.docker("exec", host.api, "alembic", "heads")
    if parse_head(heads, "alembic heads in new api container") != state["target_schema"]:
        raise DeployError("new api container has a different alembic head")
    print("Backend switched to %s, schema %s" % (args.revision, state["target_schema"]))


def switch_web(host, args, state):
    current = host.web_revision()
    staged = Path(state["web_staged"])
    if current == args.revision:
        print("Web already at target revision")
        return
    if current != state["previous_web_revision"]:
        raise DeployError("unexpected active web revision " + str(current))
    if host.web_revision(staged) != args.revision:
        raise DeployError("staged web directory no longer contains target revision")
    exchange_dirs(host.web_dir, staged)
    if host.web_revision(host.web_dir) != args.revision:
        raise DeployError("web switch did not activate target revision")
    if host.web_revision(staged) != state["previous_web_revision"]:
        raise DeployError("previous web tree was not preserved in " + str(staged))
    print("Web switched atomically; previous tree kept at %s" % staged)


def deploy(host, args):
    state = None
    if host.state_file.is_file():
        state = load_json(host.state_file)
        if state.get("revision") != args.revision:
            raise DeployError("release state belongs to revision %s; refusing to mix releases"
                              % state.get("revision"))
        if state.get("phase") == "rolled_back":
            archived = host.state_file.with_name(host.state_file.stem + ".rolled-back-%s.json" % utc_stamp())
            os.replace(host.state_file, archived)
            state = None
        elif state.get("phase") == "recovering":
            raise DeployError("recovery was interrupted; finish recovery before deploying")
        elif state.get("phase") == "done":
            if host.api_revision() != args.revision or host.web_revision() != args.revision:
                raise DeployError("state says done but live revision differs; inspect manually")
            print("Release %s is already active" % args.revision)
            return

    manifest, image, target_head = verify_release(host, args.revision, args.accepted_main)
    if state is None:
        state = new_state(host, args, manifest, target_head)
        previous_revision = host.container_revision(host.api)
    else:
        previous_revision = state["previous_revision"]
    state = prepare(host, args, state, previous_revision, target_head)
    if args.stop_after == "prepared":
        print("Stopped after prepared; state is resumable in " + str(host.state_file))
        return

    if phase_index(state["phase"]) < phase_index("migrated"):
        migrate_new_image(host, args, state)
        state["phase"] = "migrated"
        state["migrated_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        write_json(host.state_file, state)
    if args.stop_after == "migrate":
        print("Stopped after migrate; old containers remain on previous release, state is resumable")
        return

    if phase_index(state["phase"]) < phase_index("switched_backend"):
        switch_backend(host, args, state, image)
        state["phase"] = "switched_backend"
        state["switched_backend_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        write_json(host.state_file, state)
    if args.stop_after == "switched":
        print("Stopped after backend switch; web is still previous, state is resumable")
        return

    switch_web(host, args, state)
    state["phase"] = "done"
    state["completed_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    write_json(host.state_file, state)
    print("Deployment active: %s (%s)" % (args.revision, state["target_schema"]))


def recover(host, args):
    if not host.state_file.is_file():
        raise DeployError("no deployment state at " + str(host.state_file))
    state = load_json(host.state_file)
    if state.get("phase") in ("prepared",):
        raise DeployError("nothing has been migrated yet; no recovery is necessary")
    if state.get("phase") == "rolled_back":
        print("Release already rolled back to %s" % state.get("previous_revision"))
        return
    if not state.get("previous_revision") or not state.get("backup_path"):
        raise DeployError("state has no previous release or pre-upgrade backup")
    if args.confirm_backup != state.get("backup_sha256"):
        raise DeployError("pass --confirm-backup <sha256> matching the pre-upgrade backup: %s"
                          % state.get("backup_sha256"))
    host.verify_backup(state["backup_path"], state["backup_sha256"], "pre-upgrade")

    target = state["revision"]
    previous = state["previous_revision"]
    current_files = host.release_files()
    host.stop_app(current_files, target)

    if state.get("phase") != "recovering" or not state.get("post_upgrade_dump"):
        path, digest = host.backups("post-" + target[:7], "post-upgrade")
        state["post_upgrade_dump"] = path
        state["post_upgrade_sha256"] = digest
        state["phase"] = "recovering"
        state["recovery_started_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        write_json(host.state_file, state)
    else:
        host.verify_backup(state["post_upgrade_dump"], state["post_upgrade_sha256"], "post-upgrade")

    host.restore_backup(state["backup_path"])
    restored = host.schema()
    if restored != state["previous_schema"]:
        raise DeployError("restored schema %s != previous schema %s" % (restored, state["previous_schema"]))

    current_web = host.web_revision()
    staged = Path(state["web_staged"])
    if current_web == target:
        if not staged.is_dir() or host.web_revision(staged) != state["previous_web_revision"]:
            raise DeployError("previous web tree is not available in " + str(staged))
        exchange_dirs(host.web_dir, staged)
    elif current_web != state["previous_web_revision"]:
        raise DeployError("unexpected web revision during recovery: %r" % current_web)
    if host.web_revision() != state["previous_web_revision"]:
        raise DeployError("web rollback did not restore previous revision")

    host.start_previous(state["previous_compose_files"], previous)
    if host.container_revision(host.api) != previous or host.container_revision(host.worker) != previous:
        raise DeployError("previous api/worker containers were not restored")
    if host.api_revision() != previous:
        raise DeployError("api reports %s, expected previous %s" % (host.api_revision(), previous))
    host.api_ready()

    state["phase"] = "rolled_back"
    state["rolled_back_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    write_json(host.state_file, state)
    print("Recovered to %s, schema %s." % (previous, state["previous_schema"]))
    print("Post-upgrade data changes were saved before restore:")
    print("  dump:   %s" % state["post_upgrade_dump"])
    print("  sha256: %s" % state["post_upgrade_sha256"])
    print("Changes written after the pre-upgrade backup are not in the live database; merge them from that dump if needed.")


def status(host, args):
    state = load_json(host.state_file) if host.state_file.is_file() else {}
    print(json.dumps({
        "state": state,
        "api_container_revision": host.container_revision(host.api),
        "web_revision": host.web_revision(),
        "schema": host.schema(),
    }, indent=2, sort_keys=True))


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", default="apptrek")
    parser.add_argument("--env-file", default="/mnt/data/apptrek/src/.env")
    parser.add_argument("--web-dir", default="/mnt/data/apptrek/web")
    parser.add_argument("--backup-dir", default="/mnt/data/apptrek/backups")
    parser.add_argument("--api-url", default="http://127.0.0.1:8000")
    parser.add_argument("--db-container")
    parser.add_argument("--api-container")
    parser.add_argument("--worker-container")
    parser.add_argument("--state-file")
    sub = parser.add_subparsers(dest="command", required=True)

    deploy_parser = sub.add_parser("deploy", help="deploy or resume a release")
    deploy_parser.add_argument("release_dir")
    deploy_parser.add_argument("--revision", required=True)
    deploy_parser.add_argument("--accepted-main", required=True,
                               help="full SHA of the accepted public main commit (git rev-parse origin/main)")
    deploy_parser.add_argument("--stop-after", choices=("prepared", "migrate", "switched"),
                               help="stop after a phase and leave a resumable state (drills)")

    recover_parser = sub.add_parser("recover", help="safely return to the previous release")
    recover_parser.add_argument("release_dir")
    recover_parser.add_argument("--confirm-backup", required=True,
                                help="sha256 of the pre-upgrade backup from deploy-state.json")

    status_parser = sub.add_parser("status", help="show release state and live revisions")
    status_parser.add_argument("release_dir")
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    host = Host(args)
    try:
        if args.command == "deploy":
            deploy(host, args)
        elif args.command == "recover":
            recover(host, args)
        else:
            status(host, args)
    except DeployError as error:
        print("ERROR: " + str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
