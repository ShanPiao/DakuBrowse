"""Offline tests against an isolated Git checkout and a synthetic revision."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

KERNEL = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("patch_cli", KERNEL / "scripts/patch.py")
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)


class PatchTests(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.src = Path(workspace.name) / "src"
        self.src.mkdir()
        self.kernel = self.src.parent / "kernel"
        (self.kernel / "manifests").mkdir(parents=True)
        (self.kernel / "patches").mkdir()
        self.path = self.kernel / "patches/example.patch"
        self.target = self.src / "test.cc"
        self.other = self.src / "nested/other.html"
        self.other.parent.mkdir()
        self.original = {self.target: b"int value = 1;\n", self.other: b"<div>value</div>\n"}
        self.edited = {self.target: b"int value = 2;\n", self.other: b"<div>value 2</div>\n"}
        cli.git(self.src, "init", "-q")
        for path, content in self.original.items():
            path.write_bytes(content)
        cli.git(self.src, "add", "--", ".")
        cli.git(self.src, "-c", "user.name=Test", "-c", "user.email=test@localhost",
                "commit", "--no-gpg-sign", "-qm", "fixture")
        head = cli.git(self.src, "rev-parse", "HEAD").strip().decode()
        for path, content in self.edited.items():
            path.write_bytes(content)
        diff = cli.git(self.src, "diff", "--no-color", "--no-ext-diff", "--full-index")
        self.path.write_bytes(diff)
        files = {}
        for path, content in self.original.items():
            path.write_bytes(content)
            files[path.relative_to(self.src).as_posix()] = {
                "before": cli.blob_id(content), "after": cli.blob_id(self.edited[path]),
            }
        self.entry = {"id": "MB-0001", "dependsOn": [], "revision": head, "files": files,
                      "patch": self.path.name, "sha256": hashlib.sha256(diff).hexdigest()}
        self.write_manifest()
        (self.kernel / "manifests/chromium.json").write_text(json.dumps({"revision": head}))
        self.override = patch.object(cli, "KERNEL", self.kernel)
        self.override.start()
        self.addCleanup(self.override.stop)

    def write_manifest(self):
        manifest = {"schemaVersion": 1, "patches": [self.entry]}
        (self.kernel / "manifests/patches.json").write_text(json.dumps(manifest))

    def test_round_trip_with_duplicate_detection(self):
        self.assertEqual(cli.run("check", self.src)["state"], "clean")
        self.assertEqual(cli.run("apply", self.src)["state"], "applied")
        self.assertEqual(cli.run("check", self.src)["state"], "applied")
        for path, data in self.edited.items():
            self.assertEqual(path.read_bytes(), data)
        with self.assertRaisesRegex(ValueError, "already applied"):
            cli.run("apply", self.src)
        self.assertEqual(cli.run("rollback", self.src)["state"], "clean")
        with self.assertRaisesRegex(ValueError, "not applied"):
            cli.run("rollback", self.src)
        self.assertEqual(cli.git(self.src, "status", "--porcelain"), b"")

    def test_verify_files_never_approves_wrong_head(self):
        cli.git(self.src, "-c", "user.name=Test", "-c", "user.email=test@localhost",
                "commit", "--no-gpg-sign", "--allow-empty", "-qm", "different commit")
        self.assertFalse(cli.run("verify-files", self.src)["checkoutVerified"])
        with self.assertRaisesRegex(ValueError, "HEAD"):
            cli.run("apply", self.src)
        self.assertEqual(self.target.read_bytes(), self.original[self.target])

    def test_preserve_unrelated_untracked_and_staged_work(self):
        user_file = self.src / "notes"
        user_file.write_bytes(b"mine")
        with self.assertRaisesRegex(ValueError, "local changes"):
            cli.run("apply", self.src)
        cli.git(self.src, "add", "notes")
        with self.assertRaisesRegex(ValueError, "local changes"):
            cli.run("apply", self.src)
        self.assertEqual(user_file.read_bytes(), b"mine")
        self.assertEqual(cli.git(self.src, "show", ":notes"), b"mine")
        self.assertEqual(self.target.read_bytes(), self.original[self.target])

    def test_dependency_worktree_changes_do_not_conflict_with_patch(self):
        dependency = self.src.parent / "dependency"
        dependency.mkdir()
        cli.git(dependency, "init", "-q")
        (dependency / "generated-input").write_bytes(b"upstream\n")
        cli.git(dependency, "add", "generated-input")
        cli.git(dependency, "-c", "user.name=Test", "-c", "user.email=test@localhost",
                "commit", "--no-gpg-sign", "-qm", "dependency")
        cli.git(self.src, "-c", "protocol.file.allow=always", "submodule", "add", "--name", "dependency",
                str(dependency), "third_party/dependency")
        cli.git(self.src, "-c", "user.name=Test", "-c", "user.email=test@localhost",
                "commit", "--no-gpg-sign", "-qm", "pin dependency")
        self.entry["revision"] = cli.git(self.src, "rev-parse", "HEAD").strip().decode()
        self.write_manifest()
        (self.kernel / "manifests/chromium.json").write_text(json.dumps({"revision": self.entry["revision"]}))
        generated = self.src / "third_party/dependency/generated-output"
        generated.write_bytes(b"normal hook output\n")
        self.assertIn(b"third_party/dependency", cli.git(self.src, "status", "--porcelain"))
        self.assertEqual(cli.run("apply", self.src)["state"], "applied")
        self.assertEqual(generated.read_bytes(), b"normal hook output\n")
        self.assertEqual(cli.run("rollback", self.src)["state"], "clean")
        self.assertEqual(generated.read_bytes(), b"normal hook output\n")
        # A different dependency commit is still a parent-worktree change.
        cli.git(self.src / "third_party/dependency", "-c", "user.name=Test", "-c", "user.email=test@localhost",
                "commit", "--no-gpg-sign", "--allow-empty", "-qm", "different dependency commit")
        with self.assertRaisesRegex(ValueError, "local changes"):
            cli.run("apply", self.src)

    def test_refuse_partial_patch_and_conflicting_rollback(self):
        self.target.write_bytes(self.edited[self.target])
        with self.assertRaisesRegex(ValueError, "conflict"):
            cli.run("apply", self.src)
        self.target.write_bytes(self.original[self.target])
        cli.run("apply", self.src)
        self.other.write_bytes(self.edited[self.other] + b"mine\n")
        with self.assertRaisesRegex(ValueError, "conflict"):
            cli.run("rollback", self.src)
        self.assertTrue(self.other.read_bytes().endswith(b"mine\n"))
        self.assertEqual(self.target.read_bytes(), self.edited[self.target])

    def test_reject_inconsistent_manifest_before_touching_sources(self):
        self.entry["dependsOn"] = ["MB-9999"]
        self.write_manifest()
        with self.assertRaisesRegex(ValueError, "dependencies"):
            cli.run("apply", self.src)
        self.entry["dependsOn"] = []
        self.entry["files"]["test.cc"]["after"] = "0" * 40
        self.write_manifest()
        with self.assertRaisesRegex(ValueError, "conflict"):
            cli.run("apply", self.src)
        del self.entry["files"]["test.cc"]
        self.write_manifest()
        with self.assertRaisesRegex(ValueError, "paths"):
            cli.run("apply", self.src)
        self.assertEqual(cli.git(self.src, "status", "--porcelain"), b"")

    def test_digest_and_path_checks(self):
        self.path.write_bytes(self.path.read_bytes() + b"changed\n")
        with self.assertRaisesRegex(ValueError, "digest"):
            cli.run("apply", self.src)
        self.entry["patch"] = "../example.patch"
        self.write_manifest()
        with self.assertRaisesRegex(ValueError, "Unsafe path"):
            cli.run("apply", self.src)
        self.assertEqual(cli.git(self.src, "status", "--porcelain"), b"")

    def test_refuse_linked_target(self):
        linked = self.src.parent / "also-test.cc"
        os.link(self.target, linked)
        with self.assertRaisesRegex(ValueError, "regular file"):
            cli.run("apply", self.src)
        self.assertEqual(linked.read_bytes(), self.original[self.target])


if __name__ == "__main__":
    unittest.main()
