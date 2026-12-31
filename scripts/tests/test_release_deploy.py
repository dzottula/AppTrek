"""Unit tests for scripts/release_deploy.py without Docker or a live database."""
import hashlib
import io
import json
from pathlib import Path
import runpy
import tarfile
import tempfile
import types
import unittest

release = runpy.run_path(str(Path(__file__).resolve().parents[1] / "release_deploy.py"))
DeployError = release["DeployError"]


def digest(data):
    return hashlib.sha256(data).hexdigest()


def fake_host(root, manifest):
    args = types.SimpleNamespace(
        project="test", env_file=str(root / "env"), release_dir=str(root),
        web_dir=str(root / "web"), backup_dir=str(root / "backups"),
        api_url="http://127.0.0.1:1", db_container=None, api_container=None,
        worker_container=None, state_file=str(root / "state.json"),
    )
    host = release["Host"](args)
    files = {"release.json": manifest, "image.tar": b"image", "web.tar": b"web"}
    lines = []
    for name, value in files.items():
        if isinstance(value, bytes):
            data = value
        elif isinstance(value, dict):
            data = (json.dumps(value) + "\n").encode()
        else:
            data = (value + "\n").encode()
        (root / name).write_bytes(data)
        lines.append("%s *%s" % (digest(data), name))
    (root / "SHA256SUMS").write_text("\n".join(lines) + "\n", encoding="utf-8")
    return host


class ReleaseDeployTest(unittest.TestCase):
    def test_parse_head_requires_single_head(self):
        parse = release["parse_head"]
        self.assertEqual(parse("0048_shared_management_roles (head)\n", "test"), "0048_shared_management_roles")
        with self.assertRaises(DeployError):
            parse("0046_ideas (head)\n0048_shared_management_roles (head)\n", "test")
        with self.assertRaises(DeployError):
            parse("FAILED: Can't locate revision identified by '0048'\n", "test")

    def test_phase_order_identifies_resume_point(self):
        index = release["phase_index"]
        self.assertLess(index("prepared"), index("migrated"))
        self.assertLess(index("migrated"), index("switched_backend"))
        self.assertLess(index("switched_backend"), index("done"))
        self.assertEqual(index("recovering"), -1)

    def test_checksums_detect_corruption_and_missing_entries(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            manifest = {"revision": "a" * 40, "main_revision": "a" * 40, "source": "origin/main",
                        "clean": True, "image": "apptrek-branch:test"}
            host = fake_host(root, manifest)
            verify = release["verify_checksums"]
            self.assertIn("image.tar", verify(host.release_dir))
            (root / "web.tar").write_bytes(b"changed")
            with self.assertRaises(DeployError):
                verify(host.release_dir)

    def test_only_accepted_main_revision_is_deployable(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            manifest = {"revision": "a" * 40, "main_revision": "a" * 40, "source": "origin/main",
                        "clean": True, "image": "apptrek-branch:test"}
            host = fake_host(root, manifest)
            verify = release["verify_release"]
            with self.assertRaisesRegex(DeployError, "accepted public main"):
                verify(host, "a" * 40, "b" * 40)
            with self.assertRaisesRegex(DeployError, "full 40-character"):
                verify(host, "abc", "abc")

    def test_release_manifest_must_come_from_clean_origin_main(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            manifest = {"revision": "a" * 40, "main_revision": "a" * 40, "source": "feature/branch",
                        "clean": True, "image": "apptrek-branch:test"}
            host = fake_host(root, manifest)
            with self.assertRaisesRegex(DeployError, "clean origin/main"):
                release["verify_release"](host, "a" * 40, "a" * 40)

    def test_safe_extract_rejects_parent_paths_and_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive_path = root / "bad.tar"
            with tarfile.open(archive_path, "w") as archive:
                info = tarfile.TarInfo("../outside")
                info.size = 1
                archive.addfile(info, io.BytesIO(b"x"))
            with self.assertRaises(DeployError):
                release["safe_extract"](archive_path, root / "a")
            link_path = root / "link.tar"
            with tarfile.open(link_path, "w") as archive:
                info = tarfile.TarInfo("link")
                info.type = tarfile.SYMTYPE
                info.linkname = "/etc/passwd"
                archive.addfile(info)
            with self.assertRaises(DeployError):
                release["safe_extract"](link_path, root / "b")

    def test_exchange_dirs_preserves_both_trees(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            first, second = root / "web", root / "web.next"
            first.mkdir()
            second.mkdir()
            (first / "version.json").write_text('{"revision": "old"}', encoding="utf-8")
            (second / "version.json").write_text('{"revision": "new"}', encoding="utf-8")
            release["exchange_dirs"](first, second)
            self.assertEqual((first / "version.json").read_text(encoding="utf-8"), '{"revision": "new"}')
            self.assertEqual((second / "version.json").read_text(encoding="utf-8"), '{"revision": "old"}')

    def test_state_records_required_recovery_metadata(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            manifest = {"revision": "a" * 40, "main_revision": "a" * 40, "source": "origin/main",
                        "clean": True, "image": "apptrek-branch:test"}
            host = fake_host(root, manifest)
            args = types.SimpleNamespace(revision="a" * 40, accepted_main="a" * 40)
            state = release["new_state"](host, args, manifest, "0048_head")
            self.assertEqual(state["revision"], "a" * 40)
            self.assertEqual(state["target_schema"], "0048_head")
            self.assertEqual(state["phase"], "prepared")
            self.assertEqual(state["backup_path"], "")
            self.assertIn("web_staged", state)


if __name__ == "__main__":
    unittest.main()
