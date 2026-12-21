"""Check candidate binding and dedicated cleanup paths without launching Chromium."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/custom_bundle_runtime.py"
sys.path.insert(0, str(SCRIPT.parent))
spec = importlib.util.spec_from_file_location("custom_bundle_runtime", SCRIPT)
runtime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runtime)


class CustomBundleRuntimeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.distribution = self.root / "candidate"
        self.distribution.mkdir()
        self.record = {
            "revision": "98a2592026af8d673b9fa83b626ac68bdf4ae78a",
            "version": "159.0.8154.6", "patchVersion": "MB-0001",
            "sha256": runtime.sha256(Path(__file__)), "runtimeSha256": "inventory",
            "buildIdentity": "MyBrowser 0.1.0 (local-dev, MB-0001)",
        }
        self.binary = self.distribution / "chrome"
        self.binary.write_bytes(Path(__file__).read_bytes())
        self.binary.chmod(0o700)
        (self.distribution / "build-record.json").write_text(json.dumps(self.record))
        self.work = self.root / "work"
        self.work.mkdir()
        baseline = self.root / "baseline"
        baseline.mkdir()
        sdk = self.root / "sdk"
        sdk.mkdir()
        self.args = argparse.Namespace(
            distribution=self.distribution, baseline_distribution=baseline,
            work_root=self.work, python=Path(sys.executable), node=None,
            sdk=sdk, output=self.root / "result.json", manifest=self.root / "patched.files.json",
            expected=self.root / "patched-summary.json", baseline_manifest=self.root / "baseline.files.json",
            baseline_expected=self.root / "baseline-summary.json",
        )

    def test_dedicated_workspace_accepts_work_and_mount_alias_before_resolving(self):
        for spelling in ("/work/custom-runtime", "/mybrowser/custom-runtime"):
            with self.subTest(spelling=spelling), patch.object(Path, "resolve", return_value=Path("/mybrowser/custom-runtime")):
                self.assertEqual(runtime.validate_work_root(spelling), Path("/mybrowser/custom-runtime"))
        for spelling in ("/work", "/work/custom-runtime/other", "/mybrowser", "/tmp/custom-runtime"):
            with self.subTest(spelling=spelling), self.assertRaisesRegex(ValueError, "dedicated"):
                runtime.validate_work_root(spelling)

    def test_changed_candidate_is_rejected_before_helper_execution(self):
        self.binary.write_bytes(self.binary.read_bytes() + b"changed")
        with patch.object(runtime, "validate_work_root", return_value=self.work), \
                patch.object(runtime.runtime_files, "verify_distribution"), \
                patch.object(runtime.subprocess, "run") as process:
            with self.assertRaisesRegex(ValueError, "differs from the build record"):
                runtime.run(self.args)
        process.assert_not_called()

    @unittest.skipIf(os.name == "nt", "Process-group signals are Linux-specific")
    def test_failed_helper_process_group_is_terminated_and_reaped(self):
        process = type("Helper", (), {"pid": 424242, "returncode": 1})()
        process.communicate = lambda timeout=None: ("", "fixture failure")
        with patch.object(runtime.subprocess, "Popen", return_value=process), \
                patch.object(runtime.os, "killpg") as killpg:
            result = runtime.run_helper(["node", "fixture"], {})
        self.assertEqual(result.returncode, 1)
        self.assertEqual([call.args for call in killpg.call_args_list],
                         [(process.pid, runtime.signal.SIGTERM),
                          (process.pid, runtime.signal.SIGKILL)])

    @unittest.skipIf(os.name == "nt", "Process-group signals are Linux-specific")
    def test_timed_out_helper_is_terminated_and_reaped(self):
        process = type("Helper", (), {"pid": 424243, "returncode": None})()
        calls = []

        def communicate(timeout=None):
            calls.append(timeout)
            if len(calls) == 1:
                raise runtime.subprocess.TimeoutExpired("fixture", timeout)
            return "", "stopped"

        process.communicate = communicate
        with patch.object(runtime.subprocess, "Popen", return_value=process), \
                patch.object(runtime.os, "killpg") as killpg:
            with self.assertRaisesRegex(ValueError, "timed out"):
                runtime.run_helper(["node", "fixture"], {}, timeout=1)
        self.assertEqual(calls, [1, 15, None])
        self.assertEqual([call.args for call in killpg.call_args_list],
                         [(process.pid, runtime.signal.SIGTERM),
                          (process.pid, runtime.signal.SIGKILL)])

    @unittest.skipIf(os.name == "nt", "Process-group signals are Linux-specific")
    def test_wrapper_signal_reaps_helper_before_cleanup(self):
        process = type("Helper", (), {"pid": 424244, "returncode": 0})()
        calls = []

        def communicate(timeout=None):
            calls.append(timeout)
            if len(calls) == 1:
                runtime.os.kill(runtime.os.getpid(), runtime.signal.SIGTERM)
            return "", "stopped"

        process.communicate = communicate
        previous = runtime.signal.getsignal(runtime.signal.SIGTERM)
        self.addCleanup(runtime.signal.signal, runtime.signal.SIGTERM, previous)
        with patch.object(runtime.subprocess, "Popen", return_value=process), \
                patch.object(runtime.os, "killpg") as killpg:
            with self.assertRaisesRegex(ValueError, "interrupted"):
                runtime.run_helper(["node", "fixture"], {})
        self.assertEqual(calls, [1800, 15, None])
        self.assertEqual([call.args for call in killpg.call_args_list],
                         [(process.pid, runtime.signal.SIGTERM),
                          (process.pid, runtime.signal.SIGKILL)])

    def test_manifest_summaries_are_loaded_and_both_distributions_verified(self):
        for directory in (self.distribution, self.args.baseline_distribution):
            chrome = directory / "chrome"
            if not chrome.exists():
                chrome.write_bytes(Path(__file__).read_bytes())
                chrome.chmod(0o700)
            (directory / "resources.pak").write_bytes(b"resources")
            (directory / "icudtl.dat").write_bytes(b"icu")
            (directory / "libchrome.so").write_bytes(b"library")
            if directory != self.distribution:
                (directory / "build-record.json").write_text(json.dumps({"source": "baseline"}))
        self.args.baseline_distribution = self.args.baseline_distribution.resolve()
        build_manifest = runtime.runtime_files.write_manifest(
            self.distribution, self.args.manifest)
        baseline_manifest = runtime.runtime_files.write_manifest(
            self.args.baseline_distribution, self.args.baseline_manifest)
        self.args.expected.write_text(json.dumps(build_manifest))
        self.args.baseline_expected.write_text(json.dumps(baseline_manifest))
        completed = type("Completed", (), {
            "returncode": 0,
            "stdout": json.dumps({
                "state": "custom-runtime-passed", "expect": "patched", "platform": "linux",
                "binarySha256": self.record["sha256"],
                "provenance": {"source": "mybrowser", "purpose": "development",
                               "upstreamRevision": self.record["revision"], "patchVersion": "MB-0001"},
                "typescriptDirect": {"source": "mybrowser-custom", "integrity": "verified",
                                     "linuxSandbox": "adequate", "temporaryProfileRemoved": True},
                "sharedService": {"source": "mybrowser-custom", "integrity": "verified",
                                  "typescriptLaunch": True, "pythonLaunch": True,
                                  "pythonNavigation": 200, "crossClientStop": True},
                "rollback": {"baselineVersion": "baseline", "customVersion": "custom",
                             "restoredVersion": "custom"},
            }), "stderr": "",
        })()
        def completed_helper(*_args, **_options):
            self.work.rmdir()
            return completed

        with patch.object(runtime, "validate_work_root", return_value=self.work), \
                patch.object(runtime, "run_helper", side_effect=completed_helper) as helper, \
                patch.object(runtime.runtime_files, "verify_distribution",
                             wraps=runtime.runtime_files.verify_distribution) as verify:
            result = runtime.run(self.args)
            self.assertEqual(helper.call_args.args[0][0], "node")
        self.assertEqual(result["state"], "custom-runtime-passed")
        self.assertEqual([call.args[2] for call in verify.call_args_list],
                         [build_manifest, baseline_manifest, build_manifest, baseline_manifest])

    def test_runtime_must_bind_signed_provenance_and_remove_its_workspace(self):
        self.args.expected.write_text(json.dumps({"scope": "test"}))
        self.args.baseline_expected.write_text(json.dumps({"scope": "test"}))
        marker = self.work / "development.key"
        marker.write_text("fixture private material")
        result = {
            "state": "custom-runtime-passed", "expect": "patched", "platform": "linux",
            "binarySha256": self.record["sha256"],
            "provenance": {"source": "mybrowser", "purpose": "development",
                           "upstreamRevision": self.record["revision"], "patchVersion": "MB-0001"},
            "typescriptDirect": {"source": "mybrowser-custom", "integrity": "verified",
                                 "linuxSandbox": "adequate", "temporaryProfileRemoved": True},
            "sharedService": {"source": "mybrowser-custom", "integrity": "verified",
                              "typescriptLaunch": True, "pythonLaunch": True, "pythonNavigation": 200,
                              "crossClientStop": True},
            "rollback": {"baselineVersion": "baseline", "customVersion": "custom", "restoredVersion": "custom"},
        }
        completed = type("Completed", (), {"returncode": 0, "stdout": json.dumps(result), "stderr": ""})()
        with patch.object(runtime, "validate_work_root", return_value=self.work), \
                patch.object(runtime.runtime_files, "verify_distribution"), \
                patch.object(runtime, "run_helper", return_value=completed):
            with self.assertRaisesRegex(ValueError, "was not cleaned"):
                runtime.run(self.args)
        self.assertFalse(self.work.exists())


if __name__ == "__main__":
    unittest.main()
