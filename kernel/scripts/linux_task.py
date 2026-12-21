"""One resumable Chromium stage inside the dedicated Linux Docker workspace."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess as sp
import sys
import time
from datetime import datetime, timezone

from patch import run as patch
from runtime_files import write_manifest, verify_manifest, verify_distribution, stage_distribution

ROOT = Path("/work")
KERNEL = Path(__file__).resolve().parents[1]
PIN = json.loads((KERNEL / "manifests/chromium.json").read_text())
REV = PIN["revision"]
DEPOT = ROOT / "depot_tools"
TOOLS_REV = "85d0a225084de9575bd1ae560bd94f313c6dc4db"
TOOLS_URL = "https://chromium.googlesource.com/chromium/tools/depot_tools.git"
CHECKOUT = ROOT / "checkout"
SRC = CHECKOUT / "src"
_OUT_NAME = os.environ.get("MYBROWSER_OUT_DIR", "MyBrowserLinux")
_LOGS_NAME = os.environ.get("MYBROWSER_LOGS_DIR", "logs")
if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,79}", _OUT_NAME):
    raise ValueError("Invalid MYBROWSER_OUT_DIR")
if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,79}", _LOGS_NAME):
    raise ValueError("Invalid MYBROWSER_LOGS_DIR")
OUT = SRC / "out" / _OUT_NAME
BINARY = OUT / "chrome"
LOGS = ROOT / _LOGS_NAME
GIB = 1024 ** 3
WSL_RUNTIME = os.environ.get("MYBROWSER_WSL_RUNTIME") == "1"
METER = Path("/mnt/d/src/chromium-linux/disk-meter" if WSL_RUNTIME else "/host-d")
STAGES = ("source", "sync", "hooks", "baseline", "test-baseline", "patched", "test-patched",
          "stage-bundle", "accept-custom")


def now():
    return datetime.now(timezone.utc).isoformat()


def save(file, value):
    temp = file.with_suffix(".tmp")
    temp.write_text(json.dumps(value, indent=2) + "\n")
    temp.replace(file)


def require(ok, message):
    if not ok:
        raise ValueError(message)


def _normalize_gn_args(content):
    lines = [line.rstrip() for line in content.replace("\r\n", "\n").split("\n")]
    return "\n".join(lines).strip()


def should_run_gn_gen(out_dir, expected_args, force=False):
    """Return True only when the build graph must be regenerated."""
    if force:
        return True
    build_ninja = Path(out_dir) / "build.ninja"
    args_gn = Path(out_dir) / "args.gn"
    if not build_ninja.is_file() or not args_gn.is_file():
        return True
    current_args = args_gn.read_text(encoding="utf-8")
    return _normalize_gn_args(current_args) != _normalize_gn_args(expected_args)


def ensure_gn_gen(src_dir, out_dir, expected_args, *, force=False, runner=sp.run):
    """Run gn gen only when the graph is missing or args.gn changed.

    When skipping, do not rewrite args.gn: even a no-op write changes its
    mtime and would make autoninja regenerate the graph later.
    """
    if not should_run_gn_gen(out_dir, expected_args, force=force):
        print(f"[linux_task] args.gn unchanged and build.ninja exists; skipping gn gen for {out_dir}")
        return False

    src_dir = Path(src_dir)
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    args_gn = out_dir / "args.gn"
    normalized = expected_args.replace("\r\n", "\n").rstrip() + "\n"
    if not args_gn.is_file() or args_gn.read_text(encoding="utf-8") != normalized:
        args_gn.write_text(normalized, encoding="utf-8")
    try:
        rel_out = out_dir.relative_to(src_dir)
    except ValueError:
        rel_out = out_dir
    runner(["gn", "gen", str(rel_out), "--fail-on-unused-args"],
           cwd=str(src_dir), check=True)
    return True


def read(directory, *cmd):
    return sp.check_output(cmd, cwd=directory, text=True, timeout=180).strip()


def digest(path):
    sha = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            sha.update(block)
    return sha.hexdigest()


def bundled_node():
    """Prefer an explicit project runtime, then Chromium's pinned Linux Node."""
    candidates = [os.environ.get("MYBROWSER_NODE"),
                  str(SRC / "third_party/node/linux/node-linux-x64/bin/node"),
                  str(ROOT / "sdk-runtime/node/bin/node")]
    for candidate in candidates:
        if not candidate:
            continue
        path = Path(candidate)
        if path.is_absolute() and path.is_file() and not path.is_symlink() and os.access(path, os.X_OK):
            return path.resolve(strict=True)
    raise ValueError("Missing a project-owned Linux Node runtime; run Chromium hooks first")


class Task:
    def __init__(self, stage, jobs):
        self.stage, self.jobs = stage, jobs
        self.log = LOGS / (datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ") + "-" + stage + ".log")
        self.state = dict(stage=stage, status="running", startedAt=now(), targetRevision=REV,
                          jobs=jobs, log=str(self.log), output=str(OUT), completedCommands=[],
                          resume=f"pwsh -File kernel/scripts/docker-linux.ps1 -Stage {stage} -Jobs {jobs}")

    def update(self, **fields):
        self.state.update(fields, updatedAt=now())
        save(LOGS / "state.json", self.state)
        save(self.log.with_suffix(".json"), self.state)

    def sample(self):
        free = shutil.disk_usage(METER).free
        peak = Path("/sys/fs/cgroup/memory.peak")
        self.update(driveFreeBytes=free, minDriveFreeBytes=min(free, self.state.get("minDriveFreeBytes", free)),
                    cgroupPeakBytes=int(peak.read_text()) if not WSL_RUNTIME and peak.exists() else None)
        require(free > 105 * GIB and shutil.disk_usage(ROOT).free > 8 * GIB, "Disk reserve reached")

    def run(self, *cmd, cwd=SRC, output=None, env=None):
        self.sample()
        label = " ".join(map(str, cmd))
        print(now(), label, flush=True)
        self.update(command=label, cwd=str(cwd))
        with self.log.open("ab") as log:
            log.write((now() + " " + label + "\n").encode())
            log.flush()
            process = sp.Popen(cmd, cwd=cwd, stdout=output or log, stderr=log,
                               start_new_session=True, env=env)
            try:
                while process.poll() is None:
                    try:
                        process.wait(15)
                    except sp.TimeoutExpired:
                        with self.log.open("rb") as reader:
                            reader.seek(max(0, self.log.stat().st_size - 4096))
                            tail = reader.read().decode(errors="replace")
                        matches = re.findall(r"\[(\d+/\d+)\]|\((\d+/\d+)\)", tail)
                        self.state.update(logBytes=self.log.stat().st_size,
                                          progress="".join(matches[-1]) if matches else None)
                        self.sample()
                require(process.returncode == 0, f"{cmd[0]} exited {process.returncode}, see {self.log}")
            finally:
                if process.poll() is None:
                    os.killpg(process.pid, signal.SIGTERM)
                    try:
                        process.wait(25)
                    except sp.TimeoutExpired:
                        os.killpg(process.pid, signal.SIGKILL)
                        process.wait()
        self.state["completedCommands"].append(label)
        self.update(command=None, progress=None)

    def tools(self):
        if self.stage == "init" and not DEPOT.exists():
            self.run("git", "init", "-q", DEPOT, cwd=ROOT)
            self.run("git", "remote", "add", "origin", TOOLS_URL, cwd=DEPOT)
        require(read(DEPOT, "git", "remote", "get-url", "origin") == TOOLS_URL, "Unexpected depot_tools remote")
        if self.stage == "init" and not (DEPOT / ".git/index").exists():
            self.run("git", "fetch", "--depth=1", "origin", TOOLS_REV, cwd=DEPOT)
            self.run("git", "checkout", "--detach", TOOLS_REV, cwd=DEPOT)
        require(read(DEPOT, "git", "rev-parse", "HEAD") == TOOLS_REV, "Unexpected depot_tools revision")
        require(not read(DEPOT, "git", "status", "--porcelain", "-uno"), "Edited depot_tools files")
        self.update(depotRevision=TOOLS_REV, git=read(ROOT, "git", "--version"), python=sys.version.split()[0])
        if self.stage == "init":
            self.run(DEPOT / "ensure_bootstrap", cwd=ROOT)
            self.run(DEPOT / "python-bin/python3", "--version", cwd=ROOT)
            self.run("gclient", "help", "sync", cwd=ROOT)
            self.run("cipd", "version", cwd=ROOT)

    def source(self):
        if self.stage == "source" and not SRC.exists():
            self.run("git", "init", "-q", SRC, cwd=CHECKOUT)
            self.run("git", "remote", "add", "origin", PIN["upstream"])
        require(read(SRC, "git", "remote", "get-url", "origin") == PIN["upstream"], "Unexpected source remote")
        if self.stage == "source" and not (SRC / ".git/index").exists():
            require(not any(f.name != ".git" for f in SRC.iterdir()), "Partial worktree requires inspection")
            ref = "refs/tags/" + PIN["tag"]
            if sp.run(["git", "rev-list", "--objects", "--missing=error", "--quiet", ref], cwd=SRC,
                      stderr=sp.DEVNULL).returncode:
                self.run("git", "fetch", "--depth=1", "--no-tags", "--no-auto-gc", "--refetch",
                         "--no-filter", "origin", ref + ":" + ref)
            require(read(SRC, "git", "rev-parse", ref + "^{commit}") == REV, "Tag mismatch")
            self.run("git", "checkout", "--detach", REV)
        head = read(SRC, "git", "rev-parse", "HEAD")
        require(head == REV, "Unexpected HEAD")
        version = dict(line.split("=", 1) for line in (SRC / "chrome/VERSION").read_text().splitlines() if "=" in line)
        tag = ".".join(version[k] for k in ("MAJOR", "MINOR", "BUILD", "PATCH"))
        require(tag == PIN["tag"], "chrome/VERSION mismatch")
        self.update(revision=head, version=tag, depsSha256=digest(SRC / "DEPS"))
        if self.stage == "source":
            ref = "refs/tags/" + PIN["tag"]
            if sp.run(["git", "show-ref", "--verify", "--quiet", ref], cwd=SRC).returncode:
                # An explicit shallow fetch can have written only FETCH_HEAD.
                require(read(SRC, "git", "rev-parse", "FETCH_HEAD^{commit}") == REV, "Unexpected FETCH_HEAD")
                self.run("git", "fetch", "--depth=1", "--no-tags", "--no-auto-gc", "origin", ref + ":" + ref)
            require(read(SRC, "git", "rev-parse", ref + "^{commit}") == REV, "Tag mismatch")
            self.run("git", "fsck", "--connectivity-only", "--no-dangling")
            self.run("git", "rev-list", "--objects", "--missing=error", "--quiet", REV)
        status = patch("check", SRC)
        self.update(patchState=status)
        return status

    def configuration(self):
        config = CHECKOUT / ".gclient"
        # gclient evaluates this file as Python. Accept only the declaration we wrote.
        spec = "solutions = " + repr([dict(name="src", url=PIN["upstream"], managed=False,
                                         deps_file="DEPS", custom_deps={}, custom_vars={})]) + "\n"
        if self.stage == "sync" and not config.exists():
            with config.open("xb") as handle:
                handle.write(spec.encode())
        require(not config.is_symlink() and config.is_file() and config.read_bytes() == spec.encode(),
                "Unexpected gclient configuration")
        self.update(configSha256=digest(config))

    def sync(self):
        self.run("gclient", "sync", "--nohooks", "--no-history", "--jobs", str(self.jobs),
                 "--revision", "src@" + REV, cwd=CHECKOUT)
        require(read(SRC, "git", "rev-parse", "HEAD") == REV, "Source moved during sync")
        with (LOGS / "dependencies.txt").open("w") as report:
            self.run("gclient", "revinfo", "-a", output=report, cwd=CHECKOUT)
        self.update(dependenciesSha256=digest(LOGS / "dependencies.txt"))

    def build(self, status):
        patched = self.stage == "patched"
        config_name = os.environ.get("MYBROWSER_GN_CONFIG", "configs/LinuxDev.gn")
        require(config_name in ("configs/LinuxDev.gn", "gn/LinuxRelease.gn", "gn/linux-release.args.gn"),
                "MYBROWSER_GN_CONFIG must be configs/LinuxDev.gn, gn/LinuxRelease.gn or gn/linux-release.args.gn")
        config_path = KERNEL / config_name
        require(config_path.is_file() and not config_path.is_symlink(), "Invalid GN config")
        args = config_path.read_text().strip() + "\n"
        if patched:
            original = self.prerequisite("baseline")
            baseline = self.prerequisite("test-baseline")
            # A new patch set may change patchState.sha256 while the unmodified
            # baseline binary, Chromium revision and GN args stay identical.
            # Reuse that baseline instead of rebuilding 85k targets.
            require(original["gnArgs"] == args and original["sha256"] == baseline["runtime"]["binarySha256"]
                    and original["sha256"] == baseline["typescriptRuntime"]["binarySha256"]
                    and baseline["runtime"]["expect"] == baseline["typescriptRuntime"]["expect"] == "baseline",
                    "Run the unmodified baseline and its runtime check first")
            if status["state"] == "clean":
                self.restore_baseline_runtime(original)
                status = patch("apply", SRC)
                self.update(patchState=status)
        else:
            require(status["state"] == "clean", "Baseline requires unmodified source")
        OUT.mkdir(parents=True, exist_ok=True)
        self.update(gnArgs=args, gn=read(SRC, "gn", "--version"),
                    clang=read(SRC, "third_party/llvm-build/Release+Asserts/bin/clang", "--version"))
        ensure_gn_gen(
            SRC, OUT, args,
            runner=lambda cmd, cwd, check: self.run(*cmd, cwd=Path(cwd)))
        self.run("autoninja", "-C", OUT, "-j", str(self.jobs), "chrome")
        self.run("autoninja", "-C", OUT, "-j", str(self.jobs), "chrome")
        require(BINARY.is_file() and patch("check", SRC) == status, "Build output or patch state invalid")
        files = write_manifest(OUT, self.log.with_suffix(".files.json"))
        self.update(binary=str(BINARY), sha256=files["chromeSha256"], runtimeFiles=files,
                    patchVersion="+".join(status["patches"]) if patched else None)
        if patched:
            self.update(baselineDistribution=original.get("baselineDistribution"))
        if not patched:
            self.stage_baseline_distribution(files)

    def restore_baseline_runtime(self, original):
        """Restore the saved unmodified runtime into OUT before a new patch run.

        Build objects stay in place, so autoninja only has to rebuild the
        patched translation units instead of all 85k baseline targets.
        """
        distribution = original.get("baselineDistribution")
        require(isinstance(distribution, dict) and isinstance(distribution.get("directory"), str),
                "Missing saved baseline distribution")
        directory = Path(distribution["directory"])
        manifest = Path(original["log"]).with_suffix(".files.json")
        verify_distribution(directory, manifest, original["runtimeFiles"])
        rows = json.loads(manifest.read_text())["files"]
        for row in rows:
            target = OUT / row["path"]
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(directory / row["path"], target)
            # Preserve the manifest's exact mode. normalize it here; the runtime
            # manifest binds the mode and verify_manifest compares its digest.
            target.chmod(row["mode"])
        verify_manifest(OUT, manifest, original["runtimeFiles"])

    def stage_baseline_distribution(self, files):
        release = ROOT / "releases"
        release.mkdir(exist_ok=True)
        require(not release.is_symlink(), "Invalid releases directory")
        record = {key: self.state[key] for key in
                  ("revision", "version", "dependenciesSha256", "depotRevision", "gnArgs")}
        require(isinstance(record["dependenciesSha256"], str) and record["dependenciesSha256"],
                "Baseline requires verified dependency evidence")
        require(record["dependenciesSha256"] == digest(LOGS / "dependencies.txt"),
                "Dependency inventory changed before baseline staging")
        record.update(depsSha256=self.state["dependenciesSha256"],
                      sha256=files["chromeSha256"], runtimeSha256=files["sha256"],
                      patchVersion=None, source="upstream-baseline")
        destination = release / (self.log.stem + "-baseline")
        baseline = stage_distribution(OUT, self.log.with_suffix(".files.json"), files, destination, record)
        verify_distribution(destination, self.log.with_suffix(".files.json"), files)
        self.update(baselineDistribution=baseline)

    def execute(self):
        self.sample()
        self.tools()
        if self.stage == "init":
            return
        # Invalidate only stage pointers. Per-run evidence, downloads and objects survive retries.
        # Rolling back a custom patch does not invalidate the unmodified Chromium
        # baseline; only the patched/test-patched evidence becomes stale.
        first = "patched" if self.stage == "rollback" else self.stage
        for name in STAGES[STAGES.index(first):]:
            (LOGS / ("passed-" + name + ".json")).unlink(missing_ok=True)
        status = self.source()
        if self.stage not in ("source", "rollback"):
            self.configuration()
        if self.stage in ("source", "sync", "hooks"):
            require(status["state"] == "clean", "Apply patches only after the upstream baseline")
        if self.stage == "sync":
            self.prerequisite("source")
            self.sync()
        elif self.stage == "hooks":
            self.prerequisite("sync")
            self.run("gclient", "runhooks", cwd=CHECKOUT)
            lastchange = (SRC / "build/util/LASTCHANGE").read_text().strip()
            require(REV in lastchange, "LASTCHANGE does not identify the pinned commit")
            self.update(gn=read(SRC, "gn", "--version"), lastchange=lastchange,
                        minibranch=(SRC / "build/util/MINIBRANCH").read_text().strip(),
                        clang=read(SRC, "third_party/llvm-build/Release+Asserts/bin/clang", "--version"))
        elif self.stage in ("baseline", "patched"):
            self.prerequisite("hooks")
            self.build(status)
        elif self.stage.startswith("test-"):
            expect = self.stage[5:]
            record = self.prerequisite(expect)
            # Baseline evidence belongs to the unmodified Chromium revision. A
            # changed custom patch manifest must not invalidate it.
            state_matches = (status["state"] == "clean" and
                             status["revision"] == record["patchState"].get("revision")) \
                if expect == "baseline" else status == record["patchState"]
            require(state_matches and digest(BINARY) == record["sha256"], "Build mismatch")
            inventory = Path(record["log"]).with_suffix(".files.json")
            verify_manifest(OUT, inventory, record["runtimeFiles"])
            venv = ROOT / "runtime-venv"
            self.run("python3", "-m", "venv", venv, cwd=ROOT)
            python = venv / "bin/python"
            self.run(python, "-m", "pip", "install", "--disable-pip-version-check", "playwright==1.65.1", cwd=ROOT)
            with self.log.with_suffix(".runtime").open("wb") as result:
                self.run(python, KERNEL / "scripts/patch_runtime.py", "--binary", BINARY,
                         "--expect", expect, cwd=ROOT, output=result)
            runtime = json.loads(self.log.with_suffix(".runtime").read_text())
            require(runtime["binarySha256"] == record["sha256"], "Tested a different executable")
            self.run_type_script_runtime(expect, record)
            verified_files = verify_manifest(OUT, inventory, record["runtimeFiles"])
            self.update(runtime=runtime, typescriptRuntime=self.state["typescriptRuntime"], runtimeFiles=verified_files)
        elif self.stage == "accept-custom":
            self.accept_custom()
        elif self.stage == "stage-bundle":
            build = self.prerequisite("patched")
            test = self.prerequisite("test-patched")
            runtime = test["runtime"]
            require(status["state"] == "applied" and status == build["patchState"] == test["patchState"]
                    and runtime["expect"] == "patched" and runtime["state"] == "runtime-passed"
                    and runtime["observedRevision"] == REV and runtime["binarySha256"] == build["sha256"]
                    and runtime["buildIdentity"] and test["runtimeFiles"] == build["runtimeFiles"]
                    and test["typescriptRuntime"]["state"] == "runtime-passed"
                    and test["typescriptRuntime"]["expect"] == "patched"
                    and test["typescriptRuntime"]["binarySha256"] == build["sha256"]
                    and test["typescriptRuntime"]["buildIdentity"] == runtime["buildIdentity"]
                    and test["typescriptRuntime"]["linuxSandbox"] == "adequate",
                    "Missing matching custom build and runtime evidence")
            files = build["runtimeFiles"]
            self.sample()
            require(min(shutil.disk_usage(METER).free - 105 * GIB, shutil.disk_usage(ROOT).free - 8 * GIB)
                    > files["bytes"] + GIB, "Insufficient staging space")
            release = ROOT / "releases"
            release.mkdir(exist_ok=True)
            require(not release.is_symlink(), "Invalid releases directory")
            record = {k: build[k] for k in ("revision", "version", "patchVersion", "sha256", "depsSha256",
                                           "depotRevision", "gnArgs", "finishedAt")}
            record["depsSha256"] = build["dependenciesSha256"]
            require(isinstance(build.get("dependenciesSha256"), str)
                    and build["dependenciesSha256"] == test["dependenciesSha256"] == self.state["dependenciesSha256"],
                    "Dependency evidence differs between build and runtime")
            record["dependenciesSha256"] = build["dependenciesSha256"]
            record.update(runtimeSha256=files["sha256"], patchSha256=status["sha256"],
                          buildIdentity=runtime["buildIdentity"], testedAt=test["finishedAt"])
            self.update(candidate=stage_distribution(OUT, Path(build["log"]).with_suffix(".files.json"),
                                                     files, release / self.log.stem, record))
        elif self.stage == "rollback":
            self.update(patchState=patch("rollback", SRC))
        else:
            require(self.stage == "source", "Unrecognized stage")

    def run_type_script_runtime(self, expect, record):
        node = bundled_node()
        sdk = KERNEL.parent / "packages/typescript-sdk/dist"
        require(all((sdk / name).is_file() for name in ("index.js", "runtime.js", "service.js", "signed-binary.js")),
                "Build the TypeScript SDK before runtime checks")
        result_file = self.log.with_suffix(".typescript-runtime")
        self.validate_typescript_dependencies()
        environment = dict(os.environ, MYBROWSER_NODE=str(node))
        environment["NODE_PATH"] = str(ROOT / "node_modules")
        environment["PLAYWRIGHT_BROWSERS_PATH"] = "0"
        environment.pop("MYBROWSER_BUNDLE_ROOT", None)
        environment.pop("MYBROWSER_BUNDLE_KEY", None)
        environment.pop("MYBROWSER_BUNDLE_PURPOSE", None)
        # Never write into the mounted source checkout. Copy only the built JS
        # SDK to the dedicated runtime directory so its dependency lookup is isolated.
        sdk_runtime = ROOT / "sdk-runtime/typescript-sdk"
        sdk_runtime.mkdir(parents=True, exist_ok=True)
        require(not sdk_runtime.is_symlink(), "Unexpected TypeScript runtime directory")
        package = sdk.parent / "package.json"
        require(package.is_file() and not package.is_symlink()
                and json.loads(package.read_text()).get("type") == "module",
                "TypeScript SDK package must declare ES modules")
        shutil.copyfile(package, sdk_runtime / "package.json")
        shutil.copytree(sdk, sdk_runtime, dirs_exist_ok=True)
        with result_file.open("wb") as result:
            self.run(node, KERNEL / "scripts/typescript_runtime.mjs", "--binary", BINARY,
                     "--expect", expect, "--sdk", sdk_runtime, cwd=ROOT, output=result, env=environment)
        runtime = json.loads(result_file.read_text())
        self.validate_typescript_runtime(runtime, expect, record)
        self.update(typescriptRuntime=runtime)

    def validate_typescript_dependencies(self):
        """Use the pinned JS-only driver, staging it only on the dedicated disk."""
        root = ROOT / "node_modules"
        require(not root.is_symlink(), "Unexpected Node runtime directory")
        for name in ("playwright", "playwright-core"):
            path = root / name / "package.json"
            if path.is_file():
                package = json.loads(path.read_text())
                require(package.get("name") == name and package.get("version") == "1.65.1",
                        "Unexpected TypeScript runtime dependency: " + name)
                continue
            source = KERNEL.parent / "node_modules" / name
            source_package = source / "package.json"
            require(source_package.is_file() and not source_package.is_symlink(),
                    "Missing pinned TypeScript runtime dependency: " + name)
            package = json.loads(source_package.read_text())
            require(package.get("name") == name and package.get("version") == "1.65.1",
                    "Unexpected source runtime dependency: " + name)
            destination = root / name
            require(not destination.exists() and not destination.is_symlink(), "Unexpected runtime staging path")
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copytree(source, destination)
        require(not root.is_symlink(), "Unexpected Node runtime directory")

    def validate_typescript_runtime(self, runtime, expect, record):
        if expect != "standard":
            require(runtime.get("platform") == "linux", "TypeScript runtime did not run on Linux")
        if expect == "patched":
            require(runtime.get("buildIdentity") and runtime.get("linuxSandbox") == "adequate",
                    "Missing custom identity or Linux sandbox evidence")
        else:
            require(runtime.get("buildIdentity") is None, "Baseline contains a custom identity")
        require(runtime.get("state") == "runtime-passed" and runtime.get("expect") == expect
                and runtime.get("binarySha256") == record["sha256"]
                and runtime.get("version") == record["version"]
                and runtime.get("observedRevision") == REV
                and runtime.get("source") == "external-chromium"
                and runtime.get("temporaryProfileRemoved") is True,
                "TypeScript runtime evidence differs from the build")

    def accept_custom(self):
        build = self.prerequisite("patched")
        test = self.prerequisite("test-patched")
        original = self.prerequisite("baseline")
        staged = self.prerequisite("stage-bundle")
        candidate = Path(staged["candidate"]["directory"])
        record_path = candidate / "build-record.json"
        require(candidate.parent == ROOT / "releases" and candidate.is_dir() and not candidate.is_symlink(),
                "Invalid custom distribution")
        require(record_path.is_file() and not record_path.is_symlink(), "Missing custom build record")
        record = json.loads(record_path.read_text())
        require(record.get("sha256") == build["sha256"]
                and record.get("runtimeSha256") == build["runtimeFiles"]["sha256"]
                and record.get("patchVersion") == build.get("patchVersion", "MB-0001")
                and record.get("buildIdentity") == test["typescriptRuntime"]["buildIdentity"]
                and record.get("dependenciesSha256") == build["dependenciesSha256"]
                and record.get("revision") == REV,
                "Custom distribution differs from the tested build")
        require(test.get("typescriptRuntime", {}).get("state") == "runtime-passed",
                "Run the TypeScript runtime check before signed-bundle acceptance")
        baseline = original.get("baselineDistribution", {})
        baseline_path = Path(baseline["directory"])
        require(baseline_path.parent == ROOT / "releases" and baseline_path.is_dir()
                and not baseline_path.is_symlink(), "Missing saved baseline distribution")
        baseline_record_path = baseline_path / "build-record.json"
        require(baseline_record_path.is_file() and not baseline_record_path.is_symlink(),
                "Missing baseline build record")
        baseline_record = json.loads(baseline_record_path.read_text())
        require(baseline_record.get("sha256") == original["sha256"]
                and baseline_record.get("runtimeSha256") == original["runtimeFiles"]["sha256"]
                and baseline_record.get("dependenciesSha256") == build["dependenciesSha256"]
                and baseline_record.get("depsSha256") == build["dependenciesSha256"]
                and baseline_record.get("revision") == REV,
                "Baseline distribution differs from the original build")
        require(baseline["directory"] == original["baselineDistribution"]["directory"]
                and baseline["files"] == original["baselineDistribution"]["files"]
                and baseline["state"] == original["baselineDistribution"]["state"] == "unsigned-candidate",
                "Baseline staging evidence differs from the original build")
        patched_manifest = Path(build["log"]).with_suffix(".files.json")
        baseline_manifest = Path(original["log"]).with_suffix(".files.json")
        verify_distribution(candidate, patched_manifest, build["runtimeFiles"])
        verify_distribution(baseline_path, baseline_manifest, original["runtimeFiles"])
        patched_summary = self.log.with_suffix(".patched-runtime-summary.json")
        baseline_summary = self.log.with_suffix(".baseline-runtime-summary.json")
        save(patched_summary, build["runtimeFiles"])
        save(baseline_summary, original["runtimeFiles"])
        node = bundled_node()
        python = ROOT / "runtime-venv/bin/python"
        require(python.is_file(), "Missing Python runtime for shared SDK acceptance")
        output = self.log.with_suffix(".custom-runtime.json")
        stdout_file = self.log.with_suffix(".custom-runtime.stdout.json")
        script = KERNEL / "scripts/custom_bundle_runtime.py"
        require(script.is_file(), "Missing signed-bundle runtime orchestrator")
        sdk_runtime = ROOT / "sdk-runtime/typescript-sdk"
        require((sdk_runtime / "index.js").is_file(), "Missing staged TypeScript SDK runtime")
        sdk_driver = ROOT / "node_modules/playwright"
        require((sdk_driver / "package.json").is_file(), "Missing pinned Playwright runtime driver")
        with stdout_file.open("wb") as stdout:
            self.run("python3", script, "--distribution", candidate, "--baseline-distribution", baseline_path,
                     "--work-root", ROOT / "custom-runtime", "--python", python, "--node", node,
                     "--sdk", sdk_runtime, "--output", output,
                     "--manifest", patched_manifest, "--expected", patched_summary,
                     "--baseline-manifest", baseline_manifest, "--baseline-expected", baseline_summary,
                     cwd=ROOT, output=stdout)
        require(output.is_file() and not output.is_symlink(), "Missing custom runtime report")
        runtime = json.loads(output.read_text())
        require(runtime.get("state") == "custom-runtime-passed" and runtime.get("binarySha256") == build["sha256"]
                and runtime.get("provenance", {}).get("source") == "mybrowser"
                and runtime.get("provenance", {}).get("purpose") == "development"
                and runtime.get("provenance", {}).get("upstreamRevision") == REV
                and runtime.get("provenance", {}).get("patchVersion") == build.get("patchVersion", "MB-0001")
                and runtime.get("temporaryProfilesRemoved") is True
                and runtime.get("developmentKeysRemoved") is True,
                "Signed-bundle acceptance evidence is incomplete")
        for key in ("state", "binarySha256", "provenance"):
            require(json.loads(stdout_file.read_text()).get(key) == runtime.get(key),
                    "Custom runtime stdout differs from the saved report")
        require(not (ROOT / "custom-runtime").exists(), "Custom acceptance workspace remains")
        self.update(customBundleRuntime=runtime)

    def prerequisite(self, stage):
        data = json.loads((LOGS / ("passed-" + stage + ".json")).read_text())
        stage_log = Path(data["log"])
        require(stage_log.parent == LOGS and stage_log.name.endswith("-" + stage + ".log")
                and stage_log.is_file() and not stage_log.is_symlink() and stage_log.stat().st_size > 0,
                "Missing " + stage + " log")
        require(isinstance(data.get("logSha256"), str) and digest(stage_log) == data["logSha256"],
                "Changed " + stage + " log")
        require(data["status"] == "passed" and data["stage"] == stage and data["revision"] == REV
                and data["depotRevision"] == self.state["depotRevision"]
                and data["depsSha256"] == self.state["depsSha256"]
                and (stage == "source" or data["configSha256"] == self.state["configSha256"]),
                "Missing valid " + stage + " evidence")
        if stage != "source":
            inventory = LOGS / "dependencies.txt"
            require(isinstance(data.get("dependenciesSha256"), str)
                    and inventory.is_file() and not inventory.is_symlink()
                    and digest(inventory) == data["dependenciesSha256"],
                    "Missing or changed dependency inventory")
            self.update(dependenciesSha256=data["dependenciesSha256"])
        else:
            self.update(dependenciesSha256=data["depsSha256"])
        if stage != "source":
            previous = STAGES[STAGES.index(stage) - 1]
            parent = json.loads((LOGS / ("passed-" + previous + ".json")).read_text())
            require(parent["log"] == data["previousLog"], "Stale " + stage + " evidence")
            parent_log = Path(parent["log"])
            require(parent_log.parent == LOGS and parent_log.name.endswith("-" + previous + ".log")
                    and parent_log.is_file() and not parent_log.is_symlink() and parent_log.stat().st_size > 0,
                    "Missing previous " + previous + " log")
            require(isinstance(parent.get("logSha256"), str) and digest(parent_log) == parent["logSha256"],
                    "Changed previous " + previous + " log")
        self.update(previousLog=data["log"])
        return data

    def main(self):
        try:
            self.execute()
            self.sample()
            finished = now()
            with self.log.open("ab") as log:
                log.write((finished + " " + self.stage + " passed\n").encode())
            self.update(status="passed", finishedAt=finished, logSha256=digest(self.log))
            save(LOGS / ("passed-" + self.stage + ".json"), self.state)
        except (Exception, KeyboardInterrupt) as exc:
            self.update(status="interrupted" if isinstance(exc, KeyboardInterrupt) else "failed",
                        error=str(exc) or type(exc).__name__, finishedAt=now())
            with self.log.open("ab") as log:
                log.write((self.state["finishedAt"] + " " + self.stage + " failed\n").encode())
            print("See", self.log, self.state["error"], file=sys.stderr)
            return 1
        print(self.stage, "passed", self.log)
        return 0


def interrupted(*_):
    raise KeyboardInterrupt()


if __name__ == "__main__":
    import fcntl
    require(read(ROOT, "stat", "-f", "-c", "%T", ROOT) == "ext2/ext3", "Missing Linux workspace")
    require(not os.getuid() == 0 and METER.is_dir(), "Need an unprivileged user and D: meter")
    if WSL_RUNTIME:
        require(sys.argv[1] in ("test-patched", "test-baseline", "accept-custom")
                and ROOT.resolve() == Path("/mybrowser"),
                "WSL mode is only for runtime checks on the dedicated disk")
    os.environ["PATH"] = str(DEPOT) + ":" + os.environ["PATH"]
    os.environ["GIT_TERMINAL_PROMPT"] = "0"
    os.environ["GIT_HTTP_LOW_SPEED_LIMIT"] = "1024"
    os.environ["GIT_HTTP_LOW_SPEED_TIME"] = "180"
    for folder in (LOGS, CHECKOUT, ROOT / "home"):
        folder.mkdir(exist_ok=True)
    with (CHECKOUT / ".mybrowser.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        signal.signal(signal.SIGTERM, interrupted)
        sys.exit(Task(sys.argv[1], int(sys.argv[2])).main())
