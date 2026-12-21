"""Local synthetic-only Compose project. Never imports the server backup."""
from pathlib import Path
import hashlib
import json
import os
import secrets
import shutil
import subprocess as sp
import sys
import tempfile
import time
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
LAB = Path(tempfile.gettempdir()).resolve() / "apptrek-isolated-lab-lab"
URL = "http://127.0.0.1:18761"
CONFIG = LAB / "fin.env"


def run(*args, cwd=LAB, capture=False, **kw):
    result = sp.run(args, cwd=cwd, check=True, stdout=sp.PIPE if capture else None, **kw)
    if capture:
        return result.stdout.decode().strip()


def compose(*args, **kw):
    return run("docker", "compose", "--env-file", "fin.env", "-p", "apptrek-isolated-lab",
               "-f", "fin00.yaml", *args, **kw)


def prepare():
    if LAB.exists():
        sys.exit("Lab exists. Use start or destroy before up.")
    if run("docker", "ps", "-aq", "--filter", "label=com.docker.compose.project=apptrek-isolated-lab",
           cwd=ROOT, capture=True) or run("docker", "volume", "ls", "-q", "--filter",
           "name=^apptrek-isolated-lab_data$", cwd=ROOT, capture=True):
        sys.exit("Existing FIN containers or volume")
    LAB.mkdir(mode=0o700)
    sha = run("git", "rev-parse", "HEAD", cwd=ROOT, capture=True)
    CONFIG.write_text("FIN_SHA=" + sha + "\n" + "".join(
        "FIN_" + name + "=" + secrets.token_hex(24) + "\n" for name in ("KEY", "SETUP", "DB")))
    paths = ["backend", "compose.yaml", ".gitignore", ".dockerignore", ".env.example", "scripts", "deploy/docker", "frontend", "docs"]
    run("git", "archive", "--format=zip", "-o", LAB / "tree.zip", sha, *paths, cwd=ROOT)
    with zipfile.ZipFile(LAB / "tree.zip") as archive:
        archive.extractall(LAB / "src")
    for name in ("fin00.yaml", "fin00.conf"):
        shutil.copy(LAB / "src/deploy/docker" / name, LAB)
    src = LAB / "src"
    for name in ("backend", "tests"):
        tag = "apptrek-lab" + ("-tests" if name == "tests" else "")
        run("docker", "build", "--build-arg", "BUILD_REVISION="+sha,
            "-t", tag+":"+sha, "-f", "deploy/docker/"+name+".Dockerfile", ".", cwd=src)
    front = src / "frontend"
    run("npm.cmd" if os.name == "nt" else "npm", "ci", "--no-audit", "--cache", str(LAB / "npm-cache"), cwd=front)
    os.environ["BUILD_REVISION"] = sha
    run("node", "node_modules/typescript/bin/tsc", "--noEmit", cwd=front)
    run("node", "node_modules/vite/bin/vite.js", "build", "--outDir", LAB / "dist", cwd=front)
    if json.loads((LAB / "dist/version.json").read_text())["revision"] != sha:
        raise RuntimeError("UI revision")
    for asset in (LAB / "dist/assets").glob("index-*"):
        print(asset.name, hashlib.sha256(asset.read_bytes()).hexdigest())
    for directory, patterns in (("backend", ["app/**/*.py", "migrations/**/*.py"]),):
        base = LAB / "src" / directory
        rows = sorted((p.relative_to(base).as_posix(), p) for pattern in patterns for p in base.glob(pattern))
        print("backend", hashlib.sha256("".join(
            hashlib.sha256(p.read_bytes()).hexdigest()+"  "+name+"\n" for name, p in rows
        ).encode()).hexdigest())


def ready():
    compose("up", "-d", "--wait", "db", "api", "worker", "web")
    for _ in range(25):
        try:
            with urllib.request.urlopen(URL + "/api/v1/ready", timeout=3) as r:
                if json.load(r)["database"] == "ok":
                    revision = json.loads((LAB / "dist/version.json").read_text())["revision"]
                    with urllib.request.urlopen(URL+"/api/v1/version", timeout=3) as info:
                        if json.load(info)["version"] != revision:
                            raise RuntimeError("API revision")
                    current = compose("exec", "-T", "api", "alembic", "current", capture=True)
                    heads = compose("exec", "-T", "api", "alembic", "heads", capture=True)
                    if len(heads.splitlines()) != 1 or current.split()[0] != heads.split()[0]:
                        raise RuntimeError("schema differs from image")
                    print("ready", URL, revision, current, flush=True)
                    return
        except OSError:
            pass
        time.sleep(1)
    raise RuntimeError("proxy not ready")


def db(*args, **kw):
    return compose("exec", "-T", "db", *args, **kw)


def seed():
    # Synthetic setup only. No provider probe or model invocation.
    params = dict(line.split("=", 1) for line in CONFIG.read_text().splitlines())
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor())
    headers = {"Content-Type": "application/json"}

    def post(path, **body):
        req = urllib.request.Request(URL + "/api/v1/" + path, json.dumps(body).encode(), headers)
        with opener.open(req, timeout=10) as response:
            return json.loads(response.read() or b"{}")

    password = hashlib.sha256(params["FIN_SETUP"].encode()).hexdigest() + "Z5!"
    auth = post("auth/login", email="owner@example.test", password=password)
    headers["X-CSRF-Token"] = auth["csrf_token"]
    try:
        post("colleagues", name="FIN External", handle="finexternal", role="developer", kind="external")
        post("model-providers", name="FIN Synthetic", base_url="http://127.0.0.1:9999/v1",
             api_key=secrets.token_hex(24))
        post("admin/stop", scope="installation", reason="FIN synthetic")
        post("admin/resume", scope="installation")
    finally:
        post("auth/logout")
    time.sleep(5)


def state():
    # Ignore changing timestamps in operational observations, never ignore business rows.
    sql = r"""select format('select %L,count(*),md5(coalesce(string_agg(h,%L order by h),%L))
        from (select md5(row_to_json(t)::text) h from public.%I t) r',
        tablename,'','',tablename) from pg_tables where schemaname='public'
        and tablename <> 'operation_observation' order by tablename
        \gexec
    """
    return db("psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-U", "fin", "-d", "fin",
              input=sql.encode(), capture=True)


def main(action):
    os.umask(0o077)
    for name in ("FIN_DB", "FIN_SETUP", "FIN_KEY", "FIN_SHA", "COMPOSE_FILE", "COMPOSE_PROFILES"):
        os.environ.pop(name, None)
    if action == "up":
        prepare()
    if not CONFIG.is_file() or LAB.is_symlink() or LAB.resolve() != LAB:
        sys.exit("No valid lab. Use up.")
    if action == "up":
        compose("run", "--rm", "migrate")
        ready()
    elif action == "start":
        ready()
    elif action == "stop":
        compose("stop")
    elif action == "seed":
        seed()
    elif action == "destroy":
        compose("down", "-v", "--remove-orphans")
        if LAB.parent != Path(tempfile.gettempdir()).resolve() or LAB.name != "apptrek-isolated-lab":
            sys.exit("Unexpected lab directory")
        shutil.rmtree(LAB)
    elif action == "smoke":
        env = os.environ.copy()
        env["NODE_PATH"] = str(ROOT / "node_modules") + os.pathsep + env.get("NODE_PATH", "")
        env["FIN_SETUP"] = dict(line.split("=", 1) for line in CONFIG.read_text().splitlines())["FIN_SETUP"]
        run("node", LAB / "src/scripts/fin00_smoke.cjs", env=env)
    elif action in ("tests", "all-tests"):
        db("createdb", "-U", "fin", "fin_tests")
        try:
            if action == "all-tests":
                compose("run", "--rm", "tests")
                return
            compose("run", "--rm", "tests", "python", "-m", "pytest", "-p", "no:cacheprovider",
                    "-q", "tests/test_migrations.py", "tests/test_system.py",
                    "tests/test_tz03_cl06_integration.py::test_api_restart_preserves_history_and_repeats_safely",
                    "tests/test_secret_rotation.py")
        finally:
            db("dropdb", "-U", "fin", "fin_tests")
    elif action == "restart":
        before = state()
        if not any(row.startswith("task|1|") for row in before.splitlines()):
            sys.exit("Run the smoke on a fresh lab first")
        for service in ("api", "worker", "db", "stack", "migrate"):
            if service == "stack":
                compose("down")
            elif service == "migrate":
                compose("run", "--rm", "migrate")
            else:
                compose("restart", "--no-deps", service)
            ready()
            compose("exec", "-T", "api", "python", "-c",
                    "from app.cli.rotate_secret import rotate; from app.config import Settings; "
                    "r=rotate(Settings(),dry_run=True); assert r['ok'] and r['checked']['provider_keys']==1")
            after = state()
            if after != before:
                raise RuntimeError("changed tables: " + str([row.split("|")[0] for row in
                                   set(before.splitlines()) ^ set(after.splitlines())]))
            print(service, "OK", len(before.splitlines()), hashlib.sha256(before.encode()).hexdigest())
    else:
        sys.exit("up | start | smoke | seed | tests | all-tests | restart | stop | destroy")


if __name__ == "__main__":
    main(sys.argv[1])
