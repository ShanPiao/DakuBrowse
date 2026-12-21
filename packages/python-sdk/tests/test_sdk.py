from __future__ import annotations

import asyncio
import os
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

import pytest

from mybrowser_sdk import AsyncBrowserManager, BrowserConfig, BrowserConfigError, BrowserManager, ManagerClient


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = b"<!doctype html><title>Python SDK test</title><h1>Local page</h1>"
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass


def test_config_validation():
    with pytest.raises(BrowserConfigError):
        BrowserConfig(persistent=True)
    with pytest.raises(BrowserConfigError):
        BrowserConfig(timeout_ms=1)
    with pytest.raises(BrowserConfigError):
        BrowserConfig(locale="not a locale")
    with pytest.raises(BrowserConfigError):
        BrowserConfig(timezone_id="../UTC")
    with pytest.raises(BrowserConfigError):
        BrowserConfig(color_scheme="no-preference")
    with pytest.raises(BrowserConfigError):
        BrowserConfig(viewport={"width": 100, "height": 720})
    with pytest.raises(BrowserConfigError):
        BrowserConfig(viewport={"width": 1024, "height": 720, "scale": 1})


@pytest.fixture
def local_url():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/"
    finally:
        server.shutdown()
        server.server_close()


def test_sync_browser(local_url, tmp_path):
    with BrowserManager(1) as manager:
        browser = manager.launch(BrowserConfig(
            locale="en-US", timezone_id="Asia/Singapore", color_scheme="dark",
            viewport={"width": 1024, "height": 720},
        ))
        report = browser.environment_report()
        assert report["matches"] is True
        assert report["observed"]["locale"] == "en-US"
        assert report["observed"]["timezoneId"] == "Asia/Singapore"
        assert report["observed"]["colorScheme"] == "dark"
        assert report["observed"]["viewport"] == {"width": 1024, "height": 720}
        result = browser.goto(local_url)
        assert result["status"] == 200
        assert result["title"] == "Python SDK test"
        assert browser.info().version == "159.0.8154.6"
        assert browser.info().source == "playwright-standard"
        page = browser.new_page()
        page.goto("chrome://version/")
        flags = page.locator("#command_line").inner_text()
        if os.environ.get("MYBROWSER_CHROMIUM_SANDBOX") == "0":
            assert "--site-per-process" in flags
        else:
            assert "--no-sandbox" not in flags and "--site-per-process" in flags
        assert Path(page.locator("#executable_path").inner_text()).samefile(browser.info().executable_path)
        assert len(manager.list()) == 1
        screenshot = tmp_path / "sync.png"
        browser.screenshot(str(screenshot))
        assert screenshot.read_bytes().startswith(b"\x89PNG\r\n\x1a\n")
        browser.close()
        assert manager.list() == []


def test_async_browser(local_url, tmp_path):
    async def run():
        async with AsyncBrowserManager(1) as manager:
            browser = await manager.launch(BrowserConfig(
                locale="en-US", timezone_id="Asia/Singapore", color_scheme="light",
                viewport={"width": 960, "height": 640},
            ))
            report = await browser.environment_report()
            assert report["matches"] is True
            assert report["observed"]["colorScheme"] == "light"
            assert report["observed"]["viewport"] == {"width": 960, "height": 640}
            assert browser.info().version == "159.0.8154.6"
            result = await browser.goto(local_url)
            assert result["status"] == 200
            assert result["title"] == "Python SDK test"
            assert len(manager.list()) == 1
            screenshot = tmp_path / "async.png"
            await browser.screenshot(str(screenshot))
            assert screenshot.read_bytes().startswith(b"\x89PNG\r\n\x1a\n")
            await browser.close()
            assert manager.list() == []
    asyncio.run(run())


def test_instance_isolation_and_recovery(local_url, tmp_path):
    profile = tmp_path / "persistent"
    with BrowserManager(2) as manager:
        first = manager.launch(BrowserConfig(profile_path=str(profile)))
        second = manager.launch()
        assert first.info().persistent and not second.info().persistent
        first.goto(local_url)
        first.context.pages[-1].evaluate("localStorage.setItem('marker', 'first')")
        second.goto(local_url)
        assert second.context.pages[-1].evaluate("localStorage.getItem('marker')") is None
        first.close()
        with pytest.raises(BrowserConfigError):
            manager.launch(BrowserConfig(executable_path=str(tmp_path / "missing")))
        assert second.context.pages[-1].evaluate("6 * 7") == 42
        restored = manager.launch(BrowserConfig(persistent=True, profile_path=str(profile)))
        restored.goto(local_url)
        assert restored.context.pages[-1].evaluate("localStorage.getItem('marker')") == "first"
    assert not second.profile_path.exists() and profile.exists()


def test_signed_mode_never_falls_back(monkeypatch, tmp_path):
    monkeypatch.setenv("MYBROWSER_BUNDLE_ROOT", str(tmp_path))
    with BrowserManager() as manager, pytest.raises(BrowserConfigError, match="ManagerClient"):
        manager.launch()


def test_manager_stealth_and_challenge_contract(monkeypatch):
    import json
    import mybrowser_sdk.manager as manager_module

    calls: list[dict] = []

    class FakeResponse:
        status = 200

        def __init__(self, payload):
            self.payload = payload

        def read(self):
            return json.dumps(self.payload).encode()

    class FakeConnection:
        def __init__(self, host, port, timeout=None):
            self.host = host
            self.port = port
            self.timeout = timeout

        def request(self, method, path, payload=None, headers=None):
            calls.append({
                "method": method,
                "path": path,
                "body": json.loads(payload) if payload else None,
                "timeout": self.timeout,
            })

        def getresponse(self):
            path = calls[-1]["path"]
            if path == "/v1/profiles":
                result = {"profile": {"id": "11111111-1111-1111-1111-111111111111"}}
            elif path.endswith("/launch"):
                result = {"instance": {"id": "22222222-2222-2222-2222-222222222222"}}
            elif path.endswith("/stealth"):
                result = {"matches": True}
            elif path.endswith("/challenge"):
                result = {"challenge": {"provider": "turnstile", "kind": "checkbox"}}
            elif path.endswith("/challenge/solve"):
                result = {"solved": True, "method": "click"}
            elif path == "/v1/instances":
                result = {"instance": {"id": "33333333-3333-3333-3333-333333333333"}}
            else:
                result = {}
            return FakeResponse(result)

        def close(self):
            pass

    monkeypatch.setattr(manager_module, "_address", lambda: (1234, "a" * 64, None))
    monkeypatch.setattr(manager_module, "HTTPConnection", FakeConnection)
    client = ManagerClient()

    profile = client.create_profile("stealth-contract", locale="en-US", stealth={"mode": "cloak", "seed": "auto"})
    assert profile["id"] == "11111111-1111-1111-1111-111111111111"
    assert calls[-1]["body"]["stealth"] == {"mode": "cloak", "seed": "auto"}

    instance = client.launch(BrowserConfig(headless=True), stealth={"mode": "standard"})
    assert instance["id"] == "33333333-3333-3333-3333-333333333333"
    assert calls[-1]["body"]["config"]["stealth"] == {"mode": "standard"}

    client.launch_profile("11111111-1111-1111-1111-111111111111")
    assert calls[-1]["method"] == "POST" and calls[-1]["path"].endswith("/launch")

    assert client.stealth_report("22222222-2222-2222-2222-222222222222")["matches"] is True
    assert calls[-1]["path"].endswith("/stealth")
    assert client.detect_challenge("22222222-2222-2222-2222-222222222222")["provider"] == "turnstile"
    assert calls[-1]["path"].endswith("/challenge")
    assert client.solve_challenge("22222222-2222-2222-2222-222222222222")["solved"] is True
    assert calls[-1]["method"] == "POST" and calls[-1]["path"].endswith("/challenge/solve")
    assert calls[-1]["timeout"] == 610

    with pytest.raises(ValueError):
        client.create_profile("bad", stealth="not-a-dict")


def test_manager_container_contract(monkeypatch):
    client = ManagerClient()
    calls: list[tuple[str, str, dict | None]] = []

    def fake_request(path, data=None, *, method="GET"):
        calls.append((method, path, data))
        if path == "/v1/containers" and method == "GET":
            return {"containers": [{"id": "a" * 64}]}
        if path == "/v1/containers" and method == "POST":
            return {"container": {"id": "a" * 64}}
        if path == "/v1/instances":
            return {"instance": {"id": "a" * 64}}
        if path.endswith("/stats"):
            return {"cpuPercent": 0, "memoryBytes": 1, "pids": 1}
        if path.endswith("/snapshots") and method == "GET":
            return {"snapshots": []}
        if path.endswith("/snapshots") and method == "POST":
            return {"snapshot": {"id": "snap-1"}}
        if path.endswith("/restore"):
            return {"restored": True}
        if path.endswith("/network/shaping"):
            return {"shaped": True}
        if path.endswith("/exec"):
            return {"exitCode": 0, "output": "ok"}
        if path.startswith("/v1/containers/") and method == "DELETE":
            return {"stopped": True}
        return {}

    monkeypatch.setattr(client, "_request", fake_request)
    assert client.containers()[0]["id"] == "a" * 64
    assert client.launch_container({"kind": "linux", "image": "alpine:3.22"})["id"] == "a" * 64
    assert client.launch_node("linux", {"image": "alpine:3.22"})["id"] == "a" * 64
    assert client.stop_container("a" * 64) is True
    assert client.container_stats("a" * 64)["pids"] == 1
    assert client.container_snapshots("a" * 64) == []
    assert client.create_container_snapshot("a" * 64)["id"] == "snap-1"
    assert client.restore_container_snapshot("a" * 64, "snap-1") is True
    assert client.shape_container_network("a" * 64, {"delayMs": 200}) is True
    assert client.container_exec("a" * 64, ["id"])["exitCode"] == 0
    assert calls[-1] == ("POST", "/v1/containers/" + "a" * 64 + "/exec", {"command": ["id"]})
    with pytest.raises(ValueError):
        client.stop_container("../escape")
    with pytest.raises(ValueError):
        client.launch_node("darwin", {"image": "x"})
