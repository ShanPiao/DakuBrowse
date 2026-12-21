#!/usr/bin/env python3
"""Package the reviewed MyBrowser source, evidence, and Git history.

The archive is self-contained source, not an offline dependency bundle. Chromium
checkouts, virtual disks, browser profiles, and signing keys stay outside it.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import zipfile
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath


ROOT = Path(__file__).resolve().parents[1]
STAMP = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
OUTPUT_DIR = ROOT / "artifacts"
ARCHIVE = OUTPUT_DIR / f"MyBrowser-round3-{STAMP}.zip"
SOURCE_ENTRIES = (
    "src",
    "packages",
    "tests",
    "scripts",
    "kernel",
)
SOURCE_FILES = (
    ".gitattributes",
    ".gitignore",
    "AGENTS.md",
    "ARCHITECTURE.md",
    "CHANGELOG.md",
    "DEVELOPMENT_STATUS.md",
    "PROJECT_SPEC.md",
    "README.md",
    "SECURITY.md",
    "package.json",
    "package-lock.json",
    "tsconfig.json",
)
EXCLUDED_DIRECTORIES = {
    ".git",
    ".dsh-purge-skill-stage",
    ".venv",
    ".pytest_cache",
    "__pycache__",
    "node_modules",
    "dist",
    "coverage",
    "playwright-report",
    "test-results",
    "cache",
    "downloads",
    "profiles",
    "runtime",
    "out",
}
EXCLUDED_SUFFIXES = {
    ".zip",
    ".sha256",
    ".pyc",
    ".pem",
    ".key",
    ".pfx",
    ".p12",
    ".db",
    ".sqlite",
    ".sqlite3",
    ".cookie",
    ".cookies",
}
EXCLUDED_NAMES = {
    "Cookies",
    "History",
    "Login Data",
    "Web Data",
    "Local State",
    "Preferences",
    "manager.json",
    "browser-data.json",
}


def git(*args: str) -> bytes:
    return subprocess.run(
        ["git", "-c", f"safe.directory={ROOT.as_posix()}", *args],
        cwd=ROOT,
        check=True,
        stdout=subprocess.PIPE,
    ).stdout


def excluded(relative: Path) -> bool:
    return bool(
        any(part in EXCLUDED_DIRECTORIES for part in relative.parts)
        or relative.suffix.lower() in EXCLUDED_SUFFIXES
        or relative.name in EXCLUDED_NAMES
        or relative.name.startswith("browser-data.json.corrupt-")
        or relative.name.startswith(".env")
    )


def candidate_files() -> list[tuple[str, Path]]:
    tracked = [
        Path(line.decode("utf-8"))
        for line in git("ls-files", "-z").split(b"\0")
        if line
    ]
    tracked = [
        relative
        for relative in tracked
        if not excluded(relative)
    ]
    candidates = set(tracked)
    candidates.update(Path(name) for name in SOURCE_FILES)
    for entry in SOURCE_ENTRIES:
        base = ROOT / entry
        if not base.exists():
            continue
        for directory, subdirectories, names in os.walk(base, followlinks=False):
            subdirectories[:] = sorted(
                name for name in subdirectories if name not in EXCLUDED_DIRECTORIES
            )
            for name in subdirectories:
                if (Path(directory) / name).is_symlink():
                    raise RuntimeError(
                        f"Refusing symlink in archive: {Path(directory, name).relative_to(ROOT)}"
                    )
            for name in names:
                path = Path(directory) / name
                if path.is_file():
                    candidates.add(path.relative_to(ROOT))

    artifacts = ROOT / "artifacts"
    for path in artifacts.rglob("*"):
        if path.is_file():
            candidates.add(path.relative_to(ROOT))

    files: list[tuple[str, Path]] = []
    for relative in sorted(candidates, key=lambda item: item.as_posix()):
        path = ROOT / relative
        if not path.is_file() or excluded(relative):
            continue
        if path.is_symlink():
            raise RuntimeError(f"Refusing symlink in archive: {relative}")
        files.append((relative.as_posix(), path))
    return files


def verify_history_bundle(bundle: Path) -> None:
    result = subprocess.run(
        [
            "git",
            "-c",
            f"safe.directory={ROOT.as_posix()}",
            "bundle",
            "verify",
            str(bundle),
        ],
        cwd=ROOT,
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    if "The bundle records a complete history" not in result.stdout:
        raise RuntimeError("Git bundle does not contain complete history")


def verify_archive(source_commit: str) -> int:
    with zipfile.ZipFile(ARCHIVE) as archive:
        corrupt = archive.testzip()
        if corrupt:
            raise RuntimeError(f"Archive CRC failure: {corrupt}")
        entries = archive.namelist()
        if len(entries) != len(set(entries)):
            raise RuntimeError("Archive contains duplicate paths")
        for entry in entries:
            path = PurePosixPath(entry)
            if path.is_absolute() or ".." in path.parts:
                raise RuntimeError(f"Unsafe archive path: {entry}")
            if not path.parts or path.parts[0] != "MyBrowser":
                raise RuntimeError(f"Unexpected archive root: {entry}")
            if any(part in EXCLUDED_DIRECTORIES for part in path.parts[1:]):
                raise RuntimeError(f"Excluded directory found in archive: {entry}")

        manifest = json.loads(archive.read("MyBrowser/ARCHIVE_MANIFEST.json"))
        if manifest["sourceCommit"] != source_commit:
            raise RuntimeError("Manifest source commit does not match HEAD")
        if len(manifest["files"]) != len(entries) - 1:
            raise RuntimeError("Manifest file count does not match archive")

        with tempfile.TemporaryDirectory(prefix="mybrowser-verify-") as temporary:
            extracted = Path(temporary) / "MyBrowser"
            archive.extractall(Path(temporary))
            for item in manifest["files"]:
                path = extracted / item["path"]
                data = path.read_bytes()
                if len(data) != item["bytes"]:
                    raise RuntimeError(f"Archive size mismatch: {item['path']}")
                if hashlib.sha256(data).hexdigest() != item["sha256"]:
                    raise RuntimeError(f"Archive digest mismatch: {item['path']}")

            clone = Path(temporary) / "restored"
            subprocess.run(
                ["git", "clone", "--quiet", str(extracted / "mybrowser-history.bundle"), str(clone)],
                check=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            restored_commit = subprocess.run(
                ["git", "-C", str(clone), "rev-parse", "HEAD"],
                check=True,
                stdout=subprocess.PIPE,
                text=True,
            ).stdout.strip()
            if restored_commit != source_commit:
                raise RuntimeError("Restored Git history does not match source commit")

    return len(entries)


def main() -> int:
    if git("status", "--porcelain", "--untracked-files=no").strip():
        raise RuntimeError("Commit tracked changes before packaging")

    OUTPUT_DIR.mkdir(exist_ok=True)
    files = candidate_files()
    if not files:
        raise RuntimeError("No source files selected")

    with tempfile.TemporaryDirectory(prefix="mybrowser-package-") as temporary:
        staging = Path(temporary)
        bundle = staging / "mybrowser-history.bundle"
        subprocess.run(
            [
                "git",
                "-c",
                f"safe.directory={ROOT.as_posix()}",
                "bundle",
                "create",
                str(bundle),
                "--all",
            ],
            cwd=ROOT,
            check=True,
        )
        verify_history_bundle(bundle)

        manifest_files = []
        with zipfile.ZipFile(
            ARCHIVE, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9
        ) as archive:
            for relative, source in files:
                info = zipfile.ZipInfo(f"MyBrowser/{relative}")
                info.date_time = datetime.fromtimestamp(
                    source.stat().st_mtime
                ).timetuple()[:6]
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = (0o100644 & 0xFFFF) << 16
                archive.writestr(info, source.read_bytes())
                digest = hashlib.sha256(source.read_bytes()).hexdigest()
                manifest_files.append(
                    {
                        "path": relative,
                        "bytes": source.stat().st_size,
                        "sha256": digest,
                    }
                )

            info = zipfile.ZipInfo("MyBrowser/mybrowser-history.bundle")
            info.date_time = datetime.now().timetuple()[:6]
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = (0o100644 & 0xFFFF) << 16
            archive.writestr(info, bundle.read_bytes())
            manifest_files.append(
                {
                    "path": "mybrowser-history.bundle",
                    "bytes": bundle.stat().st_size,
                    "sha256": hashlib.sha256(bundle.read_bytes()).hexdigest(),
                }
            )

            manifest = {
                "createdAt": datetime.now(timezone.utc).isoformat(),
                "sourceCommit": git("rev-parse", "HEAD").decode().strip(),
                "sourceBranch": git("branch", "--show-current").decode().strip(),
                "archiveRoot": "MyBrowser",
                "excluded": sorted(EXCLUDED_DIRECTORIES | EXCLUDED_SUFFIXES),
                "files": manifest_files,
            }
            info = zipfile.ZipInfo("MyBrowser/ARCHIVE_MANIFEST.json")
            info.date_time = datetime.now().timetuple()[:6]
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = (0o100644 & 0xFFFF) << 16
            archive.writestr(info, json.dumps(manifest, indent=2, ensure_ascii=False))

    checksum = hashlib.sha256(ARCHIVE.read_bytes()).hexdigest()
    checksum_file = ARCHIVE.with_suffix(".zip.sha256")
    checksum_file.write_text(f"{checksum}  {ARCHIVE.name}\n", encoding="ascii")
    entry_count = verify_archive(manifest["sourceCommit"])
    print(
        json.dumps(
            {
                "archive": str(ARCHIVE),
                "sha256": checksum,
                "entries": entry_count,
                "verified": True,
            },
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
