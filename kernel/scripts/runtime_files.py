"""Fingerprint selected Linux component build outputs, not a release inventory.

Inspect only the output directory and the direct children of locales and
swiftshader. File links may resolve to regular files inside this build. Bind
both the link text and the resolved file contents, counting bytes per path.
Never traverse directory links or enumerate intermediate trees such as obj.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import tempfile


SCOPE = "linux-components-v1"
PROGRAMS = {"chrome", "chrome_crashpad_handler", "chrome_sandbox", "chrome-sandbox",
            "xdg-mime", "xdg-settings", "vk_swiftshader_icd.json"}
LIBRARY = re.compile(r".+\.so(?:\.[0-9]+)*")


def _directory(path: Path) -> None:
    info = path.lstat()
    if (not stat.S_ISDIR(info.st_mode)
            or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        raise ValueError(f"Expected a real directory: {path}")


def _selected(root: Path):
    for entry in root.iterdir():
        if entry.name in ("locales", "swiftshader"):
            _directory(entry)
            for child in entry.iterdir():
                if entry.name == "locales" and child.suffix == ".pak":
                    yield child
                elif entry.name == "swiftshader" and LIBRARY.fullmatch(child.name):
                    yield child
        elif (entry.name in PROGRAMS or LIBRARY.fullmatch(entry.name)
              or entry.suffix in (".pak", ".dat", ".bin")):
            yield entry


def _entry(root: Path, path: Path) -> dict:
    name = path.relative_to(root).as_posix()
    link = os.readlink(path) if path.is_symlink() else None
    target = path.resolve(strict=True)
    if not target.is_relative_to(root) or not target.is_file():
        raise ValueError(f"Expected a regular file inside the output directory: {name}")
    digest = hashlib.sha256()
    with target.open("rb") as handle:
        before = os.fstat(handle.fileno())
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    after = path.stat()
    if (not os.path.samestat(before, after) or before.st_size != after.st_size
            or before.st_mtime_ns != after.st_mtime_ns or before.st_mode != after.st_mode):
        raise ValueError(f"File changed while hashing: {name}")
    return {"path": name, "link": link, "bytes": before.st_size,
            "mode": stat.S_IMODE(before.st_mode), "sha256": digest.hexdigest()}


def _snapshot(out: Path, manifest: Path) -> tuple[bytes, dict]:
    _directory(out)
    root = out.resolve(strict=True)
    if manifest.resolve().is_relative_to(root):
        raise ValueError("Store evidence outside the build output directory")
    rows = sorted((_entry(root, path) for path in _selected(root)), key=lambda row: row["path"])
    names = {row["path"]: row for row in rows}
    if not {"chrome", "resources.pak", "icudtl.dat"}.issubset(names) or not any(
            "/" not in name and LIBRARY.fullmatch(name) for name in names):
        raise ValueError("Incomplete Linux component build outputs")
    payload = (json.dumps({"scope": SCOPE, "files": rows}, sort_keys=True, indent=2) + "\n").encode()
    summary = {"scope": SCOPE, "manifest": str(manifest.absolute()),
               "sha256": hashlib.sha256(payload).hexdigest(), "count": len(rows),
               "bytes": sum(row["bytes"] for row in rows), "chromeSha256": names["chrome"]["sha256"]}
    return payload, summary


def write_manifest(out: Path, manifest: Path) -> dict:
    """Create a new per-run file. The caller records the summary only on success."""
    payload, summary = _snapshot(out, manifest)
    with manifest.open("xb") as handle:
        handle.write(payload)
    return summary


def verify_manifest(out: Path, manifest: Path, expected: dict) -> dict:
    """Re-enumerate the fixed scope independently of all paths in the saved JSON."""
    if manifest.is_symlink() or not manifest.is_file():
        raise ValueError("Missing or linked runtime manifest")
    payload, summary = _snapshot(out, manifest)
    if summary != expected or manifest.read_bytes() != payload:
        raise ValueError("Runtime files or manifest differ from build evidence")
    return summary


def verify_distribution(directory: Path, manifest: Path, expected: dict) -> dict:
    """Recheck every staged file against the original output inventory.

    Signing a directory proves only the bytes being signed. The staged copy
    must still match the tested build, including components other than chrome.
    """
    _directory(directory)
    # The dedicated WSL distribution exposes the same ext4 tree as /work and
    # /mybrowser. Compare canonical paths after rejecting a linked directory.
    directory = directory.resolve(strict=True)
    if directory.is_symlink():
        raise ValueError("Distribution link was not materialized")
    if manifest.is_symlink() or not manifest.is_file():
        raise ValueError("Missing or linked runtime manifest")
    payload = manifest.read_bytes()
    rows = json.loads(payload)["files"]
    chrome = next((row for row in rows if row["path"] == "chrome"), None)
    summary = {"scope": SCOPE, "manifest": str(manifest.absolute()),
               "sha256": hashlib.sha256(payload).hexdigest(), "count": len(rows),
               "bytes": sum(row["bytes"] for row in rows),
               "chromeSha256": chrome["sha256"] if chrome else None}
    if summary != expected:
        raise ValueError("Runtime files or manifest differ from build evidence")
    by_name = {row["path"]: row for row in rows}
    extra = {"build-record.json"}

    def walk(folder: Path, prefix: str = "") -> None:
        for path in folder.iterdir():
            name = prefix + path.name
            if path.is_dir() and not path.is_symlink():
                if name in by_name or name in extra:
                    raise ValueError("Unexpected directory in distribution: " + name)
                walk(path, name + "/")
                continue
            if name == "build-record.json" and prefix == "":
                _entry(directory, path)
                extra.remove(name)
                continue
            if name not in by_name:
                raise ValueError("Unexpected file in distribution: " + name)
            row = by_name.pop(name)
            if path.is_symlink():
                raise ValueError("Distribution link was not materialized: " + name)
            actual = _entry(directory, path)
            if actual["link"] is not None:
                raise ValueError("Distribution link was not materialized: " + name)
            if actual["sha256"] != row["sha256"] or actual["bytes"] != row["bytes"]:
                raise ValueError("Distribution file differs from build evidence: " + name)
            # Staged files are normalized to 0700/0600; compare the owner execute bit
            # that actually distinguishes a runnable program/library from data.
            if bool(actual["mode"] & 0o100) != bool(row["mode"] & 0o100):
                raise ValueError("Distribution executable mode differs: " + name)
    walk(directory)
    if by_name or extra:
        raise ValueError("Distribution is missing runtime or build evidence")
    return summary


def stage_distribution(out: Path, manifest: Path, expected: dict, destination: Path, record: dict):
    """Materialize selected runtime files. The candidate still requires an isolated launch."""
    if destination.exists() or destination.is_symlink() or destination.resolve().is_relative_to(out.resolve()):
        raise ValueError("Use a new distribution directory outside the build tree")
    if record["sha256"] != expected["chromeSha256"] or record["runtimeSha256"] != expected["sha256"]:
        raise ValueError("Build record does not identify this runtime")
    payload, actual = _snapshot(out, manifest)
    if actual != expected or manifest.is_symlink() or manifest.read_bytes() != payload:
        raise ValueError("Changed runtime or inventory")
    rows = json.loads(payload)["files"]
    if not any(row["path"].startswith("locales/") for row in rows):
        raise ValueError("Missing Chromium locales")
    # The paths come from a fresh bounded enumeration, never from an untrusted saved manifest.
    with tempfile.TemporaryDirectory(dir=destination.parent, prefix=".staging-") as parent:
        stage = Path(parent) / "payload"
        stage.mkdir()
        # In WSL /work is a symlink to /mybrowser. _entry() compares resolved
        # targets with its root, so compare against the canonical stage path.
        stage = stage.resolve(strict=True)
        for row in rows:
            target = stage / row["path"]
            target.parent.mkdir(exist_ok=True)
            shutil.copyfile(out / row["path"], target)
            target.chmod(0o700 if row["mode"] & 0o100 else 0o600)
            if _entry(stage, target)["sha256"] != row["sha256"]:
                raise ValueError("Runtime file changed during copy")
        (stage / "build-record.json").write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
        stage.rename(destination)
    return {"directory": str(destination), "files": len(rows) + 1, "state": "unsigned-candidate"}
