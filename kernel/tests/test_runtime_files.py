"""Offline checks for Linux component evidence using only synthetic files."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/runtime_files.py"
spec = importlib.util.spec_from_file_location("runtime_files", SCRIPT)
runtime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runtime)


class RuntimeFilesTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.out = Path(temp.name) / "out"
        self.manifest = self.out.parent / "baseline.files.json"
        self.files = {
            "chrome": b"executable", "chrome_crashpad_handler": b"helper",
            "libchrome.so": b"original", "libvulkan.so.1.3": b"vulkan",
            "icudtl.dat": b"icu", "resources.pak": b"html", "chrome_100_percent.pak": b"image",
            "v8_context_snapshot.bin": b"snapshot", "locales/en-US.pak": b"locale",
            "swiftshader/libGLESv2.so": b"opengl", "vk_swiftshader_icd.json": b"{}",
        }
        for name, data in self.files.items():
            path = self.out / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)

    def test_staging_only_copies_recorded_components(self):
        (self.out / "build.ninja").write_bytes(b"private")
        dest = self.out.parent / "candidate"
        summary = runtime.write_manifest(self.out, self.manifest)
        record = {"sha256": summary["chromeSha256"], "runtimeSha256": summary["sha256"]}
        result = runtime.stage_distribution(self.out, self.manifest, summary, dest, record)
        self.assertEqual(result["files"], len(self.files) + 1)
        self.assertEqual(result["state"], "unsigned-candidate")
        self.assertEqual(json.loads((dest / "build-record.json").read_bytes()), record)
        for name, data in self.files.items():
            self.assertEqual((dest / name).read_bytes(), data)
        self.assertFalse((dest / "build.ninja").exists())
        with self.assertRaisesRegex(ValueError, "new distribution"):
            runtime.stage_distribution(self.out, self.manifest, summary, dest, record)

    def test_staging_rejects_stale_evidence(self):
        dest = self.out.parent / "candidate"
        summary = runtime.write_manifest(self.out, self.manifest)
        record = {"sha256": summary["chromeSha256"], "runtimeSha256": summary["sha256"]}
        with self.assertRaisesRegex(ValueError, "Build record"):
            runtime.stage_distribution(self.out, self.manifest, summary, dest, dict(record, sha256="bad"))
        (self.out / "resources.pak").write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "Changed runtime"):
            runtime.stage_distribution(self.out, self.manifest, summary, dest, record)
        self.assertFalse(dest.exists())

    def test_distribution_verification_binds_every_file_and_rejects_extras(self):
        (self.out / "chrome").chmod(0o700)
        dest = self.out.parent / "candidate"
        summary = runtime.write_manifest(self.out, self.manifest)
        record = {"sha256": summary["chromeSha256"], "runtimeSha256": summary["sha256"]}
        runtime.stage_distribution(self.out, self.manifest, summary, dest, record)
        self.assertEqual(runtime.verify_distribution(dest, self.manifest, summary), summary)
        for name in ("resources.pak", "libchrome.so", "locales/en-US.pak", "chrome"):
            with self.subTest(name=name):
                path = dest / name
                original = path.read_bytes()
                path.write_bytes(b"X" * len(original))
                with self.assertRaisesRegex(ValueError, "differs from build evidence"):
                    runtime.verify_distribution(dest, self.manifest, summary)
                path.write_bytes(original)
        (dest / "extra.dll").write_bytes(b"extra")
        with self.assertRaisesRegex(ValueError, "Unexpected file"):
            runtime.verify_distribution(dest, self.manifest, summary)
        (dest / "extra.dll").unlink()
        if os.name != "nt":
            (dest / "chrome").chmod(0o600)
            with self.assertRaisesRegex(ValueError, "executable mode"):
                runtime.verify_distribution(dest, self.manifest, summary)
            (dest / "chrome").chmod(0o700)
        (dest / "icudtl.dat").unlink()
        with self.assertRaisesRegex(ValueError, "missing runtime"):
            runtime.verify_distribution(dest, self.manifest, summary)

    @unittest.skipIf(os.name == "nt", "Windows does not preserve the same executable mode bits")
    def test_distribution_verification_requires_materialized_file_links(self):
        dest = self.out.parent / "candidate"
        summary = runtime.write_manifest(self.out, self.manifest)
        record = {"sha256": summary["chromeSha256"], "runtimeSha256": summary["sha256"]}
        runtime.stage_distribution(self.out, self.manifest, summary, dest, record)
        (dest / "libchrome.so").unlink()
        (dest / "libchrome.so").symlink_to(self.out / "libchrome.so")
        with self.assertRaisesRegex(ValueError, "materialized"):
            runtime.verify_distribution(dest, self.manifest, summary)

    def test_distribution_verification_accepts_a_real_parent_alias(self):
        dest = self.out.parent / "candidate"
        summary = runtime.write_manifest(self.out, self.manifest)
        record = {"sha256": summary["chromeSha256"], "runtimeSha256": summary["sha256"]}
        runtime.stage_distribution(self.out, self.manifest, summary, dest, record)
        alias = self.out.parent / "alias"
        try:
            alias.symlink_to(self.out.parent, target_is_directory=True)
        except OSError as error:
            if getattr(error, "winerror", None) == 1314:
                self.skipTest("Creating symlinks requires a Windows privilege")
            raise
        self.assertEqual(runtime.verify_distribution(alias / "candidate", self.manifest, summary), summary)

    def test_sorted_inventory_ignores_build_intermediates(self):
        for name in ("obj/a.so", "gen/b.pak", "libchrome.so.TOC", "args.gn", "build.ninja"):
            path = self.out / name
            path.parent.mkdir(exist_ok=True)
            path.write_bytes(b"unrelated")
        visited = []
        iterdir = Path.iterdir

        def record(path):
            visited.append(path.name)
            return iterdir(path)

        with patch.object(Path, "iterdir", record):
            result = runtime.write_manifest(self.out, self.manifest)
        self.assertCountEqual(visited, ["out", "locales", "swiftshader"])
        data = self.manifest.read_bytes()
        self.assertEqual([r["path"] for r in json.loads(data)["files"]], sorted(self.files))
        self.assertEqual(result["sha256"], hashlib.sha256(data).hexdigest())
        self.assertEqual(result["count"], len(self.files))
        self.assertEqual(result["bytes"], sum(map(len, self.files.values())))
        self.assertEqual(result["chromeSha256"], hashlib.sha256(self.files["chrome"]).hexdigest())
        (self.out / "obj/a.so").write_bytes(b"changed")
        self.assertEqual(runtime.verify_manifest(self.out, self.manifest, result), result)

    def test_same_size_edits_even_with_identical_chrome(self):
        result = runtime.write_manifest(self.out, self.manifest)
        for name in ("libchrome.so", "resources.pak", "locales/en-US.pak", "icudtl.dat"):
            with self.subTest(name=name):
                path = self.out / name
                path.write_bytes(b"X" * len(self.files[name]))
                with self.assertRaisesRegex(ValueError, "differ"):
                    runtime.verify_manifest(self.out, self.manifest, result)
                path.write_bytes(self.files[name])

    def test_added_removed_and_renamed_files(self):
        result = runtime.write_manifest(self.out, self.manifest)
        extra = self.out / "libnew.so"
        extra.write_bytes(b"new")
        with self.assertRaisesRegex(ValueError, "differ"):
            runtime.verify_manifest(self.out, self.manifest, result)
        extra.unlink()
        (self.out / "libchrome.so").rename(extra)
        with self.assertRaisesRegex(ValueError, "differ"):
            runtime.verify_manifest(self.out, self.manifest, result)
        extra.unlink()
        with self.assertRaisesRegex(ValueError, "differ"):
            runtime.verify_manifest(self.out, self.manifest, result)

    def test_manifest_and_record_are_both_checked(self):
        result = runtime.write_manifest(self.out, self.manifest)
        with self.assertRaises(FileExistsError):
            runtime.write_manifest(self.out, self.manifest)
        with self.assertRaisesRegex(ValueError, "differ"):
            runtime.verify_manifest(self.out, self.manifest, {**result, "count": 0})
        self.manifest.write_bytes(b'{"files":[]}')
        with self.assertRaisesRegex(ValueError, "differ"):
            runtime.verify_manifest(self.out, self.manifest, result)

    def test_reject_missing_core_files_and_in_tree_evidence(self):
        with self.assertRaisesRegex(ValueError, "outside"):
            runtime.write_manifest(self.out, self.out / "manifest.json")
        (self.out / "resources.pak").unlink()
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            runtime.write_manifest(self.out, self.manifest)
        self.assertFalse(self.manifest.exists())

    def test_reject_resolved_escape_even_without_native_symlink_privileges(self):
        root = self.out.resolve()
        outside = root.parent / "out-other"
        outside.mkdir()
        target = outside / "libchrome.so"
        target.write_bytes(b"other build")
        with patch.object(Path, "resolve", return_value=target):
            with self.assertRaisesRegex(ValueError, "inside"):
                runtime._entry(root, root / "libchrome.so")

    def link(self, path, target, directory=False):
        try:
            path.symlink_to(target, target_is_directory=directory)
        except OSError as error:
            if getattr(error, "winerror", None) == 1314:
                self.skipTest("Creating symlinks requires a Windows privilege")
            raise

    def test_internal_file_link_binds_target_path_and_content(self):
        link = self.out / "libalias.so"
        for name in ("a", "b"):
            (self.out / name).write_bytes(b"target")
        self.link(link, "a")
        result = runtime.write_manifest(self.out, self.manifest)
        (self.out / "a").write_bytes(b"edited")
        with self.assertRaisesRegex(ValueError, "differ"):
            runtime.verify_manifest(self.out, self.manifest, result)
        link.unlink()
        self.link(link, "b")
        with self.assertRaisesRegex(ValueError, "differ"):
            runtime.verify_manifest(self.out, self.manifest, result)

    def test_reject_external_broken_and_directory_links(self):
        outside = self.out.parent / "external"
        outside.write_bytes(b"external")
        link = self.out / "libalias.so"
        self.link(link, outside)
        with self.assertRaisesRegex(ValueError, "inside"):
            runtime.write_manifest(self.out, self.manifest)
        outside.unlink()
        with self.assertRaises(FileNotFoundError):
            runtime.write_manifest(self.out, self.manifest)
        link.unlink()
        (self.out / "locales").rename(self.out / "real")
        self.link(self.out / "locales", "real", directory=True)
        with self.assertRaisesRegex(ValueError, "real directory"):
            runtime.write_manifest(self.out, self.manifest)


if __name__ == "__main__":
    unittest.main()
