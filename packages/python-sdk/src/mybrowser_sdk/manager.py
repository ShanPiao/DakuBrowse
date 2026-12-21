"""Authenticated API for the shared desktop/CLI manager. No proxy or redirect handling."""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import time
from http.client import HTTPConnection
from pathlib import Path
from typing import Iterator
from urllib.parse import urlencode

from .browser import BrowserConfig, _web_url

_EXTERNAL_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")


class ManagerError(RuntimeError):
    """Structured Manager failure; HTTP status is preserved for node callers."""

    def __init__(self, status: int, body: str = "") -> None:
        self.status = status
        self.body = body
        try:
            parsed = json.loads(body) if body else {}
            detail = parsed.get("error") if isinstance(parsed, dict) else None
        except (TypeError, ValueError):
            detail = None
        super().__init__(f"Manager request failed with HTTP {status}" + (f": {detail}" if detail else ""))


def _external_id(value: str | None, name: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or not _EXTERNAL_ID.fullmatch(value):
        raise ValueError(f"{name} must be 1..128 safe characters")
    return value


def _connection_file() -> Path:
    base = Path(os.environ.get("LOCALAPPDATA", Path.home() / ".local" / "share"))
    return Path(os.environ.get("MYBROWSER_MANAGER_DIR", base / "MyBrowser")) / "manager.json"


def _bundle_policy() -> str | None:
    """Match bundle-policy.ts without transmitting key bytes or local paths."""
    root = os.environ.get("MYBROWSER_BUNDLE_ROOT")
    key = os.environ.get("MYBROWSER_BUNDLE_KEY")
    purpose = os.environ.get("MYBROWSER_BUNDLE_PURPOSE")
    if root is None and key is None and purpose is None:
        return None
    if (not root or not key or not Path(root).is_absolute() or not Path(key).is_absolute()
            or purpose not in ("development", "release")):
        raise RuntimeError("Incomplete or invalid bundle policy")
    pem = Path(key).read_text(encoding="utf-8").strip()
    if not pem.startswith("-----BEGIN PUBLIC KEY-----"):
        raise RuntimeError("Expected a PEM public key")
    directory = os.path.abspath(root)
    if os.name == "nt":
        directory = directory.lower()
    data = "\0".join(("mybrowser-bundle-v1", purpose, directory, pem))
    return hashlib.sha256(data.encode("utf-8")).hexdigest()


def _address() -> tuple[int, str, str | None]:
    path = _connection_file()
    expected = _bundle_policy()
    try:
        attrs = path.lstat()
        for entry in (path.parent.lstat(), attrs):
            if stat.S_ISLNK(entry.st_mode) or getattr(entry, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                raise ValueError("Linked manager record")
        if not stat.S_ISREG(attrs.st_mode) or attrs.st_size > 1024:
            raise ValueError("Invalid manager file")
        if os.name != "nt" and (attrs.st_uid != os.getuid() or attrs.st_mode & 0o077):
            raise ValueError("Unsafe manager record permissions")
        address = json.loads(path.read_text(encoding="utf-8"))
        port, token, pid = address["port"], address["token"], address["pid"]
        if type(port) is not int or not 1 <= port <= 65535 or type(pid) is not int or pid <= 0:
            raise ValueError("Invalid service endpoint")
        if not isinstance(token, str) or not re.fullmatch("[0-9a-f]{64}", token):
            raise ValueError("Invalid manager token")
        if expected is not None and address.get("bundlePolicy") != expected:
            raise RuntimeError("Manager bundle policy mismatch")
        return port, token, expected
    except (OSError, KeyError, TypeError, ValueError) as error:
        raise RuntimeError("Invalid or missing manager record. Start mybrowser-ts serve.") from error


def _instance_path(instance_id: str) -> str:
    if not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", instance_id):
        raise ValueError("Invalid instance ID")
    return "/v1/instances/" + instance_id


def _container_path(container_id: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", container_id):
        raise ValueError("Invalid container ID")
    return "/v1/containers/" + container_id


def _profile_path(profile_id: str) -> str:
    if not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", profile_id):
        raise ValueError("Invalid profile ID")
    return "/v1/profiles/" + profile_id


def _persona_path(persona_id: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,79}", persona_id):
        raise ValueError("Invalid persona ID")
    return "/v1/personas/" + persona_id


class ManagerClient:
    """Read the service record on every request so a restart rotates credentials."""

    def __init__(self, external_task_id: str | None = None, external_node_id: str | None = None) -> None:
        self.external_task_id = _external_id(external_task_id, "external_task_id")
        self.external_node_id = _external_id(external_node_id, "external_node_id")

    def _request(self, path: str, data: dict | None = None, *, method: str = "GET",
                 external_task_id: str | None = None, external_node_id: str | None = None) -> dict:
        port, token, expected = _address()
        payload = json.dumps(data).encode() if data is not None else None
        headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json"}
        if expected:
            headers["X-MyBrowser-Bundle-Policy"] = expected
        task = _external_id(external_task_id, "external_task_id") if external_task_id is not None else self.external_task_id
        node = _external_id(external_node_id, "external_node_id") if external_node_id is not None else self.external_node_id
        if task:
            headers["X-MyBrowser-Task-Id"] = task
        if node:
            headers["X-MyBrowser-Node-Id"] = node
        timeout = 610 if path.endswith("/challenge/solve") else 135 if data is not None or path in ("/v1/bundles", "/v1/binary") else 30
        connection = HTTPConnection("127.0.0.1", port, timeout=timeout)
        try:
            connection.request(method, path, payload, headers)
            response = connection.getresponse()
            if not 200 <= response.status < 300:
                raise ManagerError(response.status, response.read().decode("utf-8", "replace"))
            return json.load(response)
        finally:
            connection.close()

    def health(self) -> dict:
        return self._request("/v1/health")

    def binary(self) -> dict:
        return self._request("/v1/binary")

    def bundles(self) -> list[dict]:
        return self._request("/v1/bundles")["bundles"]

    def activate(self, version: str) -> str:
        return self._request("/v1/bundles/activate", {"version": version}, method="POST")["active"]

    def profiles(self) -> list[dict]:
        return self._request("/v1/profiles")["profiles"]

    def create_profile(self, name: str, *, locale: str | None = None, timezone_id: str | None = None,
                       color_scheme: str | None = None, viewport: dict[str, int] | None = None,
                       stealth: dict | None = None, humanize: dict | None = None) -> dict:
        config = BrowserConfig(locale=locale, timezone_id=timezone_id,
                               color_scheme=color_scheme, viewport=viewport)
        environment: dict = {}
        if config.locale is not None:
            environment["locale"] = config.locale
        if config.timezone_id is not None:
            environment["timezoneId"] = config.timezone_id
        if config.color_scheme is not None:
            environment["colorScheme"] = config.color_scheme
        if config.viewport is not None:
            environment["viewport"] = dict(config.viewport)
        body: dict = {"name": name, "environment": environment}
        if stealth is not None or humanize is not None:
            if stealth is not None and not isinstance(stealth, dict):
                raise ValueError("stealth must be a dict")
            if humanize is not None and not isinstance(humanize, dict):
                raise ValueError("humanize must be a dict")
            merged = dict(stealth or {})
            if humanize is not None:
                merged["humanize"] = humanize
            body["stealth"] = merged
        return self._request("/v1/profiles", body, method="POST")["profile"]

    def launch_profile(self, profile_id: str, headless: bool = True) -> dict:
        return self._request(_profile_path(profile_id) + "/launch", {"headless": headless}, method="POST")["instance"]

    def launch(self, config: BrowserConfig | None = None, *, stealth: dict | None = None,
               humanize: dict | None = None) -> dict:
        config = config or BrowserConfig()
        options = {"headless": config.headless, "persistent": config.persistent, "timeoutMs": config.timeout_ms}
        if config.profile_path:
            options["profilePath"] = str(Path(config.profile_path).expanduser().resolve())
        if config.executable_path:
            options["executablePath"] = str(Path(config.executable_path).expanduser().resolve())
        if config.locale is not None:
            options["locale"] = config.locale
        if config.timezone_id is not None:
            options["timezoneId"] = config.timezone_id
        if config.color_scheme is not None:
            options["colorScheme"] = config.color_scheme
        if config.viewport is not None:
            options["viewport"] = dict(config.viewport)
        if config.policy is not None:
            options["policy"] = dict(config.policy)
        if stealth is not None or humanize is not None:
            if stealth is not None and not isinstance(stealth, dict):
                raise ValueError("stealth must be a dict")
            if humanize is not None and not isinstance(humanize, dict):
                raise ValueError("humanize must be a dict")
            merged = dict(stealth or {})
            if humanize is not None:
                merged["humanize"] = humanize
            options["stealth"] = merged
        return self._request("/v1/instances", {"config": options}, method="POST")["instance"]

    def list(self) -> list[dict]:
        return self._request("/v1/instances")["instances"]

    def navigate(self, instance_id: str, url: str) -> dict:
        return self._request(_instance_path(instance_id) + "/navigate", {"url": _web_url(url)}, method="POST")

    def environment(self, instance_id: str) -> dict:
        return self._request(_instance_path(instance_id) + "/environment")

    def stealth(self, instance_id: str) -> dict:
        return self._request(_instance_path(instance_id) + "/stealth")

    def stealth_report(self, instance_id: str) -> dict:
        return self.stealth(instance_id)

    def challenge(self, instance_id: str) -> dict | None:
        return self._request(_instance_path(instance_id) + "/challenge").get("challenge")

    def detect_challenge(self, instance_id: str) -> dict | None:
        return self.challenge(instance_id)

    def solve_challenge(self, instance_id: str) -> dict:
        return self._request(_instance_path(instance_id) + "/challenge/solve", {}, method="POST")

    def observe(self, instance_id: str) -> dict:
        return self._request(_instance_path(instance_id) + "/observe")

    def act(self, instance_id: str, action: dict) -> dict:
        if not isinstance(action, dict):
            raise ValueError("action must be a dict")
        return self._request(_instance_path(instance_id) + "/act", action, method="POST")

    def request_handoff(self, instance_id: str, reason: str, timeout_ms: int | None = None) -> dict:
        if not isinstance(reason, str) or not reason.strip():
            raise ValueError("reason must be a nonempty string")
        body: dict = {"reason": reason}
        if timeout_ms is not None:
            body["timeoutMs"] = timeout_ms
        return self._request(_instance_path(instance_id) + "/handoff", body, method="POST")

    def get_handoff(self, instance_id: str) -> dict | None:
        return self._request(_instance_path(instance_id) + "/handoff").get("handoff")

    def resolve_handoff(self, instance_id: str, handoff_id: str, decision: str,
                        note: str | None = None) -> dict:
        if decision not in ("resume", "abort"):
            raise ValueError("decision must be resume or abort")
        body: dict = {"decision": decision}
        if note is not None:
            body["note"] = note
        return self._request(
            f"{_instance_path(instance_id)}/handoff/{handoff_id}/resolve", body, method="POST"
        )

    def list_handoffs(self) -> list[dict]:
        return self._request("/v1/handoffs")["handoffs"]

    def await_human(self, instance_id: str, reason: str, timeout_ms: int | None = None) -> dict:
        handoff = self.request_handoff(instance_id, reason, timeout_ms)
        timeout = timeout_ms if timeout_ms is not None else handoff.get("timeoutMs", 300_000)
        deadline = time.monotonic() + timeout / 1000 + 2
        while time.monotonic() < deadline:
            current = self.get_handoff(instance_id)
            if current and current.get("handoffId") == handoff.get("handoffId") and current.get("status") != "pending":
                result: dict = {"handoff": current}
                if current.get("status") == "resumed":
                    try:
                        state = self.observe(instance_id)
                        result["page"] = {"url": state.get("url"), "title": state.get("title")}
                    except Exception:
                        pass
                return result
            time.sleep(0.5)
        raise TimeoutError("Timed out waiting for human handoff")

    def export_skill(self, external_task_id: str, name: str | None = None) -> dict:
        body: dict = {"externalTaskId": external_task_id}
        if name is not None:
            body["name"] = name
        return self._request("/v1/flight/export-skill", body, method="POST")

    def replay_skill(self, instance_id: str, request: dict) -> dict:
        if not isinstance(request, dict):
            raise ValueError("replay request must be a dict")
        return self._request(_instance_path(instance_id) + "/replay", request, method="POST")

    def page_read(self, instance_id: str, options: dict | None = None) -> dict:
        if options is not None and not isinstance(options, dict):
            raise ValueError("page_read options must be a dict")
        return self._request(_instance_path(instance_id) + "/page/read", dict(options or {}), method="POST")

    def page_extract_table(self, instance_id: str, options: dict | None = None) -> dict:
        if options is not None and not isinstance(options, dict):
            raise ValueError("page_extract_table options must be a dict")
        return self._request(_instance_path(instance_id) + "/page/extract-table", dict(options or {}), method="POST")

    def page_capture(self, instance_id: str, options: dict | None = None, *,
                     external_task_id: str | None = None, external_node_id: str | None = None) -> dict:
        if options is not None and not isinstance(options, dict):
            raise ValueError("page_capture options must be a dict")
        body = dict(options or {})
        task = _external_id(external_task_id, "external_task_id") if external_task_id is not None else self.external_task_id
        node = _external_id(external_node_id, "external_node_id") if external_node_id is not None else self.external_node_id
        if task:
            body["externalTaskId"] = task
        if node:
            body["externalNodeId"] = node
        return self._request(_instance_path(instance_id) + "/page/capture", body, method="POST",
                             external_task_id=task, external_node_id=node)

    def cdp_endpoint(self, instance_id: str) -> dict:
        return self._request(_instance_path(instance_id) + "/cdp-endpoint", {}, method="POST")

    def get_cdp_endpoint(self, instance_id: str) -> str:
        return self.cdp_endpoint(instance_id)["wsEndpoint"]

    def get_flight_events(self, external_task_id: str | None = None) -> list[dict]:
        task = _external_id(external_task_id, "external_task_id") if external_task_id is not None else self.external_task_id
        query = "?" + urlencode({"externalTaskId": task}) if task else ""
        return self._request("/v1/flight/events" + query).get("events", [])

    def subscribe_events(self, external_task_id: str | None = None, external_node_id: str | None = None) -> Iterator[dict]:
        task = _external_id(external_task_id, "external_task_id") if external_task_id is not None else self.external_task_id
        node = _external_id(external_node_id, "external_node_id") if external_node_id is not None else self.external_node_id
        ticket = self._request("/v1/ws-ticket", {}, method="POST",
                               external_task_id=task, external_node_id=node)["ticket"]
        port, token, expected = _address()
        params = {"ticket": ticket}
        if task:
            params["externalTaskId"] = task
        if node:
            params["externalNodeId"] = node
        headers = {"Accept": "text/event-stream", "Connection": "keep-alive"}
        if expected:
            headers["X-MyBrowser-Bundle-Policy"] = expected
        connection = HTTPConnection("127.0.0.1", port, timeout=45)
        try:
            connection.request("GET", "/v1/events?" + urlencode(params), headers=headers)
            response = connection.getresponse()
            if response.status != 200:
                raise ManagerError(response.status, response.read().decode("utf-8", "replace"))
            for raw in response:
                line = raw.decode("utf-8", "replace").strip()
                if not line.startswith("data:"):
                    continue
                payload = line[5:].strip()
                if payload:
                    yield json.loads(payload)
        finally:
            connection.close()

    def stop(self, instance_id: str) -> bool:
        return self._request(_instance_path(instance_id), method="DELETE")["stopped"]

    def personas(self) -> list[dict]:
        return self._request("/v1/personas")["personas"]

    def create_persona(self, spec: dict) -> dict:
        if not isinstance(spec, dict):
            raise ValueError("persona spec must be a dict")
        return self._request("/v1/personas", spec, method="POST")["persona"]

    def validate_persona(self, persona_id: str) -> dict:
        return self._request(_persona_path(persona_id) + "/validate", {}, method="POST")["report"]

    def launch_persona(self, persona_id: str, headless: bool = True, geoip: bool = False) -> dict:
        if not isinstance(headless, bool) or not isinstance(geoip, bool):
            raise ValueError("headless and geoip must be booleans")
        body = {"headless": headless}
        if geoip:
            body["geoip"] = True
        return self._request(_persona_path(persona_id) + "/launch", body, method="POST")

    def audit_persona(self, persona_id: str) -> dict:
        return self._request(_persona_path(persona_id) + "/audit", {}, method="POST")["report"]

    def delete_persona(self, persona_id: str) -> bool:
        return self._request(_persona_path(persona_id), method="DELETE")["deleted"]

    def create_checkpoint(self, persona_id: str, label: str | None = None) -> dict:
        body = {} if label is None else {"label": label}
        return self._request(_persona_path(persona_id) + "/checkpoints", body, method="POST")["checkpoint"]

    def list_checkpoints(self, persona_id: str) -> list[dict]:
        return self._request(_persona_path(persona_id) + "/checkpoints")["checkpoints"]

    def restore_checkpoint(self, persona_id: str, checkpoint_id: str) -> dict:
        return self._request(
            f"{_persona_path(persona_id)}/checkpoints/{checkpoint_id}/restore", {}, method="POST"
        )["checkpoint"]

    def clone_checkpoint(self, persona_id: str, checkpoint_id: str, label: str | None = None,
                         preserve_fingerprint: bool = False) -> dict:
        if not isinstance(preserve_fingerprint, bool):
            raise ValueError("preserve_fingerprint must be a boolean")
        body: dict = {"preserveFingerprint": preserve_fingerprint}
        if label is not None:
            body["label"] = label
        return self._request(
            f"{_persona_path(persona_id)}/checkpoints/{checkpoint_id}/clone", body, method="POST"
        )["persona"]

    def delete_checkpoint(self, persona_id: str, checkpoint_id: str) -> bool:
        return self._request(
            f"{_persona_path(persona_id)}/checkpoints/{checkpoint_id}", method="DELETE"
        )["deleted"]

    def containers(self) -> list[dict]:
        return self._request("/v1/containers")["containers"]

    def launch_container(self, spec: dict) -> dict:
        if not isinstance(spec, dict):
            raise ValueError("container spec must be a dict")
        return self._request("/v1/containers", spec, method="POST")["container"]

    def launch_node(self, kind: str, spec: dict | None = None) -> dict:
        if kind not in ("linux", "android"):
            raise ValueError("kind must be linux or android")
        body = dict(spec or {})
        body["kind"] = kind
        return self._request("/v1/instances", body, method="POST")["instance"]

    def stop_container(self, container_id: str) -> bool:
        return self._request(_container_path(container_id), method="DELETE")["stopped"]

    def container_stats(self, container_id: str) -> dict:
        return self._request(_container_path(container_id) + "/stats")

    def container_snapshots(self, container_id: str) -> list[dict]:
        return self._request(_container_path(container_id) + "/snapshots")["snapshots"]

    def create_container_snapshot(self, container_id: str, backend: str | None = None) -> dict:
        if backend not in (None, "data-directory", "overlay2", "overlay"):
            raise ValueError("backend must be data-directory or overlay2")
        body = {"backend": backend} if backend else {}
        return self._request(_container_path(container_id) + "/snapshots", body, method="POST")["snapshot"]

    def restore_container_snapshot(self, container_id: str, snapshot_id: str) -> bool:
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,79}", snapshot_id):
            raise ValueError("Invalid snapshot ID")
        return self._request(_container_path(container_id) + "/snapshots/" + snapshot_id + "/restore",
                             {}, method="POST")["restored"]

    def shape_container_network(self, container_id: str, options: dict) -> bool:
        if not isinstance(options, dict):
            raise ValueError("network shaping options must be a dict")
        return self._request(_container_path(container_id) + "/network/shaping", options, method="PUT")["shaped"]

    def container_exec(self, container_id: str, command: list[str]) -> dict:
        if not command or any(not isinstance(part, str) for part in command):
            raise ValueError("command must be a non-empty list of strings")
        return self._request(_container_path(container_id) + "/exec", {"command": command}, method="POST")
