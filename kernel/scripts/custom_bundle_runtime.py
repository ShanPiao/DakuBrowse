"""Verify the real Linux Chromium candidate through signed SDK runtime paths.

The Node helper performs signature, direct TypeScript, shared-service, Python
and rollback checks. This wrapper rechecks the build evidence and binary hash
before and after that run without retaining any private signing material.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import signal
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from runtime_files import verify_distribution
import runtime_files


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def validate_work_root(value: str | Path) -> Path:
    # /work is a symlink to /mybrowser in the dedicated runtime distribution.
    # Validate the spelling before resolve() so both container and WSL modes work.
    raw = PurePosixPath(str(value))
    allowed = (PurePosixPath("/work/custom-runtime"), PurePosixPath("/mybrowser/custom-runtime"))
    if raw not in allowed:
        raise ValueError("Use the dedicated /work/custom-runtime workspace")
    resolved = Path(value).resolve()
    if resolved not in (Path("/work/custom-runtime"), Path("/mybrowser/custom-runtime")):
        raise ValueError("Acceptance workspace resolves outside the dedicated directory")
    return resolved


class HelperInterrupted(Exception):
    pass


def run_helper(command, environment, timeout: int = 1800) -> subprocess.CompletedProcess:
    """Run the isolated helper and reap its process group on every exit path."""
    process = subprocess.Popen(command, cwd=Path("/work"), env=environment, text=True,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               start_new_session=True)

    def interrupt(_signum, _frame):
        # GNU timeout around linux_task signals this wrapper's process group.
        # The helper started a new session, so terminate it explicitly before
        # allowing the wrapper to exit and run its workspace cleanup.
        raise HelperInterrupted()

    previous_term = signal.signal(signal.SIGTERM, interrupt)
    try:
        stdout, stderr = process.communicate(timeout=timeout)
    except HelperInterrupted as error:
        _terminate_group(process)
        raise ValueError("Custom runtime helper interrupted") from error
    except subprocess.TimeoutExpired:
        timed_out = True
    except BaseException:
        _terminate_group(process)
        raise
    else:
        timed_out = False
    finally:
        signal.signal(signal.SIGTERM, previous_term)
    if timed_out or process.returncode != 0:
        # The helper owns the manager and browser children. Stop its whole
        # process group after failures too, then wait for every signal.
        _terminate_group(process)
    if timed_out:
        raise ValueError("Custom runtime helper timed out")
    return subprocess.CompletedProcess(command, process.returncode, stdout, stderr)


def _terminate_group(process) -> None:
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        process.communicate(timeout=15)
    except subprocess.TimeoutExpired:
        pass
    # A child can ignore SIGTERM while the helper exits and closes its pipes.
    # Reuse the original PGID only for the immediate best-effort group kill.
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    try:
        process.communicate()
    except subprocess.TimeoutExpired:
        pass


def run(args: argparse.Namespace) -> dict:
    distribution = args.distribution.resolve(strict=True)
    work = validate_work_root(args.work_root)
    node = args.node.resolve(strict=True) if args.node else None
    record_path = distribution / "build-record.json"
    if distribution == work or distribution.is_relative_to(work) or work.is_relative_to(distribution):
        raise ValueError("Keep the acceptance workspace separate from the candidate")
    if work == Path("/") or work == Path("/work") or work == Path("/mybrowser"):
        raise ValueError("Use a dedicated acceptance workspace")
    if work.exists() and (work.is_symlink() or not work.is_dir()):
        raise ValueError("Unsafe acceptance workspace")
    if not record_path.is_file() or record_path.is_symlink():
        raise ValueError("Missing or linked build record")
    record = json.loads(record_path.read_text(encoding="utf-8"))
    required = ("revision", "version", "patchVersion", "sha256", "runtimeSha256", "buildIdentity")
    if any(not isinstance(record.get(key), str) or not record[key] for key in required):
        raise ValueError("Incomplete build record")
    if record["patchVersion"] not in ("MB-0001", "MB-0001+MB-0002") or record["revision"] != "98a2592026af8d673b9fa83b626ac68bdf4ae78a":
        raise ValueError("Unexpected custom build identity")
    binary = distribution / "chrome"
    if not binary.is_file() or binary.is_symlink() or not os.access(binary, os.X_OK):
        raise ValueError("Candidate chrome must be an executable regular file")
    if sha256(binary) != record["sha256"]:
        raise ValueError("Candidate executable differs from the build record")
    if not record["runtimeSha256"]:
        raise ValueError("Missing runtime inventory digest")
    if not args.python.is_file():
        raise ValueError("Missing Python runtime with the local SDK")
    expected = json.loads(args.expected.read_text(encoding="utf-8"))
    baseline_expected = json.loads(args.baseline_expected.read_text(encoding="utf-8"))
    runtime_files.verify_distribution(distribution, args.manifest, expected)
    runtime_files.verify_distribution(args.baseline_distribution.resolve(strict=True),
                                      args.baseline_manifest, baseline_expected)
    work.parent.mkdir(parents=True, exist_ok=True)
    helper = Path(__file__).with_name("typescript_bundle_runtime.mjs")
    command = [str(node or "node"), str(helper), "--distribution", str(distribution),
               "--baseline", str(args.baseline_distribution.resolve(strict=True)),
               "--work", str(work), "--python", str(args.python.absolute()),
               "--sdk", str(args.sdk.resolve(strict=True))]
    environment = dict(os.environ)
    try:
        process = run_helper(command, environment)
        if process.returncode != 0:
            reason = process.stderr.strip().splitlines()[-1] if process.stderr.strip() else "Unknown helper failure"
            raise ValueError(reason)
        lines = process.stdout.strip().splitlines()
        if len(lines) != 1:
            raise ValueError("Runtime helper did not return one JSON result")
        result = json.loads(lines[0])
        if result.get("state") != "custom-runtime-passed" or result.get("expect") != "patched":
            raise ValueError("Custom runtime did not pass")
        if result.get("platform") != "linux" or result.get("binarySha256") != record["sha256"]:
            raise ValueError("Runtime result identifies a different executable")
        provenance = result.get("provenance", {})
        if (provenance.get("source") != "mybrowser" or provenance.get("purpose") != "development"
                or provenance.get("upstreamRevision") != record["revision"]
                or provenance.get("patchVersion") != record["patchVersion"]):
            raise ValueError("Runtime provenance differs from the build record")
        direct = result.get("typescriptDirect", {})
        if (direct.get("source") != "mybrowser-custom" or direct.get("integrity") != "verified"
                or direct.get("linuxSandbox") != "adequate" or not direct.get("temporaryProfileRemoved")):
            raise ValueError("TypeScript direct runtime evidence is incomplete")
        if result.get("sharedService", {}).get("pythonNavigation") != 200:
            raise ValueError("Python navigation did not load the local fixture")
        service = result.get("sharedService", {})
        if (service.get("source") != "mybrowser-custom" or service.get("integrity") != "verified"):
            raise ValueError("Shared service did not verify the custom runtime")
        if not all(service.get(key) for key in ("typescriptLaunch", "pythonLaunch", "crossClientStop")):
            raise ValueError("Shared service SDK evidence is incomplete")
        rollback = result.get("rollback", {})
        if (not rollback.get("baselineVersion") or rollback.get("restoredVersion") != rollback.get("customVersion")):
            raise ValueError("Signed bundle rollback did not restore the custom version")
        # Recheck the complete source directories after runtime acceptance. The
        # installed copies are verified independently, but the stage evidence must
        # still describe the same candidate and baseline files.
        runtime_files.verify_distribution(distribution, args.manifest, expected)
        runtime_files.verify_distribution(args.baseline_distribution.resolve(strict=True),
                                          args.baseline_manifest, baseline_expected)
        if sha256(binary) != record["sha256"]:
            raise ValueError("Candidate executable changed during acceptance")
        if work.exists():
            raise ValueError("Acceptance workspace was not cleaned")
        return result
    except BaseException as error:
        # A forced timeout can prevent the helper's own finally block from
        # running. This workspace is validated above and owned by this task.
        try:
            shutil.rmtree(work)
        except FileNotFoundError:
            pass
        except OSError as cleanup_error:
            raise ValueError(f"{error}; acceptance workspace cleanup failed: {cleanup_error}") from error
        raise


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--distribution", type=Path, required=True)
    parser.add_argument("--baseline-distribution", type=Path, required=True)
    parser.add_argument("--work-root", type=Path, required=True)
    parser.add_argument("--python", type=Path, required=True)
    parser.add_argument("--node", type=Path)
    parser.add_argument("--sdk", type=Path, required=True)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--expected", type=Path, required=True)
    parser.add_argument("--baseline-manifest", type=Path, required=True)
    parser.add_argument("--baseline-expected", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        result = run(args)
        args.output.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(result))
        return 0
    except Exception as error:
        result = {"state": "runtime-failed", "error": str(error) if isinstance(error, ValueError) else type(error).__name__}
        args.output.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(result), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
