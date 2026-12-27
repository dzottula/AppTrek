# Reproducible releases and isolated checks

## Release build

Use a fresh checkout of one reviewed commit, Docker Compose v2, Node 22+ and Python 3.11+. Keep local configuration outside version control. Follow the [quick start](../README.md) for unique secrets. In a clean shell at repository root run:

~~~sh
test -z "$(git status --porcelain)" || exit 1
export BUILD_REVISION="$(git rev-parse --verify HEAD)"
docker compose config --quiet
docker compose build
(cd frontend && npm ci && npm run build)
~~~

On PowerShell set $env:BUILD_REVISION to the output of git rev-parse HEAD. Keep it set for Compose startup and subsequent recreation. Use the same exported revision for API, worker, migration image and frontend. Stamp only unmodified source. Do not distribute raw Compose config output. Deploy the static dist tree atomically following the reverse proxy example in README. Serve version.json without stale caching. After authorized startup compare the full revision in:

- GET /api/v1/version, Settings > General, /version.json and the apptrek-revision HTML meta tag.
- docker inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' on each built container.
- docker compose exec api alembic heads and docker compose exec api alembic current must identify the same single revision. Record the schema head with the image digest and full Git SHA. A schema revision is not a Git SHA.

The development fallback is unstamped. Health is liveness; readiness includes database connectivity. Check docker compose ps, local logs and worker heartbeat at /tmp/worker-heartbeat. Use docker compose stop to preserve the database. Do not downgrade automatically.

## Operator-owned knowledge

The default read-only ./docs mount provides public examples. APPTREK_DOCS_PATH accepts directories or files inside the container. To supply instance-specific Markdown, mount an operator directory read-only in both api and worker at /knowledge, then set APPTREK_DOCS_PATH=/knowledge. Preserve any paths previously used in document keys and import manifests. Keep the supplied data outside this repository and the Docker build context. Pass explicit keys, dependencies and SHA-256 through the [import contract](../contracts/README.md). Check allowed roots and an out-of-scope refusal. Colleague context uses approved document revisions, not arbitrary host files.

## Synthetic lab

Use a trusted Docker daemon, Python 3.11+, npm, Node, git and the PostgreSQL 16 Alpine and nginx stable Alpine images. Pull these images before first use. Install Playwright and its matching Chromium separately, for example npm install --prefix /tmp/browser playwright and /tmp/browser/node_modules/.bin/playwright install chromium. Set FIN_PLAYWRIGHT to the absolute package directory /tmp/browser/node_modules/playwright or provide playwright via NODE_PATH. APPTREK_BROWSER_EXE can point to an existing matching Chromium. No cloud account is needed.

~~~sh
python scripts/fin00_lab.py up
python scripts/fin00_lab.py smoke
python scripts/fin00_lab.py seed
python scripts/fin00_lab.py tests
python scripts/fin00_lab.py restart
python scripts/fin00_lab.py stop
~~~

The lab exports committed sources from HEAD to the system temporary directory (apptrek-isolated-lab), builds images and installs frontend dependencies from the lock file. Only nginx binds 127.0.0.1:18761. Database, API and worker use an internal Docker network. Synthetic secrets are generated separately. Never mount production data. Smoke runs once on a blank lab at 1920 × 1440. Seed creates a synthetic external colleague and local-only provider without calling it. Restart compares business tables and tests decryption after each restart. The tests command uses a disposable fin_tests database. all-tests runs the full backend suite there, some optional tests need extra tools or DNS. Use start to resume. Use destroy only to discard the lab volume and temporary tree. Images remain cached.

## Encrypted snapshots

For small PostgreSQL 16 Alpine installations with one database volume, a common API/worker image and trusted Docker, use Python 3.11, GnuPG 2.2+ and tar. Use a protected operator account. On Windows protect directories with ACLs before use, and set APPTREK_GPG to the executable if needed. Keep the key directory on a separate protected medium, outside the snapshot store and checkout. A separate offline key copy is essential.

Prepare a dedicated bundle with web/index.html and its assets, protected configuration, deployment manifests, proxy/TLS material and any additional filesystem knowledge or attachments. Do not include symlinks to external data. Exclude live database files, unrelated repositories and temporary files. Freeze file changes and deployments for the snapshot window. PostgreSQL uses a shared repeatable-read snapshot. External Git data needs its own retention plan. Examples assume the operator supplies the directory and container variables:

~~~sh
python scripts/fin00_snapshot.py --store "$STORE" --keys "$KEYS" backup --bundle "$BUNDLE" --db "$DB" --api "$API" --worker "$WORKER"
python scripts/fin00_snapshot.py --store "$STORE" --keys "$KEYS" verify "$STAMP"
~~~

On Windows with Git for Windows set APPTREK_GPG to the absolute path of its gpg.exe. Its sibling cygpath.exe translates native paths. Keep the bundle, keys and snapshots in separate directories. Do not copy a live PostgreSQL volume.

The first command also verifies the backup. Retain the UTC stamp and a trusted copy of SHA256SUMS separately. Store inventory and image IDs privately. No automatic pruning. Validate checksums after transfer. Never rely on a partial directory or reuse a key. Repeat before upgrades and after key changes.

Verification uses the archived image IDs already present locally, a new database in RAM (512 MiB data, 64 MiB UI), a closed loopback namespace, no worker, no published ports and no outbound connections. It restores the custom dump, compares all row hashes, restarts PostgreSQL, reapplies migrations of the matching image, verifies encrypted values without printing them and checks API and static assets. Inspect open assignments before recovery. Increase RAM limits with a reviewed change for larger deployments.

On a replacement isolated host verify the trusted manifest first. Decrypt images.tar.gpg directly into docker image load using gpg --decrypt with a protected passphrase file. Run verify. Restore instance.tar.gpg only to protected storage, check file permissions, database roles and exact keys before starting anything. Stream db.dump.gpg to pg_restore --exit-on-error --no-owner --no-acl on an empty database with the intended owner. The encrypted runtime.gpg contains an emergency copy of effective application keys and version. Do not display it. Check counts, links, API readiness and assets. Reconcile pending work against external facts before enabling any worker or traffic. Never start a second executor on the same assignments. Keep the old installation isolated until acceptance.

## Reviewing historical response limits

Run python -m app.cli.output_upgrade with the maintenance database connection
for a read-only inventory. Treat the output as private. Compare each saved
value to the installation history and provider specifications. A value of
1024 alone is insufficient evidence of an obsolete default. Keep real limits.
Back up the database, verify restoration and drain callers before applying.
Use --apply FINGERPRINT with one --clear UUID per approved record. Review
again on a version conflict. The transaction appends replacement revisions,
retains old snapshots, and journals affected IDs. Repeat the inventory after
commit. For rollback before reopening traffic restore the verified backup
and previous application image together. After reopening, use a reviewed
forward correction to preserve intervening user changes.
