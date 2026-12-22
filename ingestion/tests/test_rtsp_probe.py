"""RTSP probe helper (no live network)."""

from __future__ import annotations

import json

import pytest


def _fake_ffprobe(returncode: int, payload: dict | None):
    async def _run(_cmd, _timeout):
        return returncode, json.dumps(payload or {}), ""

    return _run


@pytest.mark.asyncio
async def test_probe_rtsp_stream_success(monkeypatch):
    from streams import rtsp_reader

    payload = {"streams": [{"codec_type": "video", "width": 960, "height": 1088, "avg_frame_rate": "25/1"}]}
    monkeypatch.setattr(rtsp_reader, "_run_ffprobe", _fake_ffprobe(0, payload))
    assert await rtsp_reader.probe_rtsp_stream("rtsp://example/stream") is True


@pytest.mark.asyncio
async def test_probe_rtsp_stream_failure(monkeypatch):
    from streams import rtsp_reader

    monkeypatch.setattr(rtsp_reader, "_run_ffprobe", _fake_ffprobe(1, None))
    assert await rtsp_reader.probe_rtsp_stream("rtsp://example/stream") is False


@pytest.mark.asyncio
async def test_probe_stream_info_parses_geometry_fps_and_sar(monkeypatch):
    from streams import rtsp_reader

    payload = {"streams": [{
        "codec_type": "video",
        "width": 960,
        "height": 1088,
        "avg_frame_rate": "25/1",
        "sample_aspect_ratio": "2:1",
    }]}
    monkeypatch.setattr(rtsp_reader, "_run_ffprobe", _fake_ffprobe(0, payload))
    info = await rtsp_reader.probe_stream_info("rtsp://example/stream")
    assert info == rtsp_reader.StreamInfo(width=960, height=1088, fps=25.0, sample_aspect_ratio=2.0)


@pytest.mark.asyncio
async def test_probe_uses_async_subprocess_not_blocking_run(monkeypatch):
    """ffprobe must not run via blocking subprocess.run on the event loop."""
    import subprocess

    from streams import rtsp_reader

    def _blocking_run(*_a, **_k):
        raise AssertionError("blocking subprocess.run called")

    calls: list[list[str]] = []

    class _Proc:
        pid = 1
        returncode = 0

        async def communicate(self):
            payload = {"streams": [{"codec_type": "video", "width": 4, "height": 2}]}
            return json.dumps(payload).encode(), b""

        async def wait(self):
            return 0

        def terminate(self):
            raise ProcessLookupError()

        kill = terminate

    async def _exec(*cmd, **_kwargs):
        calls.append(list(cmd))
        return _Proc()

    monkeypatch.setattr(subprocess, "run", _blocking_run)
    monkeypatch.setattr(rtsp_reader.asyncio, "create_subprocess_exec", _exec)
    info = await rtsp_reader.probe_stream_info("rtsp://example/stream")
    assert info is not None and (info.width, info.height) == (4, 2)
    assert calls and calls[0][0] == "ffprobe"
