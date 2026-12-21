"""Exercise recovery and evidence rules without downloading Chromium."""
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
try:
    import linux_task as task
finally:
    sys.path.pop(0)


class StageTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        directories = patch.multiple(task, CHECKOUT=self.root, LOGS=self.root)
        directories.start()
        self.addCleanup(directories.stop)

    def make(self, stage):
        stage_task = task.Task(stage, 4)
        stage_task.update(revision=task.REV, depsSha256="deps", depotRevision=task.TOOLS_REV)
        return stage_task

    def test_config_is_declarative_and_rechecked_for_hooks(self):
        config = self.root / ".gclient"
        sync = self.make("sync")
        sync.configuration()
        hooks = self.make("hooks")
        hooks.configuration()
        self.assertEqual(hooks.state["configSha256"], sync.state["configSha256"])
        untrusted = config.read_bytes() + b"raise AssertionError('modified configuration')\n"
        config.write_bytes(untrusted)
        for stage in (sync, hooks):
            with self.assertRaisesRegex(ValueError, "Unexpected gclient"):
                stage.configuration()
        self.assertEqual(config.read_bytes(), untrusted)

    def test_replaced_parent_or_deps_cannot_be_reused(self):
        sync = self.make("sync")
        sync.configuration()
        source = self.make("source")
        source.update(status="passed")
        Path(source.state["log"]).write_text("source evidence\n")
        source.update(logSha256=task.digest(Path(source.state["log"])))
        task.save(self.root / "passed-source.json", source.state)
        sync.prerequisite("source")
        Path(sync.state["log"]).write_text("sync evidence\n")
        (self.root / "dependencies.txt").write_text("dependency evidence\n")
        sync.update(status="passed", dependenciesSha256=task.digest(self.root / "dependencies.txt"))
        sync.update(logSha256=task.digest(Path(sync.state["log"])))
        task.save(self.root / "passed-sync.json", sync.state)
        hooks = self.make("hooks")
        hooks.configuration()
        hooks.prerequisite("sync")
        self.assertEqual(hooks.state["dependenciesSha256"], sync.state["dependenciesSha256"])
        task.save(self.root / "passed-source.json", dict(source.state, log="different.log"))
        with self.assertRaisesRegex(ValueError, "Stale sync"):
            hooks.prerequisite("sync")
        hooks.update(depsSha256="different")
        with self.assertRaisesRegex(ValueError, "Missing valid"):
            hooks.prerequisite("sync")
        task.save(self.root / "passed-source.json", source.state)
        hooks.update(depsSha256="deps")
        (self.root / "dependencies.txt").write_text("changed dependencies\n")
        with self.assertRaisesRegex(ValueError, "changed dependency inventory"):
            hooks.prerequisite("sync")
        (self.root / "dependencies.txt").write_text("dependency evidence\n")
        Path(sync.state["log"]).unlink()
        with self.assertRaisesRegex(ValueError, "Missing sync log"):
            hooks.prerequisite("sync")
        Path(sync.state["log"]).write_text("sync evidence\n")
        sync.update(logSha256=task.digest(Path(sync.state["log"])))
        task.save(self.root / "passed-sync.json", sync.state)
        Path(sync.state["log"]).write_text("rewritten sync evidence\n")
        with self.assertRaisesRegex(ValueError, "Changed sync log"):
            hooks.prerequisite("sync")

    def test_failed_retry_invalidates_success_pointers_but_preserves_logs(self):
        retry = self.make("sync")
        for name in task.STAGES:
            task.save(self.root / ("passed-" + name + ".json"), {"stage": name})
        with patch.object(retry, "sample"), patch.object(retry, "tools"), \
                patch.object(retry, "source", side_effect=ValueError("changed checkout")):
            with self.assertRaisesRegex(ValueError, "changed checkout"):
                retry.execute()
        self.assertEqual([f.name for f in self.root.glob("passed-*.json")], ["passed-source.json"])
        self.assertEqual(json.loads(retry.log.with_suffix(".json").read_text())["stage"], "sync")

    def test_drive_reserve_rejects_even_with_empty_linux_filesystem(self):
        with patch.object(task.shutil, "disk_usage") as disk:
            disk.return_value.free = 103 * task.GIB
            with self.assertRaisesRegex(ValueError, "Disk reserve"):
                self.make("sync").sample()

    def test_success_without_commands_still_writes_and_seals_a_log(self):
        stage = self.make("source")
        with patch.object(stage, "execute"), patch.object(stage, "sample"):
            self.assertEqual(stage.main(), 0)
        self.assertIn("source passed", Path(stage.state["log"]).read_text())
        self.assertEqual(json.loads(Path(stage.state["log"]).with_suffix(".json").read_text())["stage"], "source")
        self.assertEqual(stage.state["status"], "passed")
        self.assertEqual(stage.state["logSha256"], task.digest(Path(stage.state["log"])))
        self.assertTrue((self.root / "passed-source.json").is_file())

    def test_typescript_runtime_evidence_must_match_exact_build(self):
        stage = self.make("test-baseline")
        record = {"sha256": "binary", "version": task.PIN["tag"]}
        valid = {"state": "runtime-passed", "expect": "baseline", "platform": "linux",
                 "binarySha256": "binary", "version": task.PIN["tag"], "observedRevision": task.REV,
                 "source": "external-chromium", "buildIdentity": None, "temporaryProfileRemoved": True}
        stage.validate_typescript_runtime(valid, "baseline", record)
        for change in ({"binarySha256": "other"}, {"observedRevision": "wrong"}, {"buildIdentity": "MB-0001"},
                       {"state": "runtime-failed"}, {"source": "playwright-standard"},
                       {"temporaryProfileRemoved": False}):
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, "runtime evidence|Baseline|Linux"):
                stage.validate_typescript_runtime({**valid, **change}, "baseline", record)
        patched = {**valid, "expect": "patched", "buildIdentity": "MyBrowser",
                   "linuxSandbox": "adequate"}
        stage.validate_typescript_runtime(patched, "patched", record)
        with self.assertRaisesRegex(ValueError, "identity|sandbox"):
            stage.validate_typescript_runtime({**patched, "linuxSandbox": "inadequate"}, "patched", record)

    def test_typescript_runtime_uses_owned_node_and_never_writes_source(self):
        stage = self.make("test-baseline")
        runtime_root = self.root / "runtime"
        runtime_root.mkdir()
        source = self.root / "source"
        sdk = source / "packages/typescript-sdk/dist"
        sdk.mkdir(parents=True)
        (sdk / "index.js").write_text("export {};\n")
        (sdk / "runtime.js").write_text("export {};\n")
        (sdk / "service.js").write_text("export {};\n")
        (sdk / "signed-binary.js").write_text("export {};\n")
        (sdk.parent / "package.json").write_text('{"type":"module"}\n')
        node = runtime_root / "node"
        node.write_text("node")
        node.chmod(0o755)
        self.make_typescript_dependencies(source / "node_modules")
        record = {"sha256": "binary", "version": task.PIN["tag"]}
        result = {"state": "runtime-passed", "expect": "baseline", "platform": "linux",
                  "binarySha256": "binary", "version": task.PIN["tag"], "observedRevision": task.REV,
                  "source": "external-chromium", "buildIdentity": None, "temporaryProfileRemoved": True}

        def run(*command, **options):
            self.assertEqual(command[0], node.resolve())
            self.assertIn("--sdk", command)
            staged = Path(command[command.index("--sdk") + 1])
            self.assertTrue(staged.is_relative_to(runtime_root))
            self.assertEqual((staged / "index.js").read_text(), "export {};\n")
            self.assertEqual(options["env"]["NODE_PATH"], str(runtime_root / "node_modules"))
            self.assertEqual(options["env"]["PLAYWRIGHT_BROWSERS_PATH"], "0")
            options["output"].write(json.dumps(result).encode())

        with patch.multiple(task, ROOT=runtime_root, SRC=source, BINARY=source / "out/chrome",
                            KERNEL=source / "kernel", LOGS=self.root), \
                patch.dict(task.os.environ, {"MYBROWSER_NODE": str(node)}), \
                patch.object(stage, "run", side_effect=run):
            stage.run_type_script_runtime("baseline", record)
        self.assertEqual(stage.state["typescriptRuntime"], result)
        self.assertFalse((sdk / "node_modules").exists())
        self.assertEqual((runtime_root / "sdk-runtime/typescript-sdk/index.js").read_text(), "export {};\n")
        self.assertEqual(json.loads((runtime_root / "sdk-runtime/typescript-sdk/package.json").read_text()),
                         {"type": "module"})
        for name in ("playwright", "playwright-core"):
            self.assertTrue((runtime_root / "node_modules" / name / "package.json").is_file())
            self.assertTrue((source / "node_modules" / name / "package.json").is_file())

    def test_typescript_runtime_rejects_an_unpinned_local_driver(self):
        stage = self.make("test-baseline")
        runtime_root = self.root / "runtime"
        source = self.root / "source"
        (runtime_root / "node_modules/playwright").mkdir(parents=True)
        (runtime_root / "node_modules/playwright/package.json").write_text(
            '{"name":"playwright","version":"1.65.0"}\n')
        self.make_typescript_dependencies(source / "node_modules")
        with patch.multiple(task, ROOT=runtime_root, KERNEL=source / "kernel"):
            with self.assertRaisesRegex(ValueError, "Unexpected TypeScript runtime dependency"):
                stage.validate_typescript_dependencies()

    def make_typescript_dependencies(self, root):
        for name in ("playwright", "playwright-core"):
            path = root / name
            path.mkdir(parents=True)
            (path / "package.json").write_text(json.dumps({"name": name, "version": "1.65.1"}))
            (path / "index.js").write_text("module.exports = {};\n")

    def test_node_selection_requires_absolute_owned_executable(self):
        runtime_root = self.root / "runtime"
        node = runtime_root / "node"
        node.parent.mkdir()
        node.write_text("node")
        node.chmod(0o755)
        with patch.multiple(task, ROOT=runtime_root), patch.dict(task.os.environ, {"MYBROWSER_NODE": str(node)}):
            self.assertEqual(task.bundled_node(), node.resolve())
        with patch.multiple(task, ROOT=runtime_root, SRC=self.root / "empty-source"), \
                patch.dict(task.os.environ, {"MYBROWSER_NODE": "node"}):
            with self.assertRaisesRegex(ValueError, "project-owned"):
                task.bundled_node()

    def test_saved_baseline_requires_current_dependency_inventory(self):
        stage = self.make("baseline")
        (self.root / "dependencies.txt").write_text("dependencies")
        dependencies = task.digest(self.root / "dependencies.txt")
        stage.update(version=task.PIN["tag"], gnArgs="args", dependenciesSha256=dependencies)
        out = self.root / "out"
        out.mkdir()
        (out / "chrome").write_text("binary")
        files = {"chromeSha256": "binary", "sha256": "runtime"}
        with patch.multiple(task, ROOT=self.root), patch.object(task, "OUT", out), \
                patch.object(task, "verify_distribution"), \
                patch.object(task, "stage_distribution", return_value={"directory": "saved"}) as stage_distribution:
            stage.stage_baseline_distribution(files)
            record = stage_distribution.call_args.args[-1]
            self.assertEqual(record["dependenciesSha256"], dependencies)
            self.assertEqual(record["depsSha256"], dependencies)
            (self.root / "dependencies.txt").write_text("changed")
            with self.assertRaisesRegex(ValueError, "changed before baseline staging"):
                stage.stage_baseline_distribution(files)

    def test_custom_acceptance_uses_latest_saved_baseline_and_component_summaries(self):
        stage = self.make("accept-custom")
        runtime_root = self.root / "runtime"
        releases = runtime_root / "releases"
        patched = releases / "patched"
        baseline = releases / "baseline"
        patched.mkdir(parents=True)
        baseline.mkdir()
        identity = "MyBrowser 0.1.0 (local-dev, MB-0001) upstream " + task.REV
        runtime = {
            "state": "custom-runtime-passed", "expect": "patched", "platform": "linux",
            "binarySha256": "patched-binary",
            "provenance": {"source": "mybrowser", "purpose": "development",
                           "upstreamRevision": task.REV, "patchVersion": "MB-0001"},
            "typescriptDirect": {"source": "mybrowser-custom", "integrity": "verified",
                                 "linuxSandbox": "adequate", "temporaryProfileRemoved": True},
            "sharedService": {"source": "mybrowser-custom", "integrity": "verified",
                              "typescriptLaunch": True, "pythonLaunch": True,
                              "pythonNavigation": 200, "crossClientStop": True},
            "rollback": {"baselineVersion": "baseline", "customVersion": "custom", "restoredVersion": "custom"},
            "temporaryProfilesRemoved": True, "developmentKeysRemoved": True,
        }
        files = {"scope": "linux-components-v1", "manifest": "original", "sha256": "patched-runtime",
                 "count": 2, "bytes": 3, "chromeSha256": "patched-binary"}
        baseline_files = {**files, "sha256": "baseline-runtime", "chromeSha256": "baseline-binary"}
        baseline_info = {"directory": str(baseline), "files": 3, "state": "unsigned-candidate"}
        custom_record = {"sha256": files["chromeSha256"], "runtimeSha256": files["sha256"],
                         "patchVersion": "MB-0001", "buildIdentity": identity,
                         "dependenciesSha256": "dependencies", "revision": task.REV}
        baseline_record = {"sha256": "baseline-binary", "runtimeSha256": "baseline-runtime",
                           "dependenciesSha256": "dependencies", "depsSha256": "dependencies",
                           "revision": task.REV}
        (patched / "build-record.json").write_text(json.dumps(custom_record))
        (baseline / "build-record.json").write_text(json.dumps(baseline_record))
        records = {
            "patched": {"log": str(self.root / "run-patched.log"), "sha256": files["chromeSha256"],
                        "runtimeFiles": files, "dependenciesSha256": "dependencies",
                        "baselineDistribution": {"directory": "stale-baseline"}},
            "test-patched": {"typescriptRuntime": {"state": "runtime-passed", "buildIdentity": identity}},
            "stage-bundle": {"candidate": {"directory": str(patched)}},
            "baseline": {"log": str(self.root / "run-baseline.log"), "sha256": "baseline-binary",
                         "runtimeFiles": baseline_files, "dependenciesSha256": "dependencies",
                         "baselineDistribution": baseline_info},
        }
        summaries = {}
        real_save = task.save

        def save(path, value):
            if path.name.endswith("runtime-summary.json"):
                summaries[path.name] = value
                self.assertTrue(path.is_relative_to(self.root))
                return
            real_save(path, value)

        def run(*command, **options):
            offset = 2 if command[0] == "python3" else 1
            values = dict(zip(command[offset::2], command[offset + 1::2]))
            self.assertEqual(values["--distribution"], patched)
            self.assertEqual(values["--baseline-distribution"], baseline)
            self.assertEqual(values["--manifest"], Path(records["patched"]["log"]).with_suffix(".files.json"))
            self.assertEqual(values["--baseline-manifest"], Path(records["baseline"]["log"]).with_suffix(".files.json"))
            self.assertEqual(values["--expected"], stage.log.with_suffix(".patched-runtime-summary.json"))
            self.assertEqual(values["--baseline-expected"], stage.log.with_suffix(".baseline-runtime-summary.json"))
            self.assertEqual(summaries[stage.log.with_suffix(".patched-runtime-summary.json").name], files)
            self.assertEqual(summaries[stage.log.with_suffix(".baseline-runtime-summary.json").name], baseline_files)
            Path(values["--output"]).write_text(json.dumps(runtime))
            options["output"].write(json.dumps(runtime).encode())

        with patch.multiple(task, ROOT=runtime_root, KERNEL=runtime_root / "kernel", LOGS=self.root), \
                patch.object(stage, "prerequisite", side_effect=lambda name: records[name]), \
                patch.object(task, "verify_distribution") as verify, patch.object(task, "save", side_effect=save), \
                patch.object(task, "bundled_node", return_value=Path("/owned/node")), \
                patch.object(stage, "run", side_effect=run):
            (runtime_root / "runtime-venv/bin").mkdir(parents=True)
            (runtime_root / "runtime-venv/bin/python").write_text("python")
            (runtime_root / "kernel/scripts").mkdir(parents=True)
            (runtime_root / "kernel/scripts/custom_bundle_runtime.py").write_text("script")
            (runtime_root / "sdk-runtime/typescript-sdk").mkdir(parents=True)
            (runtime_root / "sdk-runtime/typescript-sdk/index.js").write_text("export {};\n")
            (runtime_root / "node_modules/playwright").mkdir(parents=True)
            (runtime_root / "node_modules/playwright/package.json").write_text("{}")
            stage.accept_custom()
        self.assertEqual(verify.call_args_list[0].args, (patched, Path(records["patched"]["log"]).with_suffix(".files.json"), files))
        self.assertEqual(verify.call_args_list[1].args, (baseline, Path(records["baseline"]["log"]).with_suffix(".files.json"), baseline_files))
        self.assertEqual(stage.state["customBundleRuntime"], runtime)


class GnGenGuardTests(unittest.TestCase):
    def test_skips_gn_gen_when_args_unchanged_and_build_ninja_exists(self):
        with tempfile.TemporaryDirectory() as tmp:
            src_dir = Path(tmp)
            out_dir = src_dir / "out" / "MyBrowserLinux"
            out_dir.mkdir(parents=True)
            args_gn = out_dir / "args.gn"
            args_gn.write_text("is_debug = false\nis_component_build = true\n", encoding="utf-8")
            (out_dir / "build.ninja").write_text("# ninja\n", encoding="utf-8")
            os.utime(args_gn, (1700000000, 1700000000))
            before_mtime = args_gn.stat().st_mtime

            runner = MagicMock()
            ran = task.ensure_gn_gen(
                src_dir, out_dir,
                "is_debug = false  \r\nis_component_build = true\r\n",
                runner=runner)

            self.assertFalse(ran)
            runner.assert_not_called()
            self.assertEqual(args_gn.stat().st_mtime, before_mtime)

    def test_runs_gn_gen_when_args_changed(self):
        with tempfile.TemporaryDirectory() as tmp:
            src_dir = Path(tmp)
            out_dir = src_dir / "out" / "MyBrowserLinux"
            out_dir.mkdir(parents=True)
            (out_dir / "args.gn").write_text("is_debug = true\n", encoding="utf-8")
            (out_dir / "build.ninja").write_text("# ninja\n", encoding="utf-8")

            runner = MagicMock()
            ran = task.ensure_gn_gen(src_dir, out_dir, "is_debug = false\n", runner=runner)

            self.assertTrue(ran)
            runner.assert_called_once()
            self.assertEqual((out_dir / "args.gn").read_text(encoding="utf-8"), "is_debug = false\n")

    def test_runs_gn_gen_when_build_ninja_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            src_dir = Path(tmp)
            out_dir = src_dir / "out" / "MyBrowserLinux"
            out_dir.mkdir(parents=True)
            (out_dir / "args.gn").write_text("is_debug = false\n", encoding="utf-8")

            runner = MagicMock()
            ran = task.ensure_gn_gen(src_dir, out_dir, "is_debug = false\n", runner=runner)

            self.assertTrue(ran)
            runner.assert_called_once()
