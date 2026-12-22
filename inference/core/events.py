"""Per-track violation event lifecycle.

Each unique track id in a camera's frame opens at most one ViolationEvent.
The event lifecycle is two-phase:

* Phase A (recording-complete): once ``post_record_min_sec`` has elapsed since
  the event started, the recording window closes and the event becomes eligible
  for media (video) finalization. The track may still be in view at this point.
* Phase B (track silent): once the track has been silent for
  ``post_record_grace_sec``, the event is removed from the active set and its
  track id enters ``_recent_track_locks`` to suppress immediate reopens.

The EventManager is async-safe via per-camera locks. Callers may freely
``record_frame``, ``update_with_results``, ``sweep``, and ``drain_finalized``
from ``/detect`` request handlers and from a background sweeper task.
"""

from __future__ import annotations

import asyncio
import uuid
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Iterable

import numpy as np

from core.compliance import ViolationResult
from core.identity_fingerprint import (
    compute_person_fingerprint_uint64,
    hamming_uint64,
)


@dataclass
class FrameRecord:
    """A single frame plus the per-frame compliance results."""

    detected_at: datetime
    bgr: np.ndarray
    results: list[ViolationResult]


@dataclass
class ViolationEvent:
    """One in-progress (or just-finalized) violation for a single tracked person."""

    id: str
    camera_id: str
    track_id: str
    started_at: datetime
    last_seen_at: datetime
    active_missing_ppe: set[str] = field(default_factory=set)
    confidence_max: float = 0.0
    pre_buffer: list[FrameRecord] = field(default_factory=list)
    post_buffer: list[FrameRecord] = field(default_factory=list)
    finalized_at: datetime | None = None
    snapshot_url: str | None = None
    video_url: str | None = None
    thumbnail_url: str | None = None
    recording_complete: bool = False
    recording_completed_at: datetime | None = None
    trigger_frame: FrameRecord | None = None
    zone_id: str | None = None
    identity_fingerprint: int = 0
    last_bbox_xywh: tuple[float, float, float, float] = (0.0, 0.0, 0.0, 0.0)
    session_id: str = field(default_factory=lambda: uuid.uuid4().hex)
    reported_missing_ppe: set[str] = field(default_factory=set)
    pending_delta_ppe: set[str] = field(default_factory=set)
    last_drained_delta_ppe: set[str] = field(default_factory=set)

    def missing_sig(self) -> tuple[str, ...]:
        return tuple(sorted(self.active_missing_ppe))

    def all_frames(self) -> list[FrameRecord]:
        return [*self.pre_buffer, *self.post_buffer]

    def to_payload(self) -> dict:
        return {
            "id": self.id,
            "camera_id": self.camera_id,
            "track_id": self.track_id,
            "started_at": self.started_at.isoformat(),
            "ended_at": (self.finalized_at or self.last_seen_at).isoformat(),
            "missing_ppe": sorted(self.active_missing_ppe),
            "confidence": round(float(self.confidence_max), 3),
            "snapshot_url": self.snapshot_url,
            "video_url": self.video_url,
            "thumbnail_url": self.thumbnail_url,
        }


@dataclass
class ZoneViolationSession:
    """Per-person cross-camera anchor: same zone + same missing_ppe may have many sessions (one per person)."""

    missing_sig: tuple[str, ...]
    owner_camera_id: str
    anchor_event_id: str
    last_seen_at: datetime
    fingerprints: list[int] = field(default_factory=list)
    finalized_at: datetime | None = None


class EventManager:
    """Owns per-camera rolling pre-buffers and the active violation events.

    **Concurrency:** async-safe via per-camera ``_locks`` for rolling buffers and active maps,
    plus a **zone-wide** ``_zone_lock`` around ``update_with_results`` so cross-camera
    fingerprint sessions stay consistent when multiple cameras report the same zone.

    **Cross-camera ownership:** ``ZoneViolationSession`` rows in ``_zone_sessions`` record which
    camera *opened* the anchor event for a zone + ``missing_sig``. While that session is open,
    ``_zone_suppresses_new_open`` blocks *other* cameras from opening a duplicate violation for the
    same appearance cluster (Hamming within ``cross_camera_max_hamming``). After finalize, the
    session stays in a **post-finalize suppress** window so rapid track flicker does not create
    duplicate backend rows. Same-camera updates still flow through the normal per-track map.
    """

    def __init__(
        self,
        pre_record_sec: float,
        post_record_min_sec: float,
        post_record_grace_sec: float,
        event_max_duration_sec: float,
        rolling_buffer_max_frames: int,
        finalized_retention_sec: float = 30.0,
        started_retention_sec: float = 30.0,
        max_active_events_per_camera: int = 8,
        cross_camera_max_hamming: int = 14,
        zone_session_idle_sec: float = 120.0,
        zone_post_finalize_suppress_sec: float = 90.0,
        fingerprint_merge_max_hamming: int = 12,
        fingerprint_merge_min_iou: float = 0.12,
    ) -> None:
        self.pre_record_sec = max(1.0, float(pre_record_sec))
        self.post_record_min_sec = max(0.0, float(post_record_min_sec))
        self.post_record_grace_sec = max(0.1, float(post_record_grace_sec))
        self.event_max_duration_sec = max(self.post_record_min_sec, float(event_max_duration_sec))
        self.rolling_buffer_max_frames = max(2, int(rolling_buffer_max_frames))
        self.finalized_retention_sec = max(1.0, float(finalized_retention_sec))
        self.started_retention_sec = max(1.0, float(started_retention_sec))
        self.max_active_events_per_camera = max(1, int(max_active_events_per_camera))
        self.cross_camera_max_hamming = max(0, int(cross_camera_max_hamming))
        self.zone_session_idle_sec = max(5.0, float(zone_session_idle_sec))
        self.zone_post_finalize_suppress_sec = max(1.0, float(zone_post_finalize_suppress_sec))
        self.fingerprint_merge_max_hamming = max(0, int(fingerprint_merge_max_hamming))
        self.fingerprint_merge_min_iou = max(0.0, min(1.0, float(fingerprint_merge_min_iou)))

        self._rolling: dict[str, deque[FrameRecord]] = {}
        self._active: dict[str, dict[str, ViolationEvent]] = {}
        self._finalized: deque[tuple[datetime, ViolationEvent]] = deque()
        self._started: deque[tuple[datetime, ViolationEvent]] = deque()
        self._recent_track_locks: dict[str, dict[str, datetime]] = {}
        self._locks: dict[str, asyncio.Lock] = {}
        self._global_lock = asyncio.Lock()
        self._zone_lock = asyncio.Lock()
        self._zone_sessions: dict[str, list[ZoneViolationSession]] = {}

    async def _lock_for(self, camera_id: str) -> asyncio.Lock:
        async with self._global_lock:
            lock = self._locks.get(camera_id)
            if lock is None:
                lock = asyncio.Lock()
                self._locks[camera_id] = lock
            return lock

    @staticmethod
    def _xywh_iou(a: list[float], b: tuple[float, float, float, float]) -> float:
        ax, ay, aw, ah = (float(v) for v in a)
        bx, by, bw, bh = b
        a_x1, a_y1 = ax - aw / 2.0, ay - ah / 2.0
        a_x2, a_y2 = ax + aw / 2.0, ay + ah / 2.0
        b_x1, b_y1 = bx - bw / 2.0, by - bh / 2.0
        b_x2, b_y2 = bx + bw / 2.0, by + bh / 2.0
        ix1 = max(a_x1, b_x1)
        iy1 = max(a_y1, b_y1)
        ix2 = min(a_x2, b_x2)
        iy2 = min(a_y2, b_y2)
        if ix2 <= ix1 or iy2 <= iy1:
            return 0.0
        inter = (ix2 - ix1) * (iy2 - iy1)
        ua = max(1e-6, (a_x2 - a_x1) * (a_y2 - a_y1))
        ub = max(1e-6, (b_x2 - b_x1) * (b_y2 - b_y1))
        return inter / (ua + ub - inter)

    def _purge_zone_sessions(self, now: datetime) -> None:
        for zone_id, sessions in list(self._zone_sessions.items()):
            kept: list[ZoneViolationSession] = []
            for s in sessions:
                if s.finalized_at is not None:
                    if (now - s.finalized_at).total_seconds() <= self.zone_post_finalize_suppress_sec:
                        kept.append(s)
                else:
                    if (now - s.last_seen_at).total_seconds() <= self.zone_session_idle_sec:
                        kept.append(s)
            if kept:
                self._zone_sessions[zone_id] = kept
            else:
                self._zone_sessions.pop(zone_id, None)

    def _touch_zone_session(self, event: ViolationEvent, now: datetime) -> None:
        if not event.zone_id:
            return
        for s in self._zone_sessions.get(event.zone_id, []):
            if s.anchor_event_id == event.id and s.finalized_at is None:
                s.last_seen_at = now
                self._append_zone_fingerprint(s, event.identity_fingerprint)
                return

    def _append_zone_fingerprint(self, s: ZoneViolationSession, fp: int) -> None:
        if not s.fingerprints:
            s.fingerprints.append(fp)
            return
        if min(hamming_uint64(a, fp) for a in s.fingerprints) <= self.cross_camera_max_hamming:
            return
        s.fingerprints.append(fp)
        cap = 8
        while len(s.fingerprints) > cap:
            s.fingerprints.pop(0)

    def _register_zone_session(self, event: ViolationEvent, now: datetime) -> None:
        if not event.zone_id:
            return
        lst = self._zone_sessions.setdefault(event.zone_id, [])
        lst.append(
            ZoneViolationSession(
                missing_sig=event.missing_sig(),
                owner_camera_id=event.camera_id,
                anchor_event_id=event.id,
                last_seen_at=now,
                fingerprints=[event.identity_fingerprint],
                finalized_at=None,
            )
        )

    def _finalize_zone_session_for_event(self, event: ViolationEvent, now: datetime) -> None:
        if not event.zone_id:
            return
        for s in self._zone_sessions.get(event.zone_id, []):
            if s.anchor_event_id == event.id:
                s.finalized_at = now
                return

    def _zone_suppresses_new_open(
        self,
        *,
        zone_id: str,
        camera_id: str,
        fingerprint: int,
        missing_sig: tuple[str, ...],
        now: datetime,
    ) -> bool:
        """Return True if a *new* open should be blocked for this zone + appearance + violation type.

        **Rules (see also module docstring):**
        - **Active other-camera session:** another camera owns a non-finalized session with
          overlapping fingerprints → suppress (one logical incident across overlapping views).
        - **Post-finalize cooldown:** a finalized session still within
          ``zone_post_finalize_suppress_sec`` with overlapping fingerprints → suppress flicker
          re-opens from a peer camera.
        - **Same owner camera:** never suppress here; the per-track map handles same-stream state.
        """
        for s in self._zone_sessions.get(zone_id, []):
            if not s.fingerprints:
                continue
            if min(hamming_uint64(a, fingerprint) for a in s.fingerprints) > self.cross_camera_max_hamming:
                continue
            if s.finalized_at is None:
                if s.owner_camera_id != camera_id:
                    return True
                if s.missing_sig != missing_sig:
                    continue
                continue
            if (now - s.finalized_at).total_seconds() <= self.zone_post_finalize_suppress_sec:
                return True
        return False

    async def record_frame(self, camera_id: str, record: FrameRecord) -> None:
        """Append a frame to the camera's rolling pre-buffer and to any active event."""
        lock = await self._lock_for(camera_id)
        async with lock:
            buffer = self._rolling.setdefault(
                camera_id, deque(maxlen=self.rolling_buffer_max_frames)
            )
            buffer.append(record)

            for event in self._active.get(camera_id, {}).values():
                # Once the recording window is closed we stop appending so the
                # MP4 stays bounded at exactly pre + post_record_min_sec frames.
                if not event.recording_complete:
                    event.post_buffer.append(record)

    async def update_with_results(
        self,
        camera_id: str,
        record: FrameRecord,
        zone_id: str | None = None,
    ) -> list[ViolationEvent]:
        """Open new events for unseen tracks; merge by appearance; gate by zone session.

        ``zone_id`` enables cross-camera deduplication for the same physical incident.
        """
        async with self._zone_lock:
            self._purge_zone_sessions(record.detected_at)
            lock = await self._lock_for(camera_id)
            async with lock:
                active = self._active.setdefault(camera_id, {})
                rolling = self._rolling.get(camera_id, deque())
                track_locks = self._recent_track_locks.setdefault(camera_id, {})
                self._purge_track_locks(camera_id, record.detected_at)

                opened: list[ViolationEvent] = []
                zid = (zone_id or "").strip() or None

                for result in record.results:
                    if not result.violation or not result.missing_ppe:
                        continue
                    track_id = str(result.person_id)
                    missing_sig = tuple(sorted(result.missing_ppe))
                    fp = compute_person_fingerprint_uint64(record.bgr, list(result.bbox))
                    bbox = [float(x) for x in result.bbox]
                    txy = (bbox[0], bbox[1], bbox[2], bbox[3])

                    event = active.get(track_id)
                    if event is not None:
                        event.last_seen_at = record.detected_at
                        event.active_missing_ppe.update(result.missing_ppe)
                        new_delta = event.active_missing_ppe - event.reported_missing_ppe
                        if new_delta:
                            event.reported_missing_ppe.update(new_delta)
                            event.pending_delta_ppe = set(new_delta)
                            event.trigger_frame = record
                            opened.append(event)
                        event.confidence_max = max(event.confidence_max, float(result.confidence))
                        event.identity_fingerprint = fp
                        event.last_bbox_xywh = txy
                        self._touch_zone_session(event, record.detected_at)
                        continue

                    merged = False
                    for ev in list(active.values()):
                        if ev.missing_sig() != missing_sig:
                            continue
                        if hamming_uint64(ev.identity_fingerprint, fp) > self.fingerprint_merge_max_hamming:
                            continue
                        if self._xywh_iou(bbox, ev.last_bbox_xywh) < self.fingerprint_merge_min_iou:
                            continue
                        old_tid = ev.track_id
                        if old_tid != track_id:
                            active.pop(old_tid, None)
                            ev.track_id = track_id
                            active[track_id] = ev
                        ev.last_seen_at = record.detected_at
                        ev.active_missing_ppe.update(result.missing_ppe)
                        merge_delta = ev.active_missing_ppe - ev.reported_missing_ppe
                        if merge_delta:
                            ev.reported_missing_ppe.update(merge_delta)
                            ev.pending_delta_ppe = set(merge_delta)
                            ev.trigger_frame = record
                            opened.append(ev)
                        ev.confidence_max = max(ev.confidence_max, float(result.confidence))
                        ev.identity_fingerprint = fp
                        ev.last_bbox_xywh = txy
                        self._touch_zone_session(ev, record.detected_at)
                        merged = True
                        break
                    if merged:
                        continue

                    if track_id in track_locks:
                        continue

                    if zid and self._zone_suppresses_new_open(
                        zone_id=zid,
                        camera_id=camera_id,
                        fingerprint=fp,
                        missing_sig=missing_sig,
                        now=record.detected_at,
                    ):
                        continue

                    if len(active) >= self.max_active_events_per_camera:
                        oldest_key = min(active, key=lambda k: active[k].started_at)
                        active.pop(oldest_key, None)

                    event = ViolationEvent(
                        id=uuid.uuid4().hex,
                        camera_id=camera_id,
                        track_id=track_id,
                        started_at=record.detected_at,
                        last_seen_at=record.detected_at,
                        active_missing_ppe=set(result.missing_ppe),
                        reported_missing_ppe=set(),
                        pending_delta_ppe=set(),
                        confidence_max=float(result.confidence),
                        pre_buffer=list(rolling),
                        post_buffer=[record],
                        trigger_frame=record,
                        zone_id=zid,
                        identity_fingerprint=fp,
                        last_bbox_xywh=txy,
                        session_id=str(uuid.uuid4()),
                    )
                    open_delta = event.active_missing_ppe - event.reported_missing_ppe
                    if not open_delta:
                        active[track_id] = event
                        self._register_zone_session(event, record.detected_at)
                        continue
                    event.reported_missing_ppe.update(open_delta)
                    event.pending_delta_ppe = set(open_delta)
                    active[track_id] = event
                    self._register_zone_session(event, record.detected_at)
                    opened.append(event)

                return opened

    def record_started(
        self, events: Iterable[ViolationEvent], now: datetime | None = None
    ) -> None:
        """Make newly-opened events visible to ``drain_started``.

        Only invoke this AFTER the snapshot upload succeeds so an event with no
        snapshot is never emitted to ingestion.
        """
        marker = now or utc_now()
        for event in events:
            self._started.append((marker, event))

    def drain_started(
        self, now: datetime | None = None, camera_id: str | None = None
    ) -> list[ViolationEvent]:
        """Return started events still inside the started-retention window.

        With ``camera_id``, only that camera's events are drained; other cameras'
        pending deltas stay queued for their own next request.
        """
        if now is not None:
            self._prune_started(now)
        out: list[ViolationEvent] = []
        for _, event in self._started:
            if camera_id is not None and event.camera_id != camera_id:
                continue
            if not event.pending_delta_ppe:
                continue
            event.last_drained_delta_ppe = set(event.pending_delta_ppe)
            event.pending_delta_ppe = set()
            out.append(event)
        return out

    def _prune_started(self, now: datetime) -> None:
        while self._started:
            ts, _ = self._started[0]
            if (now - ts).total_seconds() > self.started_retention_sec:
                self._started.popleft()
            else:
                break

    async def sweep(self, now: datetime, camera_id: str | None = None) -> list[ViolationEvent]:
        """Run the two-phase lifecycle for ``camera_id`` (or every camera when ``None``).

        Phase A: any active event whose ``post_record_min_sec`` has elapsed
        becomes ``recording_complete=True`` and is added to the returned list
        for media (video) finalization. The event stays in ``_active`` so we
        keep extending its visible window for "still in view" tracking.

        Phase B: any active event whose track has been silent longer than
        ``post_record_grace_sec`` is removed from the active set. Its track id
        enters ``_recent_track_locks`` to suppress immediate reopens.

        A hard cap (``event_max_duration_sec``) forces both transitions for an
        event whose track never goes silent.
        """
        ready_for_video: list[ViolationEvent] = []
        cameras = list(self._active.keys()) if camera_id is None else [camera_id]

        for camera_id in cameras:
            async with self._zone_lock:
                lock = await self._lock_for(camera_id)
                async with lock:
                    self._purge_zone_sessions(now)
                    self._purge_track_locks(camera_id, now)
                    active = self._active.get(camera_id, {})
                    if not active:
                        continue
                    track_locks = self._recent_track_locks.setdefault(camera_id, {})

                    for track_id in list(active.keys()):
                        event = active[track_id]
                        elapsed_total = (now - event.started_at).total_seconds()
                        elapsed_silent = (now - event.last_seen_at).total_seconds()
                        min_done = elapsed_total >= self.post_record_min_sec
                        grace_done = elapsed_silent >= self.post_record_grace_sec
                        hard_cap = elapsed_total >= self.event_max_duration_sec

                        # Phase A — recording window closed (post_record_min_sec
                        # elapsed). The event stays in _active for "still in view"
                        # tracking; only the recording buffer freezes here.
                        if (min_done or hard_cap) and not event.recording_complete:
                            event.recording_complete = True
                            event.recording_completed_at = now
                            ready_for_video.append(event)

                        # Phase B — track silent past grace, retire from _active.
                        # If Phase A never fired (very short event), force-close
                        # the recording so we still produce a video clip — the
                        # alternative is "no video for short violations" which
                        # contradicts the deferred-evidence guarantee.
                        if grace_done or hard_cap:
                            if not event.recording_complete:
                                event.recording_complete = True
                                event.recording_completed_at = now
                                ready_for_video.append(event)
                            event.finalized_at = now
                            active.pop(track_id, None)
                            self._finalize_zone_session_for_event(event, now)
                            # Lock the track id for slightly longer than the
                            # grace window so a tracker reassignment of the same
                            # numeric id doesn't immediately spawn a duplicate.
                            track_locks[track_id] = now

        self._prune_finalized(now)
        return ready_for_video

    async def force_finalize_all(self, now: datetime) -> list[ViolationEvent]:
        """Finalize every active event regardless of timing (used on shutdown)."""
        out: list[ViolationEvent] = []
        cameras = list(self._active.keys())
        for camera_id in cameras:
            async with self._zone_lock:
                lock = await self._lock_for(camera_id)
                async with lock:
                    active = self._active.get(camera_id, {})
                    for track_id in list(active.keys()):
                        event = active.pop(track_id)
                        event.finalized_at = now
                        if not event.recording_complete:
                            event.recording_complete = True
                            event.recording_completed_at = now
                        self._finalize_zone_session_for_event(event, now)
                        out.append(event)
        return out

    def record_for_delivery(
        self, events: Iterable[ViolationEvent], now: datetime | None = None
    ) -> None:
        """Make finalized events visible to ``drain_finalized``."""
        marker = now or utc_now()
        for event in events:
            self._finalized.append((marker, event))

    def _prune_finalized(self, now: datetime) -> None:
        while self._finalized:
            ts, _ = self._finalized[0]
            if (now - ts).total_seconds() > self.finalized_retention_sec:
                self._finalized.popleft()
            else:
                break

    def drain_finalized(
        self, now: datetime | None = None, camera_id: str | None = None
    ) -> list[ViolationEvent]:
        """Return finalized events still inside the retention window (optionally one camera's)."""
        if now is not None:
            self._prune_finalized(now)
        return [
            event
            for _, event in self._finalized
            if camera_id is None or event.camera_id == camera_id
        ]

    def active_event_count(self, camera_id: str | None = None) -> int:
        if camera_id is not None:
            return len(self._active.get(camera_id, {}))
        return sum(len(events) for events in self._active.values())

    def _purge_track_locks(self, camera_id: str, now: datetime) -> None:
        locks = self._recent_track_locks.get(camera_id)
        if not locks:
            return
        cutoff = self.post_record_grace_sec
        expired = [
            track_id
            for track_id, locked_at in locks.items()
            if (now - locked_at).total_seconds() > cutoff
        ]
        for track_id in expired:
            locks.pop(track_id, None)

    def reset(self) -> None:
        """Drop all in-memory state. Tests use this between cases."""
        self._rolling.clear()
        self._active.clear()
        self._finalized.clear()
        self._started.clear()
        self._recent_track_locks.clear()
        self._locks.clear()
        self._zone_sessions.clear()


def utc_now() -> datetime:
    return datetime.now(timezone.utc)
