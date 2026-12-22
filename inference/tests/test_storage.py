"""Tests for local-only media storage in core.storage."""

from __future__ import annotations

import importlib
from datetime import datetime, timezone
from pathlib import Path

import pytest


@pytest.fixture
def storage_module(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("MEDIA_DIR", str(tmp_path / "media"))

    import core.storage as storage

    importlib.reload(storage)
    return storage


@pytest.mark.asyncio
async def test_upload_snapshot_uses_provided_stem(storage_module, tmp_path: Path):
    detected_at = datetime(2026, 5, 6, 12, 0, 0, tzinfo=timezone.utc)
    url = await storage_module.upload_snapshot(
        media_bytes=b"\x00\x01\x02",
        camera_id="cam-1",
        detected_at=detected_at,
        extension="mp4",
        content_type="video/mp4",
        stem="probe_evidence",
    )

    assert url == "/api/media/cam-1/probe_evidence.mp4"
    expected_path = Path(storage_module.MEDIA_DIR) / "cam-1" / "probe_evidence.mp4"
    assert expected_path.exists()
    assert expected_path.read_bytes() == b"\x00\x01\x02"


@pytest.mark.asyncio
async def test_upload_snapshot_generates_default_stem_when_none_provided(storage_module):
    detected_at = datetime(2026, 5, 6, 12, 0, 0, tzinfo=timezone.utc)
    url = await storage_module.upload_snapshot(
        media_bytes=b"\xff\xd8\xff\xe0",
        camera_id="cam-2",
        detected_at=detected_at,
    )

    assert url.startswith("/api/media/cam-2/20260506_120000_")
    assert url.endswith(".jpg")


@pytest.mark.asyncio
async def test_upload_snapshot_normalizes_extension(storage_module):
    detected_at = datetime(2026, 5, 6, 12, 0, 0, tzinfo=timezone.utc)
    url = await storage_module.upload_snapshot(
        media_bytes=b"\x00",
        camera_id="cam-3",
        detected_at=detected_at,
        extension=".MP4",
        content_type="video/mp4",
        stem="evidence",
    )
    assert url == "/api/media/cam-3/evidence.mp4"


@pytest.mark.asyncio
async def test_upload_snapshot_sanitizes_traversal_segments(storage_module):
    detected_at = datetime(2026, 5, 6, 12, 0, 0, tzinfo=timezone.utc)
    url = await storage_module.upload_snapshot(
        media_bytes=b"abc",
        camera_id="../../etc",
        detected_at=detected_at,
        extension="jpg",
        stem="../passwd",
    )

    assert url.startswith("/api/media/")
    assert ".." not in url
    rel = url.removeprefix("/api/media/")
    written = (Path(storage_module.MEDIA_DIR) / rel).resolve()
    assert written.is_relative_to(Path(storage_module.MEDIA_DIR))
    assert written.read_bytes() == b"abc"
