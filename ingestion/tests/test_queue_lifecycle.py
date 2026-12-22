"""Redis job lifecycle tests: idle flag parsing, job TTL, and payload cleanup."""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock, MagicMock, patch

import pytest


class _RecordingPipeline:
    """Captures pipeline commands so tests can assert they run in one EXEC."""

    def __init__(self):
        self.commands: list[tuple] = []
        self.execute = AsyncMock(return_value=[])

    def __getattr__(self, name):
        def _record(*args, **kwargs):
            self.commands.append((name, args, kwargs))

        return _record


def _redis_with_pipeline() -> tuple[MagicMock, _RecordingPipeline]:
    pipe = _RecordingPipeline()
    redis = MagicMock()
    redis.pipeline = MagicMock(return_value=pipe)
    return redis, pipe


# --- get_pipeline_idle -------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("raw", "expected"),
    [(b"1", True), (b"0", False), ("1", True), ("0", False), (None, False)],
)
async def test_get_pipeline_idle_parses_redis_value(raw, expected):
    from utils.pipeline_state import get_pipeline_idle

    redis = MagicMock()
    redis.get = AsyncMock(return_value=raw)

    assert await get_pipeline_idle(redis) is expected


# --- publisher ---------------------------------------------------------------


@pytest.mark.asyncio
async def test_enqueue_sets_ttl_on_job_hash_in_same_pipeline():
    from config.settings import settings
    from frame_queue.publisher import FrameQueue

    queue = FrameQueue()
    queue._redis, pipe = _redis_with_pipeline()

    job_id = await queue.enqueue_frame("cam-1", b"\xff\xd8jpeg", "2026-01-01T00:00:00Z", ["helmet"])

    job_key = f"bull:{settings.frame_queue_name}:{job_id}"
    names = [c[0] for c in pipe.commands]
    assert names[:3] == ["hset", "expire", "lpush"]
    assert pipe.commands[1][1] == (job_key, settings.frame_job_ttl_sec)
    assert settings.frame_job_ttl_sec > 0
    pipe.execute.assert_awaited_once()


# --- worker ------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("status", ["completed", "failed"])
async def test_finishing_job_pushes_id_and_deletes_hash(status):
    from config.settings import settings
    from workers.inference_worker import InferenceWorker

    redis, pipe = _redis_with_pipeline()
    worker = InferenceWorker(concurrency=1)
    with patch("workers.inference_worker.frame_queue") as fq:
        fq._redis = redis
        if status == "completed":
            await worker._mark_complete("abc123")
        else:
            await worker._mark_failed("abc123", "boom")

    queue = settings.frame_queue_name
    assert pipe.commands == [
        ("lpush", (f"bull:{queue}:{status}", "abc123"), {}),
        ("delete", (f"bull:{queue}:abc123",), {}),
    ]
    pipe.execute.assert_awaited_once()


@pytest.mark.asyncio
async def test_fetch_job_returns_none_when_hash_expired():
    from workers.inference_worker import InferenceWorker

    worker = InferenceWorker(concurrency=1)
    with patch("workers.inference_worker.frame_queue") as fq:
        fq._redis.hgetall = AsyncMock(return_value={})
        assert await worker._fetch_job("gone") is None


@pytest.mark.asyncio
async def test_worker_loop_skips_expired_job_without_processing():
    from workers.inference_worker import InferenceWorker

    worker = InferenceWorker(concurrency=1)
    worker._running = True
    redis = MagicMock()
    redis.get = AsyncMock(return_value=b"0")

    async def _brpop(*_args, **_kwargs):
        worker._running = False
        return (b"bull:frames:wait", b"expired-id")

    redis.brpop = AsyncMock(side_effect=_brpop)
    redis.hgetall = AsyncMock(return_value={})

    with (
        patch("workers.inference_worker.frame_queue") as fq,
        patch.object(worker, "_process_job", new=AsyncMock()) as process,
    ):
        fq._redis = redis
        await worker._worker_loop(0)

    redis.brpop.assert_awaited_once()
    process.assert_not_awaited()


@pytest.mark.asyncio
async def test_successful_job_is_marked_complete():
    from workers.inference_worker import InferenceWorker

    worker = InferenceWorker(concurrency=1)
    job = {"data": {"camera_id": "cam-1", "frame_b64": "/9g=", "required_ppe": ["helmet"]}}
    redis, pipe = _redis_with_pipeline()
    with (
        patch("workers.inference_worker.frame_queue") as fq,
        patch(
            "workers.inference_worker.post_detect_frame",
            new=AsyncMock(return_value={"started_events": [], "finalized_events": []}),
        ),
        patch.object(worker, "_mark_complete", new=AsyncMock()) as complete,
        patch.object(worker, "_mark_failed", new=AsyncMock()) as failed,
    ):
        fq._redis = redis
        await worker._process_job("job-1", job)

    complete.assert_awaited_once_with("job-1")
    failed.assert_not_awaited()
    names = [(c[0], c[1][0]) for c in pipe.commands]
    assert ("set", "ppe:inference:latency_ms") in names
    assert ("hset", "ppe:inference:latency_ms:camera") in names
    assert ("hincrby", "ppe:ingestion:processed") in names


@pytest.mark.asyncio
async def test_frames_of_one_camera_run_in_order_while_cameras_run_in_parallel():
    import json

    from workers.inference_worker import InferenceWorker

    worker = InferenceWorker(concurrency=3)
    worker._running = True
    jobs = {"f1": "cam-1", "f2": "cam-1", "g1": "cam-2", "f3": "cam-1"}
    pending = list(jobs)
    # The first cam-1 frame is slow to fetch and to process; neither may let f2 overtake it.
    fetch_delay = {"f1": 0.05}
    process_delay = {"f1": 0.1, "f2": 0.01, "g1": 0.01, "f3": 0.01}
    events: list[tuple[str, str]] = []

    async def _brpop(*_args, **_kwargs):
        if not pending:
            await asyncio.sleep(0.2)
            worker._running = False
            return None
        return (b"bull:frames:wait", pending.pop(0).encode())

    async def _hgetall(key: str):
        job_id = key.rsplit(":", 1)[-1]
        await asyncio.sleep(fetch_delay.get(job_id, 0))
        return {b"data": json.dumps({"camera_id": jobs[job_id]}).encode()}

    async def _process(job_id: str, _job: dict):
        events.append(("start", job_id))
        await asyncio.sleep(process_delay[job_id])
        events.append(("end", job_id))

    redis = MagicMock()
    redis.get = AsyncMock(return_value=b"0")
    redis.brpop = AsyncMock(side_effect=_brpop)
    redis.hgetall = AsyncMock(side_effect=_hgetall)

    with (
        patch("workers.inference_worker.frame_queue") as fq,
        patch.object(worker, "_process_job", new=_process),
    ):
        fq._redis = redis
        await asyncio.gather(*(worker._worker_loop(i) for i in range(3)))

    cam1_starts = [job for kind, job in events if kind == "start" and jobs[job] == "cam-1"]
    assert cam1_starts == ["f1", "f2", "f3"]
    for earlier, later in (("f1", "f2"), ("f2", "f3")):
        assert events.index(("end", earlier)) < events.index(("start", later))
    assert events.index(("start", "g1")) < events.index(("end", "f1")), "cam-2 not blocked by cam-1"


def _job_redis(jobs: dict[str, str], order: list[str], worker, enqueued_ms: dict[str, int] | None = None):
    """Redis mock serving ``order`` from the wait list; stops the worker once drained."""
    import json

    pending = list(order)

    async def _brpop(*_args, **_kwargs):
        if not pending:
            await asyncio.sleep(0.2)
            worker._running = False
            return None
        return (b"bull:frames:wait", pending.pop(0).encode())

    async def _hgetall(key: str):
        job_id = key.rsplit(":", 1)[-1]
        raw = {b"data": json.dumps({"camera_id": jobs[job_id]}).encode()}
        if enqueued_ms and job_id in enqueued_ms:
            raw[b"timestamp"] = json.dumps(enqueued_ms[job_id]).encode()
        return raw

    redis, pipe = _redis_with_pipeline()
    redis.get = AsyncMock(return_value=b"0")
    redis.brpop = AsyncMock(side_effect=_brpop)
    redis.hgetall = AsyncMock(side_effect=_hgetall)
    return redis, pipe


@pytest.mark.asyncio
async def test_busy_camera_does_not_block_other_cameras_with_one_worker_per_camera():
    from workers.inference_worker import InferenceWorker

    worker = InferenceWorker(concurrency=2)
    worker._running = True
    jobs = {"f1": "cam-1", "f2": "cam-1", "f3": "cam-1", "g1": "cam-2"}
    process_delay = {"f1": 0.1, "f2": 0.01, "f3": 0.01, "g1": 0.01}
    events: list[tuple[str, str]] = []

    async def _process(job_id: str, _job: dict):
        events.append(("start", job_id))
        await asyncio.sleep(process_delay[job_id])
        events.append(("end", job_id))

    redis, _ = _job_redis(jobs, ["f1", "f2", "f3", "g1"], worker)
    with (
        patch("workers.inference_worker.frame_queue") as fq,
        patch.object(worker, "_process_job", new=_process),
    ):
        fq._redis = redis
        await asyncio.gather(*(worker._worker_loop(i) for i in range(2)))

    cam1_starts = [job for kind, job in events if kind == "start" and jobs[job] == "cam-1"]
    assert cam1_starts == ["f1", "f2", "f3"]
    assert events.index(("start", "g1")) < events.index(("end", "f1")), (
        "the second worker hands cam-1 frames to cam-1's backlog instead of waiting on it"
    )
    assert worker._camera_backlogs == {}


@pytest.mark.asyncio
async def test_stale_frames_are_dropped_but_the_newest_frame_of_a_camera_is_kept(monkeypatch):
    import time

    from config.settings import settings
    from workers.inference_worker import InferenceWorker

    monkeypatch.setattr(settings, "stale_frame_max_age_sec", 2.0)
    worker = InferenceWorker(concurrency=2)
    worker._running = True
    now_ms = int(time.time() * 1000)
    jobs = {"f1": "cam-1", "f2": "cam-1", "f3": "cam-1", "f4": "cam-1", "g1": "cam-2"}
    # f2/f3 wait behind slow f1 and are 5 s old; g1 is old but cam-2's newest frame.
    enqueued_ms = {"f1": now_ms, "f2": now_ms - 5000, "f3": now_ms - 5000, "f4": now_ms, "g1": now_ms - 5000}
    processed: list[str] = []

    async def _process(job_id: str, _job: dict):
        processed.append(job_id)
        await asyncio.sleep(0.1 if job_id == "f1" else 0.01)

    redis, pipe = _job_redis(jobs, ["f1", "f2", "f3", "f4", "g1"], worker, enqueued_ms)
    with (
        patch("workers.inference_worker.frame_queue") as fq,
        patch.object(worker, "_process_job", new=_process),
    ):
        fq._redis = redis
        fq.last_enqueued_ms = lambda camera_id: max(
            ms for job_id, ms in enqueued_ms.items() if jobs[job_id] == camera_id
        )
        await asyncio.gather(*(worker._worker_loop(i) for i in range(2)))

    assert processed == ["f1", "f4", "g1"] or processed == ["f1", "g1", "f4"]
    assert worker._stale_dropped == {"cam-1": 2}
    queue = settings.frame_queue_name
    deleted = [args for name, args, _ in pipe.commands if name == "delete"]
    assert sorted(key for args in deleted for key in args) == [f"bull:{queue}:f2", f"bull:{queue}:f3"]
    increments = [args for name, args, _ in pipe.commands if name == "hincrby"]
    assert sum(n for key, cam, n in increments if key == "ppe:ingestion:stale_dropped") == 2


@pytest.mark.asyncio
async def test_lone_stale_frame_is_processed_when_no_newer_frame_was_queued(monkeypatch):
    import time

    from config.settings import settings
    from workers.inference_worker import InferenceWorker

    monkeypatch.setattr(settings, "stale_frame_max_age_sec", 2.0)
    worker = InferenceWorker(concurrency=1)
    old_job = {"data": {"camera_id": "cam-1"}, "timestamp": int(time.time() * 1000) - 5000}
    with patch("workers.inference_worker.frame_queue") as fq:
        fq.last_enqueued_ms = lambda _camera_id: old_job["timestamp"]
        assert worker._is_stale("cam-1", old_job, newer_queued=False) is False
        fq.last_enqueued_ms = lambda _camera_id: old_job["timestamp"] + 200
        assert worker._is_stale("cam-1", old_job, newer_queued=False) is True

    monkeypatch.setattr(settings, "stale_frame_max_age_sec", 0.0)
    assert worker._is_stale("cam-1", old_job, newer_queued=True) is False, "0 disables the drop"
