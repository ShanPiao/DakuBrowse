from __future__ import annotations

import pytest

from mybrowser_sdk import ManagerClient, ManagerError


def test_manager_page_geoip_trace_and_cdp_contract(monkeypatch):
    client = ManagerClient(external_task_id="task-default")
    calls: list[tuple[str, str, dict | None, dict]] = []

    def fake_request(path, data=None, *, method="GET", external_task_id=None, external_node_id=None):
        calls.append((method, path, data, {"task": external_task_id, "node": external_node_id}))
        if path.endswith("/launch"):
            return {"instance": {"id": "11111111-1111-1111-1111-111111111111"}}
        if path.endswith("/page/read"):
            return {"markdown": "text"}
        if path.endswith("/page/extract-table"):
            return {"tables": []}
        if path.endswith("/page/capture"):
            return {"snapshotId": "snap_abc"}
        if path.endswith("/cdp-endpoint"):
            return {"wsEndpoint": "ws://127.0.0.1:1/cdp"}
        if path.startswith("/v1/flight/events"):
            return {"events": [{"action": "page_read"}]}
        return {}

    monkeypatch.setattr(client, "_request", fake_request)
    assert client.launch_persona("persona-1", True, geoip=True)["instance"]["id"]
    assert calls[-1][2] == {"headless": True, "geoip": True}
    assert client.page_read("11111111-1111-1111-1111-111111111111")["markdown"] == "text"
    assert client.page_extract_table("11111111-1111-1111-1111-111111111111")["tables"] == []
    assert client.page_capture("11111111-1111-1111-1111-111111111111", external_task_id="task-capture")["snapshotId"] == "snap_abc"
    assert calls[-1][2]["externalTaskId"] == "task-capture"
    assert client.get_cdp_endpoint("11111111-1111-1111-1111-111111111111") == "ws://127.0.0.1:1/cdp"
    assert client.get_flight_events("task-capture") == [{"action": "page_read"}]

    with pytest.raises(ValueError):
        ManagerClient(external_task_id="bad id")
    assert issubclass(ManagerError, RuntimeError)
    assert ManagerError(422, '{"error":"validation"}').status == 422


def test_manager_checkpoint_contract(monkeypatch):
    client = ManagerClient()
    calls: list[tuple[str, str, dict | None]] = []

    def fake_request(path, data=None, *, method="GET", external_task_id=None, external_node_id=None):
        calls.append((method, path, data))
        if path.endswith("/checkpoints") and method == "POST":
            return {"checkpoint": {"ckptId": "ckpt_0123456789abcdef"}}
        if path.endswith("/checkpoints"):
            return {"checkpoints": [{"ckptId": "ckpt_0123456789abcdef"}]}
        if path.endswith("/restore"):
            return {"checkpoint": {"ckptId": "ckpt_0123456789abcdef"}}
        if path.endswith("/clone"):
            return {"persona": {"id": "persona-clone"}}
        if method == "DELETE":
            return {"deleted": True}
        return {}

    monkeypatch.setattr(client, "_request", fake_request)
    assert client.create_checkpoint("persona-1", "baseline")["ckptId"] == "ckpt_0123456789abcdef"
    assert client.list_checkpoints("persona-1")[0]["ckptId"] == "ckpt_0123456789abcdef"
    assert client.restore_checkpoint("persona-1", "ckpt_0123456789abcdef")["ckptId"] == "ckpt_0123456789abcdef"
    assert client.clone_checkpoint(
        "persona-1", "ckpt_0123456789abcdef", "clone", True
    )["id"] == "persona-clone"
    assert client.delete_checkpoint("persona-1", "ckpt_0123456789abcdef") is True
    assert calls[-1][0] == "DELETE"


def test_manager_handoff_contract(monkeypatch):
    client = ManagerClient()
    calls: list[tuple[str, str, dict | None]] = []

    def fake_request(path, data=None, *, method="GET", external_task_id=None, external_node_id=None):
        calls.append((method, path, data))
        if path == "/v1/handoffs":
            return {"handoffs": [{"handoffId": "hoff_0123456789abcdef"}]}
        if path.endswith("/handoff") and method == "POST":
            return {"handoffId": "hoff_0123456789abcdef", "status": "pending"}
        if path.endswith("/handoff"):
            return {"handoff": {"handoffId": "hoff_0123456789abcdef", "status": "resumed"}}
        if path.endswith("/resolve"):
            return {"handoffId": "hoff_0123456789abcdef", "status": "resumed"}
        return {}

    monkeypatch.setattr(client, "_request", fake_request)
    assert client.request_handoff("11111111-1111-1111-1111-111111111111", "2FA required")["status"] == "pending"
    assert client.get_handoff("11111111-1111-1111-1111-111111111111")["status"] == "resumed"
    assert client.resolve_handoff("11111111-1111-1111-1111-111111111111", "hoff_0123456789abcdef", "resume")["status"] == "resumed"
    assert client.list_handoffs()[0]["handoffId"] == "hoff_0123456789abcdef"
    assert calls[-1][1] == "/v1/handoffs"
