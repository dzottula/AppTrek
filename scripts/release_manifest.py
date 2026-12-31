"""Seal release artifacts built from a clean accepted public main commit.

Run from a clean checkout whose HEAD equals origin/main. Writes release.json
(revision, main_revision, image, alembic head) and SHA256SUMS for the files in
THE release directory. Deployment refuses directories without a matching clean
origin/main manifest (see scripts/release_deploy.py).
"""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import subprocess as sp
import sys
import tarfile
import time

SHA = re.compile(r"^[0-9a-f]{40}$")
HEAD = re.compile(r"^([0-9A-Za-z_.-]+) \(head\)$")


class ManifestError(RuntimeError):
    pass


def run(cmd, cwd=None):
    proc = sp.run(cmd, cwd=cwd, stdout=sp.PIPE, stderr=sp.PIPE, text=True)
    if proc.returncode:
        raise ManifestError("command failed: %s\n%s" % (" ".join(cmd), proc.stderr.strip()))
    return proc.stdout.strip()


def check_source(repo, revision):
    if not SHA.match(revision):
        raise ManifestError("revision must be a full lowercase Git SHA")
    branch = run(["git", "symbolic-ref", "--short", "HEAD"], cwd=repo)
    if branch != "main":
        raise ManifestError("releases are built only from main, current branch is " + branch)
    status = run(["git", "status", "--porcelain"], cwd=repo)
    if status:
        raise ManifestError("working tree must be clean before building a release:\n" + status)
    head = run(["git", "rev-parse", "HEAD"], cwd=repo)
    if head != revision:
        raise ManifestError("HEAD %s differs from release revision %s" % (head, revision))
    try:
        main = run(["git", "rev-parse", "origin/main"], cwd=repo)
    except ManifestError:
        raise ManifestError("origin/main is not available; fetch the public main first")
    if main != revision:
        raise ManifestError("HEAD %s differs from origin/main %s; only accepted main is deployable" % (head, main))
    return head


def alembic_head(image):
    out = run(["docker", "run", "--network", "none", "--rm", image, "alembic", "heads"])
    heads = sorted({line.strip().split()[0] for line in out.splitlines()
                    if HEAD.match(line.strip())})
    if len(heads) != 1:
        raise ManifestError("expected one alembic head in %s, got %r" % (image, heads or out))
    return heads[0]


def image_revision(image):
    label = run(["docker", "image", "inspect", "-f",
                 '{{index .Config.Labels "org.opencontainers.image.revision"}}', image])
    if not label:
        raise ManifestError("image %s has no revision label" % image)
    return label


def web_revision(path):
    if not path.is_file():
        raise ManifestError("missing " + str(path))
    with tarfile.open(path) as archive:
        for member in archive.getmembers():
            normalized = str(PurePosixPath(member.name))
            if normalized in ("./version.json", "version.json"):
                data = json.loads(archive.extractfile(member).read().decode("utf-8"))
                return data.get("revision")
    raise ManifestError("web.tar has no version.json")


def checksum(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def build_manifest(release_dir, repo, revision, image):
    release_dir = Path(release_dir).resolve()
    for required in ("image.tar", "web.tar"):
        if not (release_dir / required).is_file():
            raise ManifestError("missing %s in %s" % (required, release_dir))
    if not SHA.match(revision):
        raise ManifestError("revision must be a full lowercase Git SHA")
    if image_revision(image) != revision:
        raise ManifestError("image %s label differs from %s" % (image, revision))
    head = alembic_head(image)
    if web_revision(release_dir / "web.tar") != revision:
        raise ManifestError("web.tar was not built for revision " + revision)
    if repo:
        check_source(repo, revision)
    entry = {
        "revision": revision,
        "main_revision": revision,
        "source": "origin/main",
        "clean": True,
        "image": image,
        "alembic_head": head,
        "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    manifest = release_dir / "release.json"
    manifest.write_text(json.dumps(entry, indent=2, sort_keys=True) + "\n", encoding="utf-8", newline="\n")
    names = ["image.tar", "web.tar", "release.json"]
    for optional in ("runtime.tar", "candidate.yaml"):
        if (release_dir / optional).is_file():
            names.append(optional)
    lines = ["%s  %s" % (checksum(release_dir / name), name) for name in names]
    (release_dir / "SHA256SUMS").write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    return entry


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("release_dir")
    parser.add_argument("--revision", required=True, help="full SHA of the accepted main commit")
    parser.add_argument("--image", required=True, help="built backend image tag")
    parser.add_argument("--repo", default=".", help="clean main checkout used for the build")
    args = parser.parse_args(argv)
    try:
        entry = build_manifest(args.release_dir, args.repo, args.revision, args.image)
    except ManifestError as error:
        print("ERROR: " + str(error), file=sys.stderr)
        return 1
    print("Release %s sealed: %s, image %s" % (entry["revision"], entry["alembic_head"], entry["image"]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
