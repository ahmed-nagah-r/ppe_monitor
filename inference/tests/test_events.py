"""Lifecycle tests for the per-track ViolationEvent flow.

Covers:
- a new track id at violation time opens a new event and is reported via
  ``update_with_results`` so callers can synchronously upload a snapshot
- subsequent frames with the same track id extend the same event instead of
  opening a duplicate
- once ``post_record_min_sec`` elapses the recording window closes (Phase A)
  and the event is returned by ``sweep`` for video upload, but stays in the
  active set so we keep tracking the still-in-view person
- once the track is silent past ``post_record_grace_sec`` the event is dropped
  from the active set and the track id is locked to suppress reopens (Phase B)
- a brand-new track id always opens a separate event
- the hard cap forces both phases for runaway events
- the rolling pre-buffer seeds new events with up to PRE_RECORD_SEC of frames
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import numpy as np
import pytest

from core.compliance import ViolationResult
from core.events import EventManager, FrameRecord


def _frame(
    detected_at: datetime,
    results: list[ViolationResult] | None = None,
    *,
    bgr_shape: tuple[int, int, int] = (4, 4, 3),
    fill: int = 0,
) -> FrameRecord:
    bgr = np.full(bgr_shape, fill, dtype=np.uint8)
    return FrameRecord(detected_at=detected_at, bgr=bgr, results=results or [])


def _violation(track_id: str, missing: list[str], confidence: float = 0.9) -> ViolationResult:
    x_off = 0.0
    if track_id.startswith("trk_"):
        try:
            n = int(track_id.split("_")[1])
            x_off = float(n * 40)
        except ValueError:
            x_off = 0.0
    return ViolationResult(
        person_id=track_id,
        bbox=[x_off, 0.0, 10.0, 10.0],
        ppe_status={ppe: False for ppe in missing},
        violation=True,
        missing_ppe=list(missing),
        confidence=confidence,
    )


def _ok(track_id: str) -> ViolationResult:
    return ViolationResult(
        person_id=track_id,
        bbox=[0.0, 0.0, 10.0, 10.0],
        ppe_status={"helmet": True},
        violation=False,
        missing_ppe=[],
        confidence=0.9,
    )


def _make_manager(**overrides) -> EventManager:
    defaults = dict(
        pre_record_sec=10.0,
        post_record_min_sec=2.0,
        post_record_grace_sec=1.5,
        event_max_duration_sec=300.0,
        rolling_buffer_max_frames=80,
    )
    defaults.update(overrides)
    return EventManager(**defaults)


@pytest.mark.asyncio
async def test_update_returns_opened_events_only_for_new_tracks():
    manager = _make_manager()
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)

    record_a = _frame(t0, [_violation("trk_1", ["helmet"])])
    await manager.record_frame("cam1", record_a)
    opened = await manager.update_with_results("cam1", record_a)
    assert len(opened) == 1
    assert opened[0].track_id == "trk_1"
    assert opened[0].trigger_frame is record_a

    record_b = _frame(t0 + timedelta(seconds=0.5), [_violation("trk_1", ["helmet", "vest"])])
    await manager.record_frame("cam1", record_b)
    opened_again = await manager.update_with_results("cam1", record_b)
    assert len(opened_again) == 1, "progressive missing PPE emits delta on same event"
    assert opened_again[0].pending_delta_ppe == {"vest"}
    assert opened_again[0].reported_missing_ppe == {"helmet", "vest"}
    assert "helmet" not in opened_again[0].pending_delta_ppe
    assert manager.active_event_count("cam1") == 1


@pytest.mark.asyncio
async def test_two_tracks_emit_separate_deltas():
    manager = _make_manager()
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)

    record = _frame(
        t0,
        [
            _violation("trk_1", ["helmet"]),
            _violation("trk_2", ["vest"]),
        ],
    )
    await manager.record_frame("cam1", record)
    opened = await manager.update_with_results("cam1", record)
    assert len(opened) == 2
    deltas = {e.track_id: set(e.pending_delta_ppe) for e in opened}
    assert deltas["trk_1"] == {"helmet"}
    assert deltas["trk_2"] == {"vest"}
    assert opened[0].session_id != opened[1].session_id


@pytest.mark.asyncio
async def test_unchanged_missing_set_emits_no_delta():
    manager = _make_manager()
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)

    seed = _frame(t0, [_violation("trk_1", ["helmet"])])
    await manager.record_frame("cam1", seed)
    await manager.update_with_results("cam1", seed)

    repeat = _frame(t0 + timedelta(seconds=0.2), [_violation("trk_1", ["helmet"])])
    await manager.record_frame("cam1", repeat)
    opened = await manager.update_with_results("cam1", repeat)
    assert opened == []


@pytest.mark.asyncio
async def test_recording_window_closes_after_post_record_min_sec():
    manager = _make_manager(post_record_min_sec=2.0, post_record_grace_sec=10.0)
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)

    seed = _frame(t0, [_violation("trk_1", ["helmet"])])
    await manager.record_frame("cam1", seed)
    await manager.update_with_results("cam1", seed)

    early = await manager.sweep(t0 + timedelta(seconds=1.0))
    assert early == [], "recording window should still be open at t<min"

    ready = await manager.sweep(t0 + timedelta(seconds=2.5))
    assert len(ready) == 1
    assert ready[0].recording_complete is True
    # Track has not been silent long enough to retire — event still active.
    assert manager.active_event_count("cam1") == 1


@pytest.mark.asyncio
async def test_track_silence_retires_event_and_locks_track_id():
    manager = _make_manager(post_record_min_sec=2.0, post_record_grace_sec=1.0)
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)

    seed = _frame(t0, [_violation("trk_1", ["helmet"])])
    await manager.record_frame("cam1", seed)
    await manager.update_with_results("cam1", seed)

    keep = _frame(t0 + timedelta(seconds=2.0), [_violation("trk_1", ["helmet"])])
    await manager.record_frame("cam1", keep)
    await manager.update_with_results("cam1", keep)

    ready = await manager.sweep(t0 + timedelta(seconds=4.0))
    assert any(e.track_id == "trk_1" for e in ready)
    assert manager.active_event_count("cam1") == 0

    # Track id is now locked — a violation result with the same id does NOT
    # spawn a fresh event until the lock cools down.
    replay = _frame(
        t0 + timedelta(seconds=4.1), [_violation("trk_1", ["helmet"])],
    )
    await manager.record_frame("cam1", replay)
    opened = await manager.update_with_results("cam1", replay)
    assert opened == []
    assert manager.active_event_count("cam1") == 0


@pytest.mark.asyncio
async def test_short_event_still_produces_video_via_phase_b_force_close():
    manager = _make_manager(post_record_min_sec=20.0, post_record_grace_sec=0.5)
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)

    seed = _frame(t0, [_violation("trk_1", ["helmet"])])
    await manager.record_frame("cam1", seed)
    await manager.update_with_results("cam1", seed)

    # Track disappears immediately; well below post_record_min_sec.
    ready = await manager.sweep(t0 + timedelta(seconds=1.0))
    assert len(ready) == 1, "Phase B must force-close so short events still get video"
    assert ready[0].recording_complete is True
    assert manager.active_event_count("cam1") == 0


@pytest.mark.asyncio
async def test_new_track_id_opens_a_separate_event():
    manager = _make_manager(post_record_min_sec=1.0, post_record_grace_sec=0.5)
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)

    seed = _frame(t0, [_violation("trk_1", ["helmet"])])
    await manager.record_frame("cam1", seed)
    await manager.update_with_results("cam1", seed)
    await manager.sweep(t0 + timedelta(seconds=3))
    assert manager.active_event_count("cam1") == 0

    later = _frame(t0 + timedelta(seconds=5), [_violation("trk_2", ["helmet"])])
    await manager.record_frame("cam1", later)
    opened = await manager.update_with_results("cam1", later)
    assert len(opened) == 1
    assert opened[0].track_id == "trk_2"
    assert manager.active_event_count("cam1") == 1


@pytest.mark.asyncio
async def test_hard_cap_finalizes_runaway_event():
    manager = _make_manager(
        post_record_min_sec=2.0, post_record_grace_sec=10.0, event_max_duration_sec=5.0,
    )
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)

    seed = _frame(t0, [_violation("trk_1", ["helmet"])])
    await manager.record_frame("cam1", seed)
    await manager.update_with_results("cam1", seed)

    keep_alive = _frame(t0 + timedelta(seconds=4), [_violation("trk_1", ["helmet"])])
    await manager.record_frame("cam1", keep_alive)
    await manager.update_with_results("cam1", keep_alive)

    ready = await manager.sweep(t0 + timedelta(seconds=6))
    assert len(ready) >= 1
    assert ready[0].track_id == "trk_1"
    # Hard cap retires from active too.
    assert manager.active_event_count("cam1") == 0


@pytest.mark.asyncio
async def test_pre_buffer_seeds_event_with_recent_frames():
    manager = _make_manager(rolling_buffer_max_frames=64)
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)

    for i in range(5):
        record = _frame(t0 + timedelta(seconds=i), [_ok("trk_1")])
        await manager.record_frame("cam1", record)
        await manager.update_with_results("cam1", record)
    assert manager.active_event_count("cam1") == 0

    violation_frame = _frame(t0 + timedelta(seconds=5), [_violation("trk_1", ["helmet"])])
    await manager.record_frame("cam1", violation_frame)
    opened = await manager.update_with_results("cam1", violation_frame)
    assert len(opened) == 1
    event = opened[0]
    assert len(event.pre_buffer) >= 5, "pre-buffer should include the last seen frames"
    assert event.trigger_frame is violation_frame


@pytest.mark.asyncio
async def test_record_started_drains_after_recording_started():
    manager = _make_manager()
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)

    record = _frame(t0, [_violation("trk_1", ["helmet"])])
    await manager.record_frame("cam1", record)
    opened = await manager.update_with_results("cam1", record)
    assert manager.drain_started(t0) == [], "started events are gated on record_started"
    manager.record_started(opened, t0)
    drained = manager.drain_started(t0 + timedelta(seconds=1))
    assert len(drained) == 1
    assert drained[0].track_id == "trk_1"


@pytest.mark.asyncio
async def test_drain_finalized_returns_only_after_record_for_delivery():
    manager = _make_manager(post_record_min_sec=1.0, post_record_grace_sec=1.0)
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)

    seed = _frame(t0, [_violation("trk_1", ["helmet"])])
    await manager.record_frame("cam1", seed)
    await manager.update_with_results("cam1", seed)
    ready = await manager.sweep(t0 + timedelta(seconds=5))
    assert len(ready) == 1

    assert manager.drain_finalized(t0 + timedelta(seconds=6)) == []

    manager.record_for_delivery(ready, t0 + timedelta(seconds=6))
    drained = manager.drain_finalized(t0 + timedelta(seconds=10))
    assert len(drained) == 1


@pytest.mark.asyncio
async def test_drain_started_only_returns_requesting_camera_events():
    manager = _make_manager()
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)
    for cam in ("cam1", "cam2"):
        record = _frame(t0, [_violation("trk_1", ["helmet"])])
        await manager.record_frame(cam, record)
        manager.record_started(await manager.update_with_results(cam, record), t0)

    drained_cam1 = manager.drain_started(t0, camera_id="cam1")
    assert [e.camera_id for e in drained_cam1] == ["cam1"]
    assert manager.drain_started(t0, camera_id="cam1") == [], "delta already drained"

    drained_cam2 = manager.drain_started(t0, camera_id="cam2")
    assert [e.camera_id for e in drained_cam2] == ["cam2"], "cam1 drain must not consume cam2"


@pytest.mark.asyncio
async def test_drain_finalized_only_returns_requesting_camera_events():
    manager = _make_manager(post_record_min_sec=1.0, post_record_grace_sec=1.0)
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)
    for cam in ("cam1", "cam2"):
        seed = _frame(t0, [_violation("trk_1", ["helmet"])])
        await manager.record_frame(cam, seed)
        await manager.update_with_results(cam, seed)
    ready = await manager.sweep(t0 + timedelta(seconds=5))
    manager.record_for_delivery(ready, t0 + timedelta(seconds=5))

    assert [e.camera_id for e in manager.drain_finalized(t0, camera_id="cam1")] == ["cam1"]
    assert [e.camera_id for e in manager.drain_finalized(t0, camera_id="cam2")] == ["cam2"]
    assert len(manager.drain_finalized(t0)) == 2


@pytest.mark.asyncio
async def test_sweep_with_camera_id_leaves_other_cameras_untouched():
    manager = _make_manager(post_record_min_sec=1.0, post_record_grace_sec=1.0)
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)
    for cam in ("cam1", "cam2"):
        seed = _frame(t0, [_violation("trk_1", ["helmet"])])
        await manager.record_frame(cam, seed)
        await manager.update_with_results(cam, seed)

    ready = await manager.sweep(t0 + timedelta(seconds=5), camera_id="cam1")

    assert [e.camera_id for e in ready] == ["cam1"]
    assert manager.active_event_count("cam1") == 0
    assert manager.active_event_count("cam2") == 1


@pytest.mark.asyncio
async def test_force_finalize_all_drains_active_events():
    manager = _make_manager()
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)

    record = _frame(t0, [_violation("trk_1", ["helmet"])])
    await manager.record_frame("cam1", record)
    await manager.update_with_results("cam1", record)
    assert manager.active_event_count("cam1") == 1

    finalized = await manager.force_finalize_all(t0 + timedelta(seconds=1))
    assert len(finalized) == 1
    assert finalized[0].recording_complete is True
    assert manager.active_event_count("cam1") == 0


@pytest.mark.asyncio
async def test_cross_camera_suppresses_second_owner_same_fingerprint():
    manager = _make_manager(cross_camera_max_hamming=20)
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)
    zone = "00000000-0000-4000-a001-000000000001"
    bbox = [40.0, 40.0, 32.0, 48.0]
    r1 = ViolationResult(
        person_id="trk_cam1",
        bbox=list(bbox),
        ppe_status={"helmet": False},
        violation=True,
        missing_ppe=["helmet"],
        confidence=0.9,
    )
    r2 = ViolationResult(
        person_id="trk_cam2_other",
        bbox=list(bbox),
        ppe_status={"helmet": False},
        violation=True,
        missing_ppe=["helmet"],
        confidence=0.9,
    )
    bgr = np.full((96, 96, 3), 44, dtype=np.uint8)
    f1 = FrameRecord(t0, bgr=bgr.copy(), results=[r1])
    f2 = FrameRecord(t0, bgr=bgr.copy(), results=[r2])
    await manager.record_frame("camA", f1)
    o1 = await manager.update_with_results("camA", f1, zone_id=zone)
    assert len(o1) == 1
    await manager.record_frame("camB", f2)
    o2 = await manager.update_with_results("camB", f2, zone_id=zone)
    assert o2 == []


@pytest.mark.asyncio
async def test_same_camera_fingerprint_merge_does_not_reopen_event():
    manager = _make_manager(fingerprint_merge_max_hamming=20, fingerprint_merge_min_iou=0.01)
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)
    zone = "00000000-0000-4000-a001-000000000002"
    bbox = [30.0, 30.0, 20.0, 40.0]
    bgr = np.full((80, 80, 3), 77, dtype=np.uint8)
    r1 = ViolationResult(
        person_id="trk_1",
        bbox=list(bbox),
        ppe_status={"helmet": False},
        violation=True,
        missing_ppe=["helmet"],
        confidence=0.9,
    )
    r2 = ViolationResult(
        person_id="trk_99",
        bbox=list(bbox),
        ppe_status={"helmet": False},
        violation=True,
        missing_ppe=["helmet"],
        confidence=0.91,
    )
    f1 = FrameRecord(t0, bgr=bgr.copy(), results=[r1])
    f2 = FrameRecord(t0 + timedelta(milliseconds=200), bgr=bgr.copy(), results=[r2])
    await manager.record_frame("c1", f1)
    o1 = await manager.update_with_results("c1", f1, zone_id=zone)
    assert len(o1) == 1
    await manager.record_frame("c1", f2)
    o2 = await manager.update_with_results("c1", f2, zone_id=zone)
    assert o2 == []
    assert manager.active_event_count("c1") == 1
