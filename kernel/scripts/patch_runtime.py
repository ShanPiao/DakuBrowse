"""Run MB-0001's WebUI and local-page acceptance checks through the Python SDK."""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import sys
from threading import Thread
from time import monotonic

from mybrowser_sdk import BrowserConfig, BrowserManager
from mybrowser_sdk.browser import binary_sha256

MANIFESTS = Path(__file__).resolve().parents[1] / "manifests"


class Fixture(BaseHTTPRequestHandler):
    def do_GET(self):
        body = b"<!doctype html><title>MyBrowser fixture</title><h1>Local sample</h1>"
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass


class CheckFailed(Exception):
    pass


def check(ok, reason):
    if not ok:
        raise CheckFailed(reason)


def probe(binary, expect):
    check(binary.is_absolute() and binary.is_file(), "An absolute executable path is required")
    binary = binary.resolve()
    check(expect == "standard" or sys.platform == "linux", "MB-0001 requires Linux")
    pin = json.loads((MANIFESTS / "chromium.json").read_text("utf-8"))
    patches = json.loads((MANIFESTS / "patches.json").read_text("utf-8"))["patches"]
    item = next(p for p in patches if p["id"] == "MB-0001")
    check(item["revision"] == pin["revision"], "Patch revision differs from pin")
    identity = (f"MyBrowser {item['projectVersion']} ({item['channel']}, {item['id']}) "
                f"upstream {pin['revision']}")
    digest = binary_sha256(binary)
    with BrowserManager(1) as manager:
        start = monotonic()
        instance = manager.launch(BrowserConfig(executable_path=str(binary), headless=True))
        elapsed = round((monotonic() - start) * 1000)
        info = instance.info()
        check(info.connected and info.version == pin["tag"], "Wrong Chromium version or not connected")
        check((info.source == "playwright-standard") == (expect == "standard"), "Wrong binary source")
        page = instance.new_page()
        page.goto("chrome://version/")
        page.wait_for_function("() => document.querySelector('#executable_path')?.innerText.trim()")
        actual = Path(page.locator("#executable_path").inner_text().strip())
        check(actual.samefile(binary), "Executable path mismatch")
        revision = page.locator("#inner tr:nth-child(2) td.version").inner_text().strip()
        observed = re.match(r"^[0-9a-f]{40}", revision)
        check(observed and observed.group() == pin["revision"],
              "Unexpected revision. Check gclient hooks and use_dummy_lastchange=false")
        marker = page.locator("#mybrowser-build")
        if expect == "patched":
            check(marker.count() == 1 and marker.is_visible() and marker.inner_text().strip() == identity,
                  "Missing or incorrect compiled build identity")
        else:
            check(marker.count() == 0, "Unexpected identity on control binary")
        # Keep paths, flags, profile details and WebUI screenshots out of logs.
        flags = page.locator("#command_line").inner_text().split()
        check("--site-per-process" in flags, "Missing site isolation switch")
        unsafe = {"no-sandbox", "disable-web-security", "disable-site-isolation-trials",
                  "single-process", "disable-seccomp-filter-sandbox", "disable-namespace-sandbox"}
        check(not any(f.partition("=")[0].removeprefix("--") in unsafe for f in flags),
              "A browser isolation switch was disabled")
        if sys.platform == "linux":
            page.goto("chrome://sandbox/")
            page.wait_for_function("() => document.querySelector('#evaluation')?.innerText.trim()")
            check(page.locator("#evaluation").inner_text().strip() == "You are adequately sandboxed.",
                  "Chromium reported an inadequate Linux sandbox")

        with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                local = instance.new_page()
                response = local.goto(f"http://127.0.0.1:{server.server_port}/")
                check(response and response.status == 200 and local.title() == "MyBrowser fixture",
                      "Local test page failed")
                check(local.evaluate("""() => !('mybrowser_build' in window) &&
                    !document.querySelector('#mybrowser-build') &&
                    typeof window.chrome?.send === 'undefined' &&
                    !navigator.userAgent.includes('MyBrowser')"""), "Unexpected exposure to local HTTP")
                user_agent = local.evaluate("navigator.userAgent")
                image = local.screenshot()
                check(image.startswith(b"\x89PNG\r\n\x1a\n"), "Invalid screenshot")
            finally:
                server.shutdown()
                thread.join()
    check(not Path(info.profile_path).exists(), "Temporary profile remains after shutdown")
    return {"state": "runtime-passed", "expect": expect, "platform": sys.platform,
            "source": info.source, "executable": str(binary), "binarySha256": digest,
            "version": info.version, "observedRevision": observed.group(),
            "buildIdentity": identity if expect == "patched" else None, "userAgent": user_agent,
            "linuxSandbox": "adequate" if sys.platform == "linux" else None,
            "launchMs": elapsed, "screenshotBytes": len(image), "temporaryProfileRemoved": True}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--expect", choices=("standard", "baseline", "patched"), required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(probe(args.binary, args.expect)))
    except Exception as exc:
        # Playwright exceptions may contain the entire browser command line.
        reason = str(exc) if isinstance(exc, CheckFailed) else type(exc).__name__
        print(json.dumps({"state": "runtime-failed", "error": reason}), file=sys.stderr)
        sys.exit(1)
