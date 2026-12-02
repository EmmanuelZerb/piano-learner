from fastapi.testclient import TestClient

from app.main import app
from app.system import ToolInfo


def test_health_returns_tool_and_device_info() -> None:
    response = TestClient(app).get("/health")
    assert response.status_code == 200
    body = response.json()
    assert body["status"] in {"ok", "degraded"}
    assert set(body["ffmpeg"]) >= {"available", "path", "version"}
    assert body["device"]["device"] in {"cuda", "mps", "cpu"}


def test_health_degraded_without_ffmpeg(monkeypatch) -> None:
    import app.main as main

    monkeypatch.setattr(main, "ffmpeg_info", lambda: ToolInfo(available=False))
    response = TestClient(main.create_app()).get("/health")
    assert response.json()["status"] == "degraded"


def test_cors_allows_any_local_port(client) -> None:
    """L'interface peut tourner sur un autre port local (next dev -p 3001) sans réglage."""
    for origin in ("http://localhost:3002", "http://127.0.0.1:3001"):
        res = client.get("/health", headers={"Origin": origin})
        assert res.headers.get("access-control-allow-origin") == origin, origin
    res = client.get("/health", headers={"Origin": "http://evil.example"})
    assert "access-control-allow-origin" not in res.headers
