"""/detect keeps CPU-bound work off the event loop and decodes frames like the old PIL path."""

from __future__ import annotations

import asyncio
import io
import os
import threading
from datetime import datetime, timezone

import cv2
import httpx
import numpy as np
import pytest
from PIL import Image

os.environ.setdefault("DETECTION_CONFIDENCE", "0.35")

from core.events import EventManager
from detectors.base import Detection, PPEDetector
from detectors.manager import ModelEntry, ModelRegistry


def _pil_decode(data: bytes) -> np.ndarray:
    """Reference: the PIL decoder /detect used before switching to cv2."""
    return np.array(Image.open(io.BytesIO(data)).convert("RGB"))[:, :, ::-1]


def _encoded(fmt: str, mode: str) -> bytes:
    rng = np.random.default_rng(7)
    channels = {"RGB": 3, "RGBA": 4}[mode]
    pixels = rng.integers(0, 255, (48, 64, channels), dtype=np.uint8)
    buf = io.BytesIO()
    Image.fromarray(pixels, mode).save(buf, format=fmt)
    return buf.getvalue()


@pytest.mark.parametrize(("fmt", "mode"), [("JPEG", "RGB"), ("PNG", "RGB"), ("PNG", "RGBA")])
def test_decode_frame_matches_pil_bgr_output(fmt: str, mode: str):
    from api.main import decode_frame

    data = _encoded(fmt, mode)
    decoded = decode_frame(data)

    assert decoded.dtype == np.uint8
    assert decoded.shape == (48, 64, 3)
    reference = _pil_decode(data).astype(int)
    assert np.abs(decoded.astype(int) - reference).max() <= 1, "BGR channel order preserved"


@pytest.mark.parametrize("data", [b"", b"not an image"])
def test_decode_frame_rejects_invalid_bytes(data: bytes):
    from api.main import InvalidImageError, decode_frame

    with pytest.raises(InvalidImageError):
        decode_frame(data)


class _BlockingDetector(PPEDetector):
    def __init__(self) -> None:
        self.started = threading.Event()
        self.release = threading.Event()
        self.calls: list[tuple[str, str]] = []

    def warmup(self) -> None:
        return

    def detect(
        self,
        frame: np.ndarray,
        confidence_threshold: float | None = None,
        camera_id: str = "default",
    ) -> list[Detection]:
        _ = frame, confidence_threshold
        self.calls.append((threading.current_thread().name, camera_id))
        self.started.set()
        self.release.wait(timeout=5)
        return []


@pytest.mark.asyncio
async def test_health_stays_responsive_while_detection_runs(monkeypatch: pytest.MonkeyPatch):
    import api.main as api_main

    detector = _BlockingDetector()
    registry = ModelRegistry()
    registry._models["v1"] = ModelEntry(
        version="v1", model_class="stub", checkpoint=None, detector=detector, active=True,
    )
    registry._active_version = "v1"
    monkeypatch.setattr(api_main, "model_registry", registry)
    monkeypatch.setattr(
        api_main,
        "event_manager",
        EventManager(
            pre_record_sec=2.0,
            post_record_min_sec=1.0,
            post_record_grace_sec=1.0,
            event_max_duration_sec=10.0,
            rolling_buffer_max_frames=8,
        ),
    )
    jpeg = cv2.imencode(".jpg", np.zeros((32, 32, 3), dtype=np.uint8))[1].tobytes()

    transport = httpx.ASGITransport(app=api_main.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        detect_call = asyncio.create_task(
            client.post(
                "/detect",
                files={"frame": ("f.jpg", jpeg, "image/jpeg")},
                data={"camera_id": "cam-1", "timestamp": "2026-01-01T00:00:00Z"},
            )
        )
        assert await asyncio.to_thread(detector.started.wait, 5)

        health = await asyncio.wait_for(client.get("/health"), timeout=2)
        assert health.status_code == 200
        assert not detect_call.done(), "detection is still blocked in its executor"

        detector.release.set()
        response = await detect_call

    assert response.status_code == 200
    thread_name, camera_id = detector.calls[0]
    assert thread_name.startswith("detect")
    assert camera_id == "cam-1"
    registry._models["v1"].executor.shutdown(wait=False)


@pytest.mark.asyncio
async def test_clip_finalization_runs_in_background_then_delivers(monkeypatch: pytest.MonkeyPatch):
    import api.main as api_main
    from core.events import ViolationEvent

    manager = EventManager(
        pre_record_sec=2.0,
        post_record_min_sec=1.0,
        post_record_grace_sec=1.0,
        event_max_duration_sec=10.0,
        rolling_buffer_max_frames=8,
    )
    monkeypatch.setattr(api_main, "event_manager", manager)
    render_gate = asyncio.Event()

    async def _slow_media(event: ViolationEvent) -> None:
        await render_gate.wait()
        event.video_url = "/media/clip.mp4"

    monkeypatch.setattr(api_main, "_finalize_event_media", _slow_media)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    event = ViolationEvent(id="e1", camera_id="cam-1", track_id="t1", started_at=now, last_seen_at=now)

    api_main._finalize_in_background([event], now)
    await asyncio.sleep(0)
    assert manager.drain_finalized(now, camera_id="cam-1") == [], "not delivered before media exists"

    render_gate.set()
    await asyncio.gather(*api_main._media_tasks)
    assert [e.video_url for e in manager.drain_finalized(now, camera_id="cam-1")] == ["/media/clip.mp4"]
