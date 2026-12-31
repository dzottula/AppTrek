"""Unit tests for scripts/release_manifest.py without Docker or network."""
import io
import json
from pathlib import Path
import runpy
import subprocess
import tarfile
import tempfile
import unittest

manifest = runpy.run_path(str(Path(__file__).resolve().parents[1] / "release_manifest.py"))
ManifestError = manifest["ManifestError"]


def git(repo, *args):
    subprocess.run(["git", *args], cwd=repo, check=True, stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL)


def repo_with_main(root):
    git(root, "init", "-q", "-b", "main")
    git(root, "config", "user.email", "release-test@example.test")
    git(root, "config", "user.name", "Release Test")
    (root / "file.txt").write_text("one\n", encoding="utf-8")
    git(root, "add", "file.txt")
    git(root, "commit", "-q", "-m", "initial")
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD")
    return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()


class ReleaseManifestTest(unittest.TestCase):
    def test_clean_main_equal_to_origin_main_is_accepted(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            revision = repo_with_main(root)
            check = manifest["check_source"]
            self.assertEqual(check(root, revision), revision)

    def test_branch_dirty_tree_and_origin_mismatch_are_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            revision = repo_with_main(root)
            check = manifest["check_source"]
            (root / "untracked.txt").write_text("x", encoding="utf-8")
            with self.assertRaisesRegex(ManifestError, "clean"):
                check(root, revision)
            (root / "untracked.txt").unlink()
            git(root, "switch", "-q", "-c", "feature/other")
            with self.assertRaisesRegex(ManifestError, "only from main"):
                check(root, revision)
            git(root, "switch", "-q", "main")
            (root / "file.txt").write_text("two\n", encoding="utf-8")
            git(root, "commit", "-q", "-am", "second")
            with self.assertRaisesRegex(ManifestError, "origin/main|differs from release revision"):
                check(root, revision)

    def test_web_revision_reads_bundle_and_rejects_wrong_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "web.tar"
            with tarfile.open(path, "w") as archive:
                data = json.dumps({"revision": "a" * 40}).encode()
                info = tarfile.TarInfo("version.json")
                info.size = len(data)
                archive.addfile(info, io.BytesIO(data))
            self.assertEqual(manifest["web_revision"](path), "a" * 40)

    def test_build_manifest_requires_artifacts_and_full_sha(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with self.assertRaisesRegex(ManifestError, "missing image.tar"):
                manifest["build_manifest"](root, None, "a" * 40, "apptrek-branch:test")
            (root / "image.tar").write_bytes(b"x")
            (root / "web.tar").write_bytes(b"x")
            with self.assertRaisesRegex(ManifestError, "full lowercase Git SHA"):
                manifest["build_manifest"](root, None, "abc", "apptrek-branch:test")


if __name__ == "__main__":
    unittest.main()
