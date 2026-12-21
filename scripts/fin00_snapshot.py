"""Encrypted PostgreSQL and instance snapshot. Recovery never starts a worker."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import secrets
import subprocess as sp
import time

GPG = [os.getenv("APPTREK_GPG", "gpg"), "--no-options", "--batch",
       "--no-symkey-cache", "--pinentry-mode", "loopback"]


def gpg_path(path):
    # Git for Windows bundles an MSYS GnuPG that expects POSIX paths.
    converter = Path(GPG[0]).with_name("cygpath.exe")
    if os.name == "nt" and converter.is_absolute() and converter.is_file():
        return output(str(converter), "-u", str(path.resolve()))
    return str(path.resolve())


def checksum(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


FILES = ("db.dump.gpg", "runtime.gpg", "instance.tar.gpg", "images.tar.gpg", "inventory", "images")
SQL = r"""
SET timezone='UTC';
SELECT format('SELECT %L, count(*), encode(sha256(convert_to(coalesce(string_agg(h, %L ORDER BY h), %L), %L)), %L) FROM (SELECT encode(sha256(convert_to(row_to_json(t)::text, %L)), %L) h FROM public.%I t) r',
 tablename, '', '', 'UTF8', 'hex', 'UTF8', 'hex', tablename)
FROM pg_tables WHERE schemaname='public' ORDER BY tablename
\gexec
"""
# Row hashes include IDs, references, ciphertext and document bodies. No raw rows leave psql.
def output(*args, data=None):
    return sp.check_output(args, input=data).decode().strip()


def pipe(left, right, dest=None):
    with sp.Popen(left, stdout=sp.PIPE) as src:
        with sp.Popen(right, stdin=src.stdout, stdout=dest) as dst:
            src.stdout.close()
            if dst.wait() or src.wait():
                raise RuntimeError("pipeline failed")


def psql(db):
    return ["docker", "exec", "-i", db, "sh", "-ec",
            'exec psql -X -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"']


def image(container):
    return output("docker", "inspect", "-f", "{{.Image}}", container)


def backup():
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    folder = args.store / stamp
    folder.mkdir(mode=0o700)

    key = args.keys / stamp
    with key.open("x", newline="\n") as f:
        f.write(secrets.token_hex(32) + "\n")

    def save(name, command):
        pipe(command, GPG + ["--homedir", gpg_path(args.keys), "--passphrase-file", gpg_path(key), "--symmetric", "--cipher-algo", "AES256",
                             "--compress-algo", "none", "-o", gpg_path(folder / (name + ".gpg"))])

    images = [image(args.api), image(args.db)]
    if image(args.worker) != images[0]:
        raise RuntimeError("separate worker image requires inventory")
    # Keep one read-only transaction open until the custom dump has imported its snapshot.
    with sp.Popen(psql(args.db), stdin=sp.PIPE, stdout=sp.PIPE, text=True) as session:
        session.stdin.write("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\n"
                            "SELECT pg_export_snapshot();\n")
        session.stdin.flush()
        snap = session.stdout.readline().strip()
        if not re.fullmatch("[0-9A-Fa-f-]+", snap):
            session.stdin.close()
            raise RuntimeError("no snapshot")
        try:
            save("db.dump", ["docker", "exec", args.db, "sh", "-ec",
                  'exec pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB" --snapshot="$1"',
                  "dump", snap])
            digest, _ = session.communicate(SQL + "\nROLLBACK;\n")
            if session.returncode or not digest.strip():
                raise RuntimeError("inventory failed")
        finally:
            session.stdin.close()
    (folder / "inventory").write_bytes(digest.encode())
    (folder / "images").write_text("\n".join(images) + "\n")
    save("runtime", ["docker", "exec", args.api, "python", "-c",
        "import os,json;print(json.dumps({k:os.environ.get(k,'') for k in "
        "('APP_SECRET_KEY','APP_SECRET_PREVIOUS_KEYS','APP_VERSION')}))"])
    # Operator supplies a dedicated bundle with web/ and instance configuration.
    save("instance.tar", ["tar", "-C", str(args.bundle), "-cf", "-", "."])
    save("images.tar", ["docker", "image", "save", *images])
    if images != [image(args.api), image(args.db)]:
        raise RuntimeError("images changed during backup")
    with (folder / "SHA256SUMS").open("x") as sums:
        for name in FILES:
            print(checksum(folder / name), name, sep="  ", file=sums)
    print("snapshot", stamp, flush=True)
    return stamp


def verify(stamp):
    if not re.fullmatch("[0-9]{8}T[0-9]{6}Z", stamp):
        raise ValueError("invalid snapshot")
    folder = args.store / stamp
    expected_sums = [checksum(folder / name) + "  " + name for name in FILES]
    if (folder / "SHA256SUMS").read_text().splitlines() != expected_sums:
        raise RuntimeError("checksum mismatch")
    print("checksums OK")
    app, pg = (folder / "images").read_text().splitlines()
    if not all(re.fullmatch("sha256:[a-f0-9]{64}", s) for s in (app, pg)):
        raise ValueError("image ID")

    def decrypt(name):
        return GPG + ["--homedir", gpg_path(args.keys), "--passphrase-file", gpg_path(args.keys / stamp), "--quiet", "-d", gpg_path(folder / (name + ".gpg"))]

    # Validate both tar streams without extracting configuration, TLS keys or source.
    for name in ("instance.tar", "images.tar"):
        pipe(decrypt(name), ["tar", "-tf", "-"], sp.DEVNULL)
    db = output("docker", "run", "--pull=never", "-d", "--network", "none", "--log-driver", "none",
                "--tmpfs", "/var/lib/postgresql/data:rw,size=512m", "--tmpfs", "/tmp",
                "-e", "PGHOST=127.0.0.1", "-e", "POSTGRES_USER=postgres",
                "-e", "POSTGRES_DB=postgres", "--entrypoint", "sleep", pg, "1800")
    api = None
    try:
        # Keep the RAM volume mounted during a real PostgreSQL process restart.
        output("docker", "exec", db, "chown", "postgres", "/var/lib/postgresql/data")
        postgres = ["docker", "exec", "-u", "postgres", db]
        output(*postgres, "initdb", "--auth=trust", "--encoding=UTF8", "--locale=en_US.utf8")
        def pgctl(action):
            output(*postgres, "pg_ctl", "-l", "/tmp/pg.log", "-w", "-o",
                   "-k /tmp -h 127.0.0.1", action)
        pgctl("start")
        pipe(decrypt("db.dump"), ["docker", "exec", "-i", db, "pg_restore", "-U", "postgres",
             "-d", "postgres", "--no-owner", "--no-acl", "--exit-on-error"])
        expected = (folder / "inventory").read_text().strip()
        def compare():
            actual = output(*psql(db), data=SQL.encode())
            if not expected or actual != expected:
                raise RuntimeError("snapshot mismatch")
            print("all table digests match", len(actual.splitlines()),
                  hashlib.sha256(actual.encode()).hexdigest(), flush=True)

        compare()
        pgctl("restart")
        compare()
        api = output("docker", "run", "--pull=never", "-d", "--network", "container:" + db,
                     "--log-driver", "none", "--read-only", "--tmpfs", "/tmp:rw,size=64m",
                     "-e", "DATABASE_URL=postgresql+psycopg://postgres@127.0.0.1/postgres",
                     "--entrypoint", "sleep", app, "1800")
        # Only the UI is extracted, in memory. All API checks stay on the closed loopback.
        pipe(decrypt("instance.tar"), ["docker", "exec", "-i", api, "tar", "-xf", "-",
             "-C", "/tmp", "--no-same-owner", "./web"])
        check = """
import os, sys, json, subprocess, time, urllib.request, re
os.environ.update(json.load(sys.stdin))
from app.config import Settings
from app.cli.rotate_secret import rotate
result = rotate(Settings(), dry_run=True)
print(json.dumps(result))
if any(result["undecryptable"].values()): raise RuntimeError("decrypt")
def get(port, path):
    return urllib.request.urlopen(f"http://127.0.0.1:{port}"+path,timeout=3).read()
ui = subprocess.Popen([sys.executable,"-m","http.server","8090","--bind","127.0.0.1",
                       "--directory","/tmp/web"], stderr=subprocess.DEVNULL)
try:
    for _ in range(2):
        proc = subprocess.Popen(["uvicorn","app.main:app","--host","127.0.0.1","--port","8000"],
                                stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        try:
            for i in range(40):
                try:
                    if json.loads(get(8000,"/api/v1/ready"))["database"]=="ok": break
                except OSError: pass
                time.sleep(.5)
            else: raise RuntimeError("API unavailable")
            print(get(8000,"/api/v1/health"),get(8000,"/api/v1/version"))
            assets=re.findall(r'/assets/[a-zA-Z0-9_.-]+',get(8090,"/").decode())
            if not assets or not all(get(8090,p) for p in assets): raise RuntimeError("UI")
            print("UI",assets)
        finally:
            proc.terminate()
            proc.wait(timeout=10)
finally:
    ui.terminate()
    ui.wait(timeout=10)
"""
        # No upgrade across releases. Only run the archived image against its own schema.
        output("docker", "exec", api, "alembic", "upgrade", "head")
        compare()
        pipe(decrypt("runtime"), ["docker", "exec", "-i", api, "python", "-c", check])
        compare()
        print(output(*psql(db), data=b"""
            SELECT status,count(*) FROM job GROUP BY status;
            SELECT 'outbox pending',count(*) FROM outbox_event WHERE published_at IS NULL;
            SELECT 'open assignment',count(*) FROM assignment WHERE released_at IS NULL;
            SELECT 'publication',state,count(*) FROM publication GROUP BY state;
            SELECT 'FK checked',count(*) FROM pg_constraint WHERE contype='f' AND convalidated;
            SELECT 'FK unvalidated',count(*) FROM pg_constraint WHERE contype='f' AND NOT convalidated;
        """))
    finally:
        for container in (api, db):
            if container:
                sp.run(["docker", "rm", "-fv", container], check=True, stdout=sp.DEVNULL)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--store", required=True, type=Path)
    parser.add_argument("--keys", required=True, type=Path)
    commands = parser.add_subparsers(dest="action", required=True)
    create = commands.add_parser("backup")
    for option in ("api", "worker", "db"):
        create.add_argument("--" + option, required=True)
    create.add_argument("--bundle", type=Path, required=True)
    commands.add_parser("verify").add_argument("stamp")
    args = parser.parse_args()
    roots = [args.store.resolve(), args.keys.resolve()]
    if args.action == "backup":
        roots.append(args.bundle.resolve())
        if not (args.bundle / "web/index.html").is_file():
            parser.error("bundle must include web/index.html")
        if not all(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", value)
                   for value in (args.api, args.worker, args.db)):
            parser.error("invalid container name")
    checkout = Path(__file__).resolve().parents[1]
    if any(p == checkout or checkout in p.parents for p in roots[:2]):
        parser.error("use protected storage outside this checkout")
    for i, root in enumerate(roots):
        for other in roots[i+1:]:
            if root == other or root in other.parents or other in root.parents:
                parser.error("use separate, non-nested directories")
    for root in roots[:2]:
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        if os.name == "posix" and root.stat().st_mode & 0o077:
            parser.error("store and keys must be private")
    verify(backup() if args.action == "backup" else args.stamp)
