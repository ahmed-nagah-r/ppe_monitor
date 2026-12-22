"""Two-phase event reporting + dedup tests for the ingestion worker.

Phase 1: ``report_started_events`` POSTs to ``/api/violations`` with the
trigger snapshot URL and the inference event id; never duplicates per id.

Phase 2: ``report_finalized_events`` PATCHes ``/api/violations/by-event/:id/media``
with the deferred video / thumbnail URLs once the recording window closes.
"""

from __future__ import annotations

import json
from contextlib import asynccontextmanager
from unittest.mock import patch

import pytest


def _started_event(
    event_id: str,
    *,
    track_id: str = "trk_1",
    session_id: str = "550e8400-e29b-41d4-a716-446655440000",
    missing: tuple[str, ...] = ("helmet",),
    confidence: float = 0.9,
    started_at: str = "2026-01-01T00:00:00Z",
    snapshot_url: str | None = "/api/media/cam-1/event.jpg",
    identity_fingerprint: str | None = None,
) -> dict:
    d = {
        "id": event_id,
        "camera_id": "cam-1",
        "track_id": track_id,
        "session_id": session_id,
        "started_at": started_at,
        "delta_missing_ppe": list(missing),
        "confidence": confidence,
        "snapshot_url": snapshot_url,
    }
    if identity_fingerprint:
        d["identity_fingerprint"] = identity_fingerprint
    return d


def _finalized_event(
    event_id: str,
    *,
    video_url: str | None = "/api/media/cam-1/event.mp4",
    thumbnail_url: str | None = "/api/media/cam-1/event_thumb.jpg",
    snapshot_url: str | None = None,
) -> dict:
    return {
        "id": event_id,
        "camera_id": "cam-1",
        "video_url": video_url,
        "thumbnail_url": thumbnail_url,
        "snapshot_url": snapshot_url,
    }


class _FakeResponse:
    def __init__(self, status_code: int = 201, text: str = "{}"):
        self.status_code = status_code
        self.text = text

    def json(self):
        s = self.text.strip()
        return json.loads(s) if s else {}


class _FakeClient:
    """Captures every HTTP request without doing IO."""

    def __init__(self, *args, **kwargs):
        self.posts: list[dict] = []
        self.patches: list[dict] = []
        self.next_post_status = 201
        self.next_patch_status = 200
        self.post_response_text = "{}"

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    async def post(self, url, json=None, headers=None):
        self.posts.append({"url": url, "json": json, "headers": headers})
        return _FakeResponse(self.next_post_status, self.post_response_text)

    async def patch(self, url, json=None, headers=None):
        self.patches.append({"url": url, "json": json, "headers": headers})
        return _FakeResponse(self.next_patch_status)


@asynccontextmanager
async def _fake_factory(fake):
    yield fake


@pytest.mark.asyncio
async def test_started_event_posts_with_event_id_and_snapshot():
    from workers.violation_reporter import ViolationReporter

    worker = ViolationReporter()
    fake = _FakeClient()

    with patch(
        "workers.violation_reporter.httpx.AsyncClient",
        lambda *a, **kw: _fake_factory(fake),
    ):
        await worker.report_started_events(
            camera_id="cam-1",
            zone_id="zone-1",
            events=[_started_event("evt-aaa")],
        )

    assert len(fake.posts) == 1
    payload = fake.posts[0]["json"]
    assert payload["event_id"] == "evt-aaa"
    assert payload["snapshot_url"] == "/api/media/cam-1/event.jpg"
    assert payload["camera_id"] == "cam-1"
    assert payload["delta_missing_ppe"] == ["helmet"]
    assert payload["session_id"] == "550e8400-e29b-41d4-a716-446655440000"


@pytest.mark.asyncio
async def test_same_event_id_only_posts_once():
    from workers.violation_reporter import ViolationReporter

    worker = ViolationReporter()
    fake = _FakeClient()

    with patch(
        "workers.violation_reporter.httpx.AsyncClient",
        lambda *a, **kw: _fake_factory(fake),
    ):
        await worker.report_started_events(
            camera_id="cam-1",
            zone_id="zone-1",
            events=[_started_event("evt-aaa")],
        )
        # Inference replays the same started event in a later /detect response.
        await worker.report_started_events(
            camera_id="cam-1",
            zone_id="zone-1",
            events=[_started_event("evt-aaa")],
        )

    assert len(fake.posts) == 1


@pytest.mark.asyncio
async def test_started_event_without_snapshot_is_dropped():
    """Realtime invariant: never POST a violation without a snapshot URL."""
    from workers.violation_reporter import ViolationReporter

    worker = ViolationReporter()
    fake = _FakeClient()

    with patch(
        "workers.violation_reporter.httpx.AsyncClient",
        lambda *a, **kw: _fake_factory(fake),
    ):
        await worker.report_started_events(
            camera_id="cam-1",
            zone_id="zone-1",
            events=[_started_event("evt-no-snap", snapshot_url=None)],
        )

    assert fake.posts == []


@pytest.mark.asyncio
async def test_started_event_normalizes_legacy_ppe_labels():
    from workers.violation_reporter import ViolationReporter

    worker = ViolationReporter()
    fake = _FakeClient()

    with patch(
        "workers.violation_reporter.httpx.AsyncClient",
        lambda *a, **kw: _fake_factory(fake),
    ):
        await worker.report_started_events(
            camera_id="cam-1",
            zone_id="zone-1",
            events=[_started_event("evt-x", missing=("no_helmet", "no_safety_boots"))],
        )

    assert len(fake.posts) == 2
    payloads = [p["json"] for p in fake.posts]
    types = sorted(p["delta_missing_ppe"][0] for p in payloads)
    assert types == ["boots", "helmet"]


@pytest.mark.asyncio
async def test_started_event_with_only_unknown_labels_is_dropped():
    from workers.violation_reporter import ViolationReporter

    worker = ViolationReporter()
    fake = _FakeClient()

    with patch(
        "workers.violation_reporter.httpx.AsyncClient",
        lambda *a, **kw: _fake_factory(fake),
    ):
        await worker.report_started_events(
            camera_id="cam-1",
            zone_id="zone-1",
            events=[_started_event("evt-x", missing=("garbage_label",))],
        )

    assert fake.posts == []


@pytest.mark.asyncio
async def test_finalized_event_patches_media_to_correct_url():
    from workers.violation_reporter import ViolationReporter

    worker = ViolationReporter()
    fake = _FakeClient()

    with patch(
        "workers.violation_reporter.httpx.AsyncClient",
        lambda *a, **kw: _fake_factory(fake),
    ):
        await worker.report_finalized_events(
            events=[_finalized_event("evt-aaa")],
        )

    assert fake.posts == []
    assert len(fake.patches) == 1
    patch_call = fake.patches[0]
    assert patch_call["url"].endswith("/violations/by-event/evt-aaa/media")
    assert patch_call["json"]["video_url"] == "/api/media/cam-1/event.mp4"
    assert patch_call["json"]["thumbnail_url"] == "/api/media/cam-1/event_thumb.jpg"


@pytest.mark.asyncio
async def test_dedupe_response_maps_finalized_patch_to_canonical_event_id():
    from workers.violation_reporter import ViolationReporter

    worker = ViolationReporter()
    fake = _FakeClient()
    fake.next_post_status = 200
    fake.post_response_text = json.dumps(
        {"deduplicated": True, "canonical_event_id": "evt-canonical"}
    )

    with patch(
        "workers.violation_reporter.httpx.AsyncClient",
        lambda *a, **kw: _fake_factory(fake),
    ):
        await worker.report_started_events(
            camera_id="cam-1",
            zone_id="zone-1",
            events=[
                _started_event(
                    "evt-shadow",
                    identity_fingerprint="a1b2c3d4e5f60718",
                )
            ],
        )
        await worker.report_finalized_events(events=[_finalized_event("evt-shadow")])

    assert fake.posts[0]["json"]["identity_fingerprint"] == "a1b2c3d4e5f60718"
    assert fake.patches[0]["url"].endswith("/violations/by-event/evt-canonical/media")


@pytest.mark.asyncio
async def test_finalized_event_skips_when_no_media_attached():
    from workers.violation_reporter import ViolationReporter

    worker = ViolationReporter()
    fake = _FakeClient()

    with patch(
        "workers.violation_reporter.httpx.AsyncClient",
        lambda *a, **kw: _fake_factory(fake),
    ):
        await worker.report_finalized_events(
            events=[
                _finalized_event(
                    "evt-empty",
                    video_url=None,
                    thumbnail_url=None,
                    snapshot_url=None,
                )
            ],
        )

    assert fake.patches == []


@pytest.mark.asyncio
async def test_finalized_event_replay_does_not_double_patch():
    from workers.violation_reporter import ViolationReporter

    worker = ViolationReporter()
    fake = _FakeClient()

    with patch(
        "workers.violation_reporter.httpx.AsyncClient",
        lambda *a, **kw: _fake_factory(fake),
    ):
        await worker.report_finalized_events(events=[_finalized_event("evt-aaa")])
        await worker.report_finalized_events(events=[_finalized_event("evt-aaa")])

    assert len(fake.patches) == 1


@pytest.mark.asyncio
async def test_started_event_posts_with_event_camera_and_skips_other_cameras():
    from workers.violation_reporter import ViolationReporter

    worker = ViolationReporter()
    fake = _FakeClient()
    foreign = {**_started_event("evt-bbb"), "camera_id": "cam-2"}

    with patch(
        "workers.violation_reporter.httpx.AsyncClient",
        lambda *a, **kw: _fake_factory(fake),
    ):
        await worker.report_started_events(
            camera_id="cam-1",
            zone_id="zone-1",
            events=[_started_event("evt-aaa"), foreign],
        )

    assert [p["json"]["event_id"] for p in fake.posts] == ["evt-aaa"]
    assert fake.posts[0]["json"]["camera_id"] == "cam-1"


@pytest.mark.asyncio
async def test_started_event_without_camera_falls_back_to_job_camera():
    from workers.violation_reporter import ViolationReporter

    worker = ViolationReporter()
    fake = _FakeClient()
    legacy = {k: v for k, v in _started_event("evt-aaa").items() if k != "camera_id"}

    with patch(
        "workers.violation_reporter.httpx.AsyncClient",
        lambda *a, **kw: _fake_factory(fake),
    ):
        await worker.report_started_events(camera_id="cam-9", zone_id=None, events=[legacy])

    assert fake.posts[0]["json"]["camera_id"] == "cam-9"


@pytest.mark.asyncio
async def test_finalized_event_from_other_camera_is_not_patched():
    from workers.violation_reporter import ViolationReporter

    worker = ViolationReporter()
    fake = _FakeClient()
    foreign = {**_finalized_event("evt-bbb"), "camera_id": "cam-2"}

    with patch(
        "workers.violation_reporter.httpx.AsyncClient",
        lambda *a, **kw: _fake_factory(fake),
    ):
        await worker.report_finalized_events(
            events=[_finalized_event("evt-aaa"), foreign], camera_id="cam-1",
        )

    assert [p["url"].rsplit("/", 2)[-2] for p in fake.patches] == ["evt-aaa"]
