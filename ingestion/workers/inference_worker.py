"""Inference consumer worker.

Dequeues frame jobs from Redis and POSTs them to the inference service. The
inference service tracks each tracked person as a ViolationEvent with a
two-phase lifecycle:

* started_events  → POSTed to ``/api/violations`` immediately so the dashboard
                    sees the row + snapshot in real time.
* finalized_events → PATCHed to ``/api/violations/by-event/:event_id/media``
                     once the video clip is ready (a few seconds later).

Both phases are deduplicated by the inference-issued ``event_id`` so the same
row is created exactly once and updated exactly once with media URLs.
"""

import asyncio
import base64
import json
import math
import time
from collections import deque
from datetime import datetime, timezone

from config.settings import settings
from frame_queue.publisher import frame_queue
from utils.logger import get_logger
from utils.pipeline_state import (
    CAMERA_LATENCY_KEY,
    FRAME_LAG_KEY,
    INFERENCE_LATENCY_KEY,
    PROCESSED_FRAMES_KEY,
    STALE_DROPPED_KEY,
    get_pipeline_idle,
)
from workers.inference_client import post_detect_frame
from workers.violation_reporter import ViolationReporter

log = get_logger("ingestion.worker")

STALE_DROP_LOG_INTERVAL_SEC = 10.0


def _ewma(previous: float | None, sample: float) -> float:
    return sample if previous is None else (previous * 0.8) + (sample * 0.2)


class InferenceWorker:
    """Polls Redis for frame jobs and dispatches to inference service.

    Runs N concurrent workers (default: 4) to handle burst load. Different
    cameras are processed in parallel; one camera's frames are processed
    one at a time, in queue order (tracker and event state depend on it).

    The worker that starts a camera's frame owns that camera until its backlog
    is empty. Other workers hand later frames of a busy camera to that backlog
    and keep dequeuing, so a slow camera never blocks the others. Frames older
    than STALE_FRAME_MAX_AGE_SEC are dropped whenever a newer frame of the same
    camera is queued.
    """

    def __init__(self, concurrency: int):
        self.concurrency = max(1, concurrency)
        self._running = False
        self._tasks: list[asyncio.Task] = []
        self._reporter = ViolationReporter()
        self._latency_ewma_ms: float | None = None
        self._camera_latency_ewma_ms: dict[str, float] = {}
        self._dequeue_lock = asyncio.Lock()
        self._camera_backlogs: dict[str, deque[tuple[str, dict]]] = {}
        self._stale_dropped: dict[str, int] = {}
        self._stale_logged_at: dict[str, float] = {}

    async def start(self) -> None:
        self._running = True
        for i in range(self.concurrency):
            task = asyncio.create_task(self._worker_loop(i), name=f"inference-worker-{i}")
            self._tasks.append(task)
        log.info("%s inference worker(s) started", self.concurrency)

    async def stop(self) -> None:
        self._running = False
        for t in self._tasks:
            t.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks.clear()

    async def _worker_loop(self, worker_id: int) -> None:
        queue = settings.frame_queue_name

        while self._running:
            try:
                if await get_pipeline_idle(frame_queue._redis):
                    await asyncio.sleep(settings.worker_idle_poll_sec)
                    continue

                job = await self._dequeue_job(queue)
                if job is None:
                    continue

                # No await between the pop and the backlog hand-off, so
                # same-camera jobs run in pop order.
                camera_id = self._camera_id(job[1])
                backlog = self._camera_backlogs.get(camera_id)
                if backlog is not None:
                    backlog.append(job)
                    await self._drop_stale(camera_id, self._prune_backlog(camera_id, backlog))
                    continue
                self._camera_backlogs[camera_id] = deque([job])
                await self._drain_camera(camera_id)

            except asyncio.CancelledError:
                break
            except Exception as e:
                log.warning("worker-%s unexpected error: %s", worker_id, e)
                await asyncio.sleep(settings.worker_error_sleep_sec)

    async def _dequeue_job(self, queue: str) -> tuple[str, dict] | None:
        """Pop and load the next job; serialized so pop order is preserved per camera."""
        async with self._dequeue_lock:
            result = await frame_queue._redis.brpop(
                f"bull:{queue}:wait", timeout=settings.redis_brpop_timeout_sec
            )
            if result is None:
                return None

            _, job_id_bytes = result
            job_id = job_id_bytes.decode()

            job_data = await self._fetch_job(job_id)
            if job_data is None:
                return None
            return job_id, job_data

    @staticmethod
    def _camera_id(job: dict) -> str:
        return str(job.get("data", {}).get("camera_id", "unknown"))

    async def _drain_camera(self, camera_id: str) -> None:
        """Process the camera's backlog in order until it is empty, then release ownership."""
        backlog = self._camera_backlogs[camera_id]
        try:
            while backlog:
                job_id, job = backlog.popleft()
                if self._is_stale(camera_id, job, newer_queued=bool(backlog)):
                    await self._drop_stale(camera_id, [job_id])
                    continue
                try:
                    await self._process_job(job_id, job)
                except Exception as e:
                    log.warning("job %s processing error: %s", job_id[:8], e)
        finally:
            del self._camera_backlogs[camera_id]

    def _prune_backlog(self, camera_id: str, backlog: deque[tuple[str, dict]]) -> list[str]:
        """Drop stale or overflowing frames from the head; the newest frame always stays."""
        dropped: list[str] = []
        while len(backlog) > 1 and (
            len(backlog) > settings.max_frame_queue_depth
            or self._is_stale(camera_id, backlog[0][1], newer_queued=True)
        ):
            dropped.append(backlog.popleft()[0])
        return dropped

    @staticmethod
    def _is_stale(camera_id: str, job: dict, *, newer_queued: bool) -> bool:
        max_age_ms = settings.stale_frame_max_age_sec * 1000.0
        enqueued_ms = job.get("timestamp")
        if max_age_ms <= 0 or not isinstance(enqueued_ms, (int, float)):
            return False
        if time.time() * 1000.0 - enqueued_ms <= max_age_ms:
            return False
        if newer_queued:
            return True
        latest_ms = frame_queue.last_enqueued_ms(camera_id)
        return isinstance(latest_ms, (int, float)) and latest_ms > enqueued_ms

    async def _drop_stale(self, camera_id: str, job_ids: list[str]) -> None:
        if not job_ids:
            return
        queue = settings.frame_queue_name
        pipe = frame_queue._redis.pipeline()
        pipe.delete(*(f"bull:{queue}:{job_id}" for job_id in job_ids))
        pipe.hincrby(STALE_DROPPED_KEY, camera_id, len(job_ids))
        await pipe.execute()

        total = self._stale_dropped.get(camera_id, 0) + len(job_ids)
        self._stale_dropped[camera_id] = total
        now = time.monotonic()
        if now - self._stale_logged_at.get(camera_id, -math.inf) >= STALE_DROP_LOG_INTERVAL_SEC:
            self._stale_logged_at[camera_id] = now
            log.info(
                "camera %s: dropped %d stale frame(s) older than %.1fs (%d since start)",
                camera_id,
                len(job_ids),
                settings.stale_frame_max_age_sec,
                total,
            )

    async def _fetch_job(self, job_id: str) -> dict | None:
        queue = settings.frame_queue_name
        job_key = f"bull:{queue}:{job_id}"
        raw = await frame_queue._redis.hgetall(job_key)
        if not raw:
            log.debug("job %s payload missing (expired before dequeue), skipping", job_id[:8])
            return None
        return {k.decode(): json.loads(v.decode()) for k, v in raw.items()}

    async def _process_job(self, job_id: str, job: dict) -> None:
        data = job.get("data", {})
        camera_id = data.get("camera_id", "unknown")
        timestamp = data.get("timestamp", datetime.now(timezone.utc).isoformat())
        required_ppe = data.get("required_ppe", ["helmet", "vest"])
        detection_confidence = data.get("detection_confidence")
        zone_id = data.get("zone_id")
        frame_b64 = data.get("frame_b64", "")

        if not frame_b64:
            log.debug("job %s has no frame data, skipping", job_id[:8])
            return

        jpeg_bytes = base64.b64decode(frame_b64)

        start = time.monotonic()
        try:
            result = await post_detect_frame(
                jpeg_bytes,
                camera_id=camera_id,
                timestamp=timestamp,
                required_ppe=required_ppe,
                detection_confidence=detection_confidence,
                zone_id=zone_id,
            )
        except Exception as e:
            log.warning("inference call failed for job %s: %s", job_id[:8], e)
            await self._record_latency(job_id, job, start, succeeded=False)
            await self._mark_failed(job_id, str(e))
            return

        await self._record_latency(job_id, job, start, succeeded=True)
        await self._mark_complete(job_id)

        started_events = result.get("started_events", []) or []
        if started_events:
            await self._reporter.report_started_events(
                camera_id=camera_id,
                zone_id=zone_id,
                events=started_events,
            )

        finalized_events = result.get("finalized_events", []) or []
        if finalized_events:
            await self._reporter.report_finalized_events(finalized_events, camera_id=camera_id)

    async def _record_latency(
        self, job_id: str, job: dict, start: float, *, succeeded: bool
    ) -> None:
        """Publish inference latency (global and per camera) and, on success, frame lag."""
        camera_id = self._camera_id(job)
        elapsed_ms = (time.monotonic() - start) * 1000.0
        self._latency_ewma_ms = _ewma(self._latency_ewma_ms, elapsed_ms)
        camera_ewma_ms = _ewma(self._camera_latency_ewma_ms.get(camera_id), elapsed_ms)
        self._camera_latency_ewma_ms[camera_id] = camera_ewma_ms

        pipe = frame_queue._redis.pipeline()
        pipe.set(INFERENCE_LATENCY_KEY, f"{self._latency_ewma_ms:.2f}")
        pipe.hset(CAMERA_LATENCY_KEY, camera_id, f"{camera_ewma_ms:.2f}")
        enqueued_ms = job.get("timestamp")
        if succeeded:
            pipe.hincrby(PROCESSED_FRAMES_KEY, camera_id, 1)
            if isinstance(enqueued_ms, (int, float)):
                pipe.hset(FRAME_LAG_KEY, camera_id, f"{time.time() * 1000.0 - enqueued_ms:.0f}")
        await pipe.execute()
        log.debug(
            "job %s inference latency=%.1fms ewma=%.1fms camera_ewma=%.1fms",
            job_id[:8],
            elapsed_ms,
            self._latency_ewma_ms,
            camera_ewma_ms,
        )

    async def _mark_complete(self, job_id: str) -> None:
        await self._finish_job(job_id, "completed")

    async def _mark_failed(self, job_id: str, reason: str) -> None:
        log.debug("job %s failed: %s", job_id[:8], reason)
        await self._finish_job(job_id, "failed")

    async def _finish_job(self, job_id: str, status_list: str) -> None:
        """Record the job id and drop its payload hash (lists are LTRIMmed on enqueue)."""
        queue = settings.frame_queue_name
        pipe = frame_queue._redis.pipeline()
        pipe.lpush(f"bull:{queue}:{status_list}", job_id)
        pipe.delete(f"bull:{queue}:{job_id}")
        await pipe.execute()
