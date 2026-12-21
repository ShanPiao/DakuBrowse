"""Verify or apply the reviewed MyBrowser patch set on the pinned Chromium tree."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile

KERNEL = Path(__file__).resolve().parents[1]


def require(condition, message):
    if not condition:
        raise ValueError(message)


def git(root, *args, data=None):
    # A parent git hook can otherwise redirect git apply to a different worktree.
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    result = subprocess.run(
        ["git", "-c", "core.autocrlf=false", "-c", "apply.ignoreWhitespace=no",
         "--no-replace-objects", *args],
        cwd=root, env=env, input=data, capture_output=True,
    )
    if result.returncode:
        raise ValueError(result.stderr.decode(errors="replace").strip() or f"git {args[0]} failed")
    return result.stdout


def read_regular(root, name):
    path = root
    for part in name.split("/"):
        require(re.fullmatch(r"[\w-][\w.+-]*", part, re.ASCII) and not part.endswith("."),
                f"Unsafe path: {name}")
        path /= part
        info = path.lstat()
        require(not stat.S_ISLNK(info.st_mode)
                and not getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT,
                f"Refusing symlink or junction: {name}")
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, f"Expected a single regular file: {name}")
    return path.read_bytes()


def load_series():
    upstream = json.loads((KERNEL / "manifests/chromium.json").read_text("utf-8"))
    manifest = json.loads((KERNEL / "manifests/patches.json").read_text("utf-8"))
    rev = upstream["revision"]
    require(re.fullmatch("[0-9a-f]{40}", rev), "Invalid Chromium revision")
    require(manifest["schemaVersion"] == 1 and manifest["patches"], "Invalid or empty patch set")
    ids, blobs, diffs = [], {}, []
    for item in manifest["patches"]:
        label = item["id"]
        require(re.fullmatch(r"MB-[0-9]{4}", label) and label not in ids, "Invalid or duplicate patch ID")
        require(item["revision"] == rev, f"{label} targets a different revision")
        require(set(item["dependsOn"]).issubset(ids), f"Unmet or unordered dependencies for {label}")
        data = read_regular(KERNEL / "patches", item["patch"]).replace(b"\r\n", b"\n")
        require(hashlib.sha256(data).hexdigest() == item["sha256"], f"{label} digest mismatch")
        # Only ordinary edits to existing files are supported. Disjoint paths
        # allow one git apply call to check and update the entire series.
        files = item["files"]
        require(files and blobs.keys().isdisjoint(files), "Empty or overlapping patch paths")
        headers = re.findall(rb"^diff --git (.+)$", data, re.M)
        expected = [f"a/{name} b/{name}".encode() for name in files]
        require(sorted(headers) == sorted(expected), f"{label} paths differ from its manifest")
        require(not re.search(rb"^(old mode|new mode|new file|deleted file|rename |copy |GIT binary patch)", data, re.M),
                "Only text edits to existing files are supported")
        for pair in files.values():
            require(pair["before"] != pair["after"]
                    and all(re.fullmatch("[0-9a-f]{40}", pair[k]) for k in ("before", "after")),
                    "Invalid Git blob IDs")
        ids.append(label)
        blobs.update(files)
        diffs.append(data)
    return rev, ids, blobs, b"".join(diffs)


def blob_id(data):
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def snapshot(root, blobs):
    files = {name: read_regular(root, name) for name in blobs}
    for phase in ("before", "after"):
        if all(blob_id(data) == blobs[name][phase] for name, data in files.items()):
            return phase, files
    raise ValueError("Patch conflict: edited files or a partially applied series")


def verify_files(files, blobs, diff):
    # Exercise both directions on copies. This also verifies the predicted
    # output bytes before touching an actual Chromium worktree.
    with tempfile.TemporaryDirectory(prefix="mybrowser-patch-") as tmp:
        root = Path(tmp)
        git(root, "init", "-q")
        stats = git(root, "apply", "--numstat", "-z", data=diff)
        paths = [row.split(b"\t", 2)[2].decode() for row in stats.split(b"\0") if row]
        require(sorted(paths) == sorted(blobs), "Git patch targets differ from manifest")
        for name, data in files.items():
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        initial, _ = snapshot(root, blobs)
        for reverse in (initial == "after", initial != "after"):
            args = ("--reverse",) if reverse else ()
            git(root, "apply", "--whitespace=error", *args, data=diff)
            phase, _ = snapshot(root, blobs)
            require(phase == ("before" if reverse else "after"), "Unexpected patch result")


def checkout_state(root, rev, blobs):
    require(not git(root, "rev-parse", "--show-prefix").strip(), "Use the Git checkout root")
    require(git(root, "rev-parse", "HEAD").strip().decode() == rev, "Chromium HEAD differs from pin")
    phase, files = snapshot(root, blobs)
    # Only the exact unstaged patch is reversible. Never stage or reset user work.
    tracked = git(root, "ls-files", "-svz", "--", *blobs).split(b"\0")[:-1]
    expected = [f"H 100644 {pair['before']} 0\t{name}".encode() for name, pair in blobs.items()]
    require(sorted(tracked) == sorted(expected), "Modified or hidden index entries")
    # Dependency hooks may generate or edit files inside a gitlink checkout.
    # --ignore-submodules=dirty still reports a changed gitlink commit while
    # preventing those normal generated files from looking like patch edits.
    status = git(root, "--no-optional-locks", "status", "--porcelain=v1", "-z", "--ignore-submodules=dirty",
                 "--untracked-files=normal").split(b"\0")[:-1]
    allowed = [f" M {name}".encode() for name in blobs] if phase == "after" else []
    require(sorted(status) == sorted(allowed), "Unexpected local changes or untracked files")
    return phase, files


def run(action, src):
    rev, ids, blobs, diff = load_series()
    root = src.resolve(strict=True)
    if action == "verify-files":
        phase, files = snapshot(root, blobs)
        verify_files(files, blobs, diff)
        return {"state": "files-verified", "patches": ids, "targetRevision": rev,
                "input": phase, "checkoutVerified": False}

    phase, files = checkout_state(root, rev, blobs)
    if action == "apply":
        require(phase == "before", "Patch set already applied")
    elif action == "rollback":
        require(phase == "after", "Patch set not applied")
    else:
        require(action == "check", "Unknown patch command")
    verify_files(files, blobs, diff)
    args = ("--reverse",) if phase == "after" else ()
    git(root, "apply", "--check", "--whitespace=error", *args, data=diff)
    if action != "check":
        require(checkout_state(root, rev, blobs)[0] == phase, "Checkout changed during preflight")
        git(root, "apply", "--whitespace=error", *args, data=diff)
        phase, _ = checkout_state(root, rev, blobs)
        require(phase == ("after" if action == "apply" else "before"), "Unexpected patch result")
    return {"state": "applied" if phase == "after" else "clean", "revision": rev,
            "patches": ids, "sha256": hashlib.sha256(diff).hexdigest()}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("action", choices=("check", "verify-files", "apply", "rollback"))
    cli.add_argument("--src", required=True, type=Path)
    options = cli.parse_args()
    try:
        print(json.dumps(run(options.action, options.src)))
    except (ValueError, OSError, KeyError, TypeError, IndexError) as error:
        print(json.dumps({"state": "blocked", "error": str(error)}), file=sys.stderr)
        sys.exit(1)
