"""CLI for the shared local manager and direct SDK diagnostics."""

from __future__ import annotations

import argparse
import json
import platform
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

from .browser import BrowserConfig, BrowserManager, STANDARD_VERSION, standard_path
from .manager import ManagerClient


def _viewport(raw: str | None) -> dict[str, int] | None:
    if raw is None:
        return None
    value = raw.lower().split("x")
    if len(value) != 2 or not all(part.isdigit() for part in value):
        raise SystemExit("Viewport must use WIDTHxHEIGHT, such as 1280x800")
    return {"width": int(value[0]), "height": int(value[1])}


def _stealth(raw: str | None, mode: str | None, platform_profile: str | None) -> dict | None:
    if raw is not None:
        try:
            value = json.loads(raw)
        except json.JSONDecodeError as error:
            raise SystemExit("--stealth must be a JSON object") from error
        if not isinstance(value, dict):
            raise SystemExit("--stealth must be a JSON object")
        return value
    if mode is None:
        return None
    result: dict = {"mode": mode}
    if platform_profile is not None:
        result["platformProfile"] = platform_profile
    return result


def main() -> None:
    parser = argparse.ArgumentParser(prog="mybrowser-py")
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("doctor", "version", "list", "info", "build"):
        commands.add_parser(name)
    test = commands.add_parser("test")
    test.add_argument("--binary")
    launch = commands.add_parser("launch")
    launch.add_argument("--headed", action="store_true")
    launch.add_argument("--profile")
    launch.add_argument("--binary")
    launch.add_argument("--locale")
    launch.add_argument("--timezone")
    launch.add_argument("--color-scheme", choices=["light", "dark"])
    launch.add_argument("--viewport")
    launch.add_argument("--stealth")
    launch.add_argument("--stealth-mode", choices=["off", "standard", "cloak"])
    launch.add_argument("--platform-profile")
    stop = commands.add_parser("stop")
    stop.add_argument("instance_id")
    for name in ("stealth", "challenge", "solve"):
        item = commands.add_parser(name)
        item.add_argument("instance_id")
    profile = commands.add_parser("profile")
    profile.add_argument("action", choices=["create", "list", "new", "launch"])
    profile.add_argument("target", nargs="?")
    profile.add_argument("--locale")
    profile.add_argument("--timezone")
    profile.add_argument("--color-scheme", choices=["light", "dark"])
    profile.add_argument("--viewport")
    profile.add_argument("--stealth")
    profile.add_argument("--stealth-mode", choices=["off", "standard", "cloak"])
    profile.add_argument("--platform-profile")
    profile.add_argument("--headed", action="store_true")
    args = parser.parse_args()
    manager = ManagerClient()

    if args.command == "version":
        result = {"sdk": "0.1.0", "playwright": "1.65.1"}
    elif args.command == "doctor":
        with sync_playwright() as playwright:
            path = str(standard_path(playwright.chromium.executable_path))
        result = {"python": sys.version.split()[0], "platform": platform.platform(),
                  "expectedVersion": STANDARD_VERSION, "chromiumPath": path, "installed": Path(path).is_file()}
    elif args.command == "launch":
        result = {"instance": manager.launch(BrowserConfig(headless=not args.headed, profile_path=args.profile,
                                                          persistent=bool(args.profile), executable_path=args.binary,
                                                          locale=args.locale, timezone_id=args.timezone,
                                                          color_scheme=args.color_scheme, viewport=_viewport(args.viewport)),
                                           stealth=_stealth(args.stealth, args.stealth_mode, args.platform_profile))}
    elif args.command == "list":
        result = {"instances": manager.list()}
    elif args.command == "stop":
        result = {"stopped": manager.stop(args.instance_id)}
    elif args.command == "profile":
        if args.action == "create":
            if not args.target:
                raise SystemExit("Usage: mybrowser-py profile create <path>")
            path = Path(args.target).expanduser().resolve()
            path.mkdir(parents=True, exist_ok=True)
            result = {"path": str(path)}
        elif args.action == "list":
            result = {"profiles": manager.profiles()}
        elif args.action == "new":
            if not args.target:
                raise SystemExit("Usage: mybrowser-py profile new <name> [environment options]")
            result = {"profile": manager.create_profile(
                args.target, locale=args.locale, timezone_id=args.timezone,
                color_scheme=args.color_scheme, viewport=_viewport(args.viewport),
                stealth=_stealth(args.stealth, args.stealth_mode, args.platform_profile),
            )}
        else:
            if not args.target:
                raise SystemExit("Usage: mybrowser-py profile launch <id> [--headed]")
            result = {"instance": manager.launch_profile(args.target, headless=not args.headed)}
    elif args.command == "stealth":
        result = manager.stealth(args.instance_id)
    elif args.command == "challenge":
        result = {"challenge": manager.challenge(args.instance_id)}
    elif args.command == "solve":
        result = manager.solve_challenge(args.instance_id)
    elif args.command == "info":
        result = manager.binary()
    elif args.command == "test":
        with BrowserManager(1) as manager:
            browser = manager.launch(BrowserConfig(headless=True, executable_path=args.binary))
            result = {"launch": "passed", "info": vars(browser.info())}
    else:
        result = {"status": "not-built", "instruction": "See docs/KERNEL_BUILD.md for Docker Desktop Linux build status."}
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
