#!/usr/bin/env python
"""Cross-language acceptance: Python SDK -> Manager -> page tools/SSE/CDP."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
PYTHON_SDK = ROOT / "packages" / "python-sdk" / "src"
if str(PYTHON_SDK) not in sys.path:
    sys.path.insert(0, str(PYTHON_SDK))
from mybrowser_sdk import ManagerClient  # noqa: E402

HTML = b"""<!doctype html><title>Python node</title><article><h1>Python heading</h1>
<p>Python paragraph</p><table><tr><th>K</th><th>V</th></tr><tr><td>x</td><td>1</td></tr></table>
</article>"""


class Fixture(BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(HTML)))
        self.end_headers()
        self.wfile.write(HTML)

    def log_message(self, *_args):
        pass


def wait_manager(path: Path) -> dict:
    for _ in range(150):
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            time.sleep(0.1)
    raise RuntimeError("Manager did not start")


def main() -> None:
    temp = tempfile.mkdtemp(prefix="mybrowser-python-node-")
    manager_dir = Path(temp)
    old_dir = os.environ.get("MYBROWSER_MANAGER_DIR")
    os.environ["MYBROWSER_MANAGER_DIR"] = str(manager_dir)
    fixture = ThreadingHTTPServer(("127.0.0.1", 0), Fixture)
    threading.Thread(target=fixture.serve_forever, daemon=True).start()
    node = os.environ.get("MYBROWSER_NODE", "node")
    manager = subprocess.Popen(
        [node, str(ROOT / "packages" / "typescript-sdk" / "dist" / "cli.js"), "serve", "--auto"],
        cwd=str(ROOT), env={**os.environ, "MYBROWSER_MANAGER_DIR": str(manager_dir)},
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    instance_id = None
    persona_id = None
    browser = None
    playwright = None
    try:
        address = wait_manager(manager_dir / "manager.json")
        client = ManagerClient(external_task_id="task-py")
        # Persona uses the fixture server as its sticky HTTP proxy. It answers
        # every request with the fixture HTML, so no external network is needed.
        proxy = f"http://127.0.0.1:{fixture.server_port}"
        persona = client.create_persona({
            "label": "Python node", "engineMajor": 159, "locale": "en-US",
            "acceptLanguage": "en-US,en;q=0.9", "timezone": "America/Los_Angeles",
            "egress": {"mode": "proxy", "country": "US", "sticky": True, "endpoint": proxy},
        })
        persona_id = persona["id"]
        launch = client.launch_persona(persona_id, True)
        instance_id = launch["instance"]["id"]
        client.navigate(instance_id, f"http://127.0.0.1:{fixture.server_port}/")

        read = client.page_read(instance_id)
        assert "Python heading" in read["markdown"], read
        table = client.page_extract_table(instance_id)
        assert table["tables"][0]["headers"] == ["K", "V"], table
        assert table["tables"][0]["rows"] == [["x", "1"]], table
        capture = client.page_capture(instance_id, external_task_id="task-py")
        assert capture["snapshotId"].startswith("snap_"), capture
        assert capture["externalTaskId"] == "task-py", capture
        assert capture["screenshot"], capture

        events: list[dict] = []
        ready = threading.Event()

        def listen() -> None:
            for event in client.subscribe_events(external_task_id="task-py"):
                events.append(event)
                if event.get("type") == "ready":
                    ready.set()
                if event.get("type") == "flight" and event.get("action") == "page_read":
                    break

        listener = threading.Thread(target=listen, daemon=True)
        listener.start()
        assert ready.wait(10), "SSE subscription did not become ready"
        client.page_read(instance_id)
        listener.join(10)
        assert any(item.get("action") == "page_read" and item.get("externalTaskId") == "task-py" for item in events), events
        assert any(item.get("action") == "page_capture" for item in client.get_flight_events("task-py")), "flight filter missed capture"

        ws_endpoint = client.get_cdp_endpoint(instance_id)
        assert ws_endpoint.startswith("ws://"), ws_endpoint
        playwright = sync_playwright().start()
        browser = playwright.chromium.connect_over_cdp(ws_endpoint)
        page = browser.contexts[0].pages[0]
        page.goto("data:text/html,<title>Python CDP</title>", wait_until="domcontentloaded")
        assert page.title() == "Python CDP", page.title()
        print("PASS: Python SDK page primitives, SSE trace, Persona launch and CDP takeover")
        # Explicit stop while the external CDP client is attached; closing the
        # external connection alone is covered by the Node CDP smoke.
        assert client.stop(instance_id) is True
        instance_id = None
        client.delete_persona(persona_id)
        persona_id = None
    finally:
        if browser is not None:
            try:
                browser.close()
            except Exception:
                pass
        if playwright is not None:
            try:
                playwright.stop()
            except Exception:
                pass
        if instance_id and "client" in locals():
            try:
                client.stop(instance_id)
            except Exception:
                pass
        if persona_id and "client" in locals():
            try:
                client.delete_persona(persona_id)
            except Exception:
                pass
        manager.kill()
        try:
            manager.wait(timeout=10)
        except subprocess.TimeoutExpired:
            manager.kill()
        fixture.shutdown()
        fixture.server_close()
        if old_dir is None:
            os.environ.pop("MYBROWSER_MANAGER_DIR", None)
        else:
            os.environ["MYBROWSER_MANAGER_DIR"] = old_dir
        import shutil
        shutil.rmtree(temp, ignore_errors=True)


if __name__ == "__main__":
    main()
