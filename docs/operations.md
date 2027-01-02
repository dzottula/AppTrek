# Reproducible releases and isolated checks

## Release build

Production and shared hosts run only an accepted public `main` commit. Development branches and feature work belong in isolated environments. Never patch a production checkout or deploy an arbitrary build. Use a fresh clean checkout whose `HEAD` equals `origin/main`, Docker Compose v2, Node 22+ and Python 3.11+. Keep local configuration outside version control. Follow the [quick start](../README.md) for unique secrets. In a clean shell at repository root run:

~~~sh
git fetch origin main
git switch main && git pull --ff-only
test -z "$(git status --porcelain)" || exit 1
export BUILD_REVISION="$(git rev-parse --verify HEAD)"
test "$BUILD_REVISION" = "$(git rev-parse origin/main)" || exit 1
docker compose config --quiet
docker compose build
(cd frontend && npm ci && npm run build)
~~~

On PowerShell set $env:BUILD_REVISION to the output of git rev-parse HEAD. Keep it set for Compose startup and subsequent recreation. Use the same exported revision for API, worker, migration image and frontend. Stamp only unmodified source. Do not distribute raw Compose config output. Deploy the static dist tree atomically following the reverse proxy example in README. Serve version.json without stale caching. After authorized startup compare the full revision in:

- GET /api/v1/version, Settings > General, /version.json and the apptrek-revision HTML meta tag.
- docker inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' on each built container.
- docker compose exec api alembic heads and docker compose exec api alembic current must identify the same single revision. Record the schema head with the image digest and full Git SHA. A schema revision is not a Git SHA.

The development fallback is unstamped. Health is liveness; readiness includes database connectivity. Check docker compose ps, local logs and worker heartbeat at /tmp/worker-heartbeat. Use docker compose stop to preserve the database. Do not downgrade automatically.

## Release bundle

Create a release directory from the clean accepted `main` checkout. The backend image tag must carry the same revision label:

~~~sh
SHORT="$(git rev-parse --short=7 HEAD)"
OUT="release-$SHORT"
mkdir -p "$OUT"
docker build --build-arg BUILD_REVISION="$BUILD_REVISION" -t "apptrek-branch:$SHORT" -f deploy/docker/backend.Dockerfile .
docker save -o "$OUT/image.tar" "apptrek-branch:$SHORT"
tar -C frontend/dist -cf "$OUT/web.tar" .
tar -cf "$OUT/runtime.tar" compose.yaml docs scripts/release_deploy.py
cp "$OPERATOR_CANDIDATE_YAML" "$OUT/candidate.yaml"
python3 scripts/release_manifest.py "$OUT" --revision "$BUILD_REVISION" --image "apptrek-branch:$SHORT"
~~~

The operator-owned candidate file overrides the `migrate`, `api` and `worker` images to `apptrek-branch:$SHORT` without secrets in the repository. The manifest step refuses a dirty tree, a branch other than `main`, a HEAD different from `origin/main`, an image label mismatch, a web bundle built for another revision or multiple Alembic heads. It writes `release.json` and `SHA256SUMS`. Deployment refuses a release directory without this manifest and refuses an accepted main SHA that differs from the release revision.

## Production upgrade, interruption and recovery

Run the deployment tool on the Docker host from the unpacked release directory (`scripts/release_deploy.py` comes from `runtime.tar`). It accepts only an accepted public main revision, verifies `SHA256SUMS`, loads the image, checks the image revision label and reads the migration head from the new image. Before changing anything it stores a verified custom-format PostgreSQL dump and stages a complete web tree, copying still referenced old assets when they are absent from the new bundle. Every completed phase is written to `deploy-state.json` in the release directory.

~~~sh
cd /home/operator/release-$SHORT
tar -xf runtime.tar
# ACCEPTED_MAIN is copied from `git rev-parse origin/main` on the accepted build checkout.
ACCEPTED_MAIN=<full SHA of the accepted public main commit>
python3 scripts/release_deploy.py \
  --project apptrek --env-file /mnt/data/apptrek/src/.env \
  --web-dir /mnt/data/apptrek/web --backup-dir /mnt/data/apptrek/backups \
  deploy "$PWD" --revision "$REV" --accepted-main "$ACCEPTED_MAIN"
~~~

Resolved defaults match this example (`apptrek` project, `http://127.0.0.1:8000`, containers `<project>-api-1`, `<project>-worker-1`, `<project>-db-1`). Phases are: verified release → verified pre-upgrade dump + staged web (`prepared`) → migration applied and checked through an ephemeral container of the new image (`migrated`) → api and worker recreated from the new image with schema head, revision, readiness and single-head checks (`switched_backend`) → atomic web directory exchange preserving the previous tree (`done`). The migration check uses `alembic current` in the new image, never in the still-running old container; the old image does not know a newly added migration revision and must not be queried for it. Do not switch api/worker while pending or running jobs exist.

Migration policy: every schema change must remain compatible with the previous application image until the switch completes (expand/contract, additive columns or tables first). The tool never downgrades the schema automatically.

If the run stops after migrations were applied but before containers were switched, the old api/worker still serve on the old revision while the database is already at the new head. This is a normal resumable state. Rerun the same deploy command: the tool detects the target schema from the new image, skips the migration, verifies `alembic current` through the new image and continues with the switch and web exchange. `--stop-after prepared|migrate|switched` creates such a state deliberately for drills. Never query the old api container for `alembic current` and never run a schema downgrade to "finish" the interruption. If the new code cannot be activated and data must be returned to the previous release, use `recover` below.

Recovery to the previous release is explicit and preserves post-upgrade changes:

~~~sh
python3 scripts/release_deploy.py \
  --project apptrek --env-file /mnt/data/apptrek/src/.env \
  --web-dir /mnt/data/apptrek/web --backup-dir /mnt/data/apptrek/backups \
  recover /home/operator/release-$SHORT \
  --confirm-backup <sha256 of the pre-upgrade dump from deploy-state.json>
~~~

Recovery stops api and worker first, saves and validates a post-upgrade dump (`post-<short>-<stamp>.dump` with its `.sha256`), restores only the checksum-verified pre-upgrade dump, exchanges the previous web tree back, starts the previous release from the compose files recorded in the state, and verifies schema, api revision, readiness and web revision. It marks the state `rolled_back`. The tool prints the post-upgrade dump path and checksum: rows or files changed after the pre-upgrade backup are absent from the restored database and live only in that dump. Prefer a forward fix on the next accepted main when possible; when recovery is required, review and import post-upgrade changes from that dump rather than discarding it, and never restore over a live database without taking a fresh verified dump first. Restore application and database together: the previous image cannot read a newer schema revision.

Manual fallback, in the same order: stop api and worker; dump the current database and verify `pg_restore --list`; decrypt or locate the verified pre-upgrade dump; recreate the database and restore it with `--no-owner --no-acl --exit-on-error`; restore the previous web directory; start api and worker with the previous compose files and `BUILD_REVISION` set to the previous revision; verify schema, `/api/v1/version`, readiness and web `version.json`. Do not run Alembic downgrade automatically and do not start two workers on the same assignments.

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

## Chat attachments

Chat attachments keep their metadata in the `attachment` table and their bytes in the named volume `attachments_data`, mounted read-write into the `api` and `worker` containers at `/data/attachments` (`Settings.attachments_dir`, env `ATTACHMENTS_DIR`, default `/data/attachments`). The directory is outside Git and outside the operator-owned knowledge mount. File names follow `<project uuid>/<attachment uuid>.bin`; the database stores metadata only.

The attachments volume is not covered by `pg_dump`. Take it together with the database dump in the same maintenance window, while the application is not writing:

~~~sh
docker run --rm -v apptrek_attachments_data:/data:ro -v "$BACKUP_DIR":/backup alpine \
  tar -C /data -czf /backup/attachments-<stamp>.tgz .
sha256sum "$BACKUP_DIR"/attachments-<stamp>.tgz
~~~

Restore with the matching stamp after the database restore, into the same volume:

~~~sh
docker run --rm -v apptrek_attachments_data:/data -v "$BACKUP_DIR":/backup alpine \
  tar -C /data -xzf /backup/attachments-<stamp>.tgz
~~~

Restoring the volume and the database from different moments leaves inconsistencies: attachment rows without files, or files without rows. `scripts/fin00_snapshot.py` and `scripts/release_deploy.py` cover the database and images; this document does not extend them to the attachments volume — take it manually in the same window.

Cleanup is mostly automatic: staged uploads expire after 24 hours and are removed lazily when a project uploads again. For a full sweep run `python -m app.cli.attachments purge` (add `--dry-run` to only print the counters). It deletes expired staged rows with their files and orphaned files that no row claims; rows without files are only counted. Deleting a project cascades its attachment rows; the files are then removed by a later purge.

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
