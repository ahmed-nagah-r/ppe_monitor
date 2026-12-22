"""RTSP reader robustness: process cleanup, supervised restarts, stall watchdog, URL masking."""

from __future__ import annotations

import asyncio
import logging

import pytest

SECRET_URL = "rtsp://admin:s3cret@10.0.0.1:554/Streaming/Channels/101"
FRAME_W, FRAME_H = 4, 2


class FakeProcess:
    """Minimal stand-in for ``asyncio.subprocess.Process`` driven by the test."""

    def __init__(self, returncode: int | None = None, pid: int = 4242):
        self.pid = pid
        self.returncode = returncode
        self.stdout = asyncio.StreamReader()
        self.stderr = asyncio.StreamReader()
        self.terminate_calls = 0
        self.kill_calls = 0
        self._exited = asyncio.Event()
        if returncode is not None:
            self._finish(returncode)

    def _finish(self, code: int) -> None:
        self.returncode = code
        self.stdout.feed_eof()
        self.stderr.feed_eof()
        self._exited.set()

    def terminate(self) -> None:
        self.terminate_calls += 1
        if self.returncode is not None:
            raise ProcessLookupError()
        self._finish(-15)

    def kill(self) -> None:
        self.kill_calls += 1
        if self.returncode is not None:
            raise ProcessLookupError()
        self._finish(-9)

    async def wait(self) -> int:
        await self._exited.wait()
        return self.returncode


class _Recorder:
    def __init__(self):
        self.health: list[tuple[str, str | None]] = []
        self.frames: list[tuple[int, ...]] = []

    async def on_health(self, status: str, error: str | None) -> None:
        self.health.append((status, error))

    async def on_frame(self, frame, _ts: str) -> None:
        self.frames.append(frame.shape)


@pytest.fixture
def rtsp(monkeypatch):
    from streams import rtsp_reader

    monkeypatch.setattr(rtsp_reader.settings, "rtsp_reconnect_delay", 5)
    monkeypatch.setattr(rtsp_reader.settings, "rtsp_reconnect_max_delay_sec", 30)
    monkeypatch.setattr(rtsp_reader.settings, "rtsp_frame_timeout_sec", 5.0)
    monkeypatch.setattr(rtsp_reader.settings, "rtsp_stall_timeout_sec", 5.0)
    monkeypatch.setattr(rtsp_reader.settings, "stream_graceful_shutdown_timeout_sec", 1)
    monkeypatch.setattr(rtsp_reader.random, "uniform", lambda _a, _b: 1.0)

    async def _probe(_url, _timeout=None):
        return rtsp_reader.StreamInfo(width=FRAME_W, height=FRAME_H, fps=25.0)

    monkeypatch.setattr(rtsp_reader, "probe_stream_info", _probe)
    return rtsp_reader


@pytest.fixture
def sleeps(monkeypatch, rtsp):
    recorded: list[float] = []
    real_sleep = asyncio.sleep

    async def _fast_sleep(delay, *args, **kwargs):
        recorded.append(delay)
        await real_sleep(0)

    monkeypatch.setattr(rtsp.asyncio, "sleep", _fast_sleep)
    return recorded


@pytest.fixture
def rtsp_logs(caplog):
    logger = logging.getLogger("ingestion.rtsp")
    logger.addHandler(caplog.handler)
    caplog.set_level(logging.DEBUG, logger="ingestion.rtsp")
    yield caplog
    logger.removeHandler(caplog.handler)


def _make_reader(rtsp, recorder: _Recorder, fps: int | None = 2):
    return rtsp.RTSPReader(
        camera_id="cam-1",
        rtsp_url=SECRET_URL,
        fps=fps,
        on_frame=recorder.on_frame,
        on_health=recorder.on_health,
    )


# --- cleanup on an already-dead ffmpeg -----------------------------------------


@pytest.mark.asyncio
async def test_terminate_process_on_already_exited_process_does_not_raise(rtsp):
    proc = FakeProcess(returncode=1)

    assert await rtsp.terminate_process(proc, grace_sec=0.1) == 1
    assert proc.terminate_calls == 0
    assert proc.kill_calls == 0


@pytest.mark.asyncio
async def test_terminate_process_tolerates_process_lookup_error_race(rtsp):
    """Exited but not yet reaped: terminate raises ProcessLookupError, wait still reaps."""
    proc = FakeProcess()

    def _racing_terminate():
        proc._finish(0)
        raise ProcessLookupError()

    proc.terminate = _racing_terminate
    assert await rtsp.terminate_process(proc, grace_sec=0.1) == 0


@pytest.mark.asyncio
async def test_session_survives_ffmpeg_exit_and_logs_masked_stderr(rtsp, monkeypatch, rtsp_logs):
    recorder = _Recorder()
    reader = _make_reader(rtsp, recorder)
    reader._running = True
    proc = FakeProcess()
    proc.stdout.feed_data(b"\x00" * (FRAME_W * FRAME_H * 3))
    proc.stderr.feed_data(f"{SECRET_URL}: Connection reset by peer\n".encode())
    proc._finish(1)

    async def _exec(*_cmd, **_kwargs):
        return proc

    monkeypatch.setattr(rtsp.asyncio, "create_subprocess_exec", _exec)
    await reader._stream_once()

    assert recorder.frames == [(FRAME_H, FRAME_W, 3)]
    assert recorder.health == [("connected", None), ("disconnected", "stream ended")]
    assert reader._proc is None
    text = rtsp_logs.text
    assert "code=1" in text
    assert "rtsp://***@10.0.0.1:554/Streaming/Channels/101" in text
    assert "Connection reset by peer" in text
    assert "s3cret" not in text and "admin" not in text


# --- supervisor -----------------------------------------------------------------


@pytest.mark.asyncio
async def test_supervisor_restarts_after_exit_and_raise_with_backoff(rtsp, sleeps):
    recorder = _Recorder()
    reader = _make_reader(rtsp, recorder)
    calls = 0

    async def _session():
        nonlocal calls
        calls += 1
        if calls == 1:
            raise RuntimeError(f"boom opening {SECRET_URL}")
        if calls == 3:
            reader._running = False

    reader._stream_once = _session
    await reader.start()
    await asyncio.wait_for(reader._task, timeout=1.0)

    assert calls == 3
    assert sleeps == [5.0, 10.0]
    assert reader.restart_count == 2
    unreachable = [err for status, err in recorder.health if status == "unreachable"]
    assert unreachable and "s3cret" not in unreachable[0] and "***@10.0.0.1" in unreachable[0]
    assert recorder.health[-1] == ("disconnected", "Reader stopped")


@pytest.mark.asyncio
async def test_backoff_resets_after_stable_session(rtsp, monkeypatch):
    recorder = _Recorder()
    reader = _make_reader(rtsp, recorder)
    reader._running = True
    reader._reconnect_attempt = 4
    monkeypatch.setattr(rtsp.settings, "rtsp_stable_reset_sec", 0.0)
    proc = FakeProcess()
    proc.stdout.feed_data(b"\x00" * (FRAME_W * FRAME_H * 3) * 2)
    proc.stdout.feed_eof()

    async def _exec(*_cmd, **_kwargs):
        return proc

    monkeypatch.setattr(rtsp.asyncio, "create_subprocess_exec", _exec)
    await reader._stream_once()

    assert len(recorder.frames) == 2
    assert reader._reconnect_attempt == 0
    assert reader._backoff_seconds() == 5.0


# --- stall watchdog ---------------------------------------------------------------


@pytest.mark.asyncio
async def test_stall_watchdog_kills_ffmpeg_and_restarts(rtsp, monkeypatch, sleeps):
    recorder = _Recorder()
    reader = _make_reader(rtsp, recorder)
    monkeypatch.setattr(rtsp.settings, "rtsp_stall_timeout_sec", 0.05)
    spawned: list[FakeProcess] = []

    async def _exec(*_cmd, **_kwargs):
        proc = FakeProcess(pid=100 + len(spawned))
        if not spawned:
            proc.stdout.feed_data(b"\x00" * (FRAME_W * FRAME_H * 3))
        else:
            reader._running = False
        spawned.append(proc)
        return proc

    monkeypatch.setattr(rtsp.asyncio, "create_subprocess_exec", _exec)
    await reader.start()
    await asyncio.wait_for(reader._task, timeout=2.0)

    assert len(spawned) == 2
    assert spawned[0].terminate_calls == 1 and spawned[0].returncode == -15
    stall = [err for status, err in recorder.health if status == "disconnected" and err and "stall" in err]
    assert stall
    assert sleeps == [5.0]


# --- deliberate stop ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_deliberate_stop_does_not_restart_and_reaps_ffmpeg(rtsp, monkeypatch, sleeps):
    recorder = _Recorder()
    reader = _make_reader(rtsp, recorder)
    spawned: list[FakeProcess] = []
    streaming = asyncio.Event()

    async def _exec(*_cmd, **_kwargs):
        proc = FakeProcess()
        spawned.append(proc)
        streaming.set()
        return proc

    monkeypatch.setattr(rtsp.asyncio, "create_subprocess_exec", _exec)
    await reader.start()
    await asyncio.wait_for(streaming.wait(), timeout=1.0)
    await reader.stop()

    assert len(spawned) == 1
    assert spawned[0].terminate_calls == 1
    assert spawned[0].returncode is not None
    assert reader.restart_count == 0
    assert not reader.is_alive
    assert sleeps == []
    assert recorder.health[-1] == ("disconnected", "Reader stopped")


# --- ffmpeg command and output geometry -------------------------------------------------


def test_ffmpeg_cmd_has_fps_filter_aspect_scale_tcp_and_timeout(rtsp, monkeypatch):
    monkeypatch.setattr(rtsp.settings, "rtsp_socket_timeout_sec", 10.0)
    cmd = rtsp.build_ffmpeg_cmd(SECRET_URL, 2, 960, 1088)

    assert cmd[cmd.index("-vf") + 1] == "fps=2,scale=960:1088"
    assert cmd[cmd.index("-rtsp_transport") + 1] == "tcp"
    assert cmd[cmd.index("-timeout") + 1] == "10000000"
    assert cmd[cmd.index("-i") + 1] == SECRET_URL
    assert cmd[cmd.index("-pix_fmt") + 1] == "bgr24"


@pytest.mark.parametrize(
    ("src", "sar", "expected"),
    [
        ((960, 1088), 1.0, (960, 1088)),
        ((1920, 1080), 1.0, (1280, 720)),
        ((2560, 1440), 1.0, (1280, 720)),
        ((1080, 1920), 1.0, (720, 1280)),
        ((1001, 2001), 1.0, (640, 1280)),
        ((640, 363), 1.0, (640, 364)),
        ((960, 1088), 2.0, (1280, 726)),
    ],
)
def test_compute_output_size_preserves_aspect_with_even_dims(rtsp, src, sar, expected):
    width, height = rtsp.compute_output_size(src[0], src[1], 1280, sar)

    assert (width, height) == expected
    assert width % 2 == 0 and height % 2 == 0
    assert max(width, height) <= 1280 or max(src) <= 1280


def test_output_fps_honours_requested_and_native_cap(rtsp, monkeypatch):
    recorder = _Recorder()
    monkeypatch.setattr(rtsp.settings, "adaptive_throttle_max_fps", 12)
    native = rtsp.StreamInfo(width=FRAME_W, height=FRAME_H, fps=25.0)

    assert _make_reader(rtsp, recorder, fps=2)._output_fps(native) == 2
    assert _make_reader(rtsp, recorder, fps=None)._output_fps(native) == 12
    slow = rtsp.StreamInfo(width=FRAME_W, height=FRAME_H, fps=1.0)
    assert _make_reader(rtsp, recorder, fps=5)._output_fps(slow) == 1


def test_manager_reader_fps_uses_inference_fps_capped_by_throttle(monkeypatch):
    from config.models import Camera
    from workers.stream_manager import StreamManager
    from workers import stream_manager

    monkeypatch.setattr(stream_manager.settings, "adaptive_throttle_max_fps", 4)
    cam = Camera(id="c", name="c", rtsp_url=SECRET_URL, inference_fps=2)
    assert StreamManager._reader_fps(cam) == 2
    assert StreamManager._reader_fps(cam.model_copy(update={"inference_fps": 10})) == 4
    assert StreamManager._reader_fps(cam.model_copy(update={"inference_fps": 0})) == 1


# --- URL masking ---------------------------------------------------------------------


@pytest.mark.parametrize(
    ("url", "expected"),
    [
        (SECRET_URL, "rtsp://***@10.0.0.1:554/Streaming/Channels/101"),
        ("rtsp://user:p@ss@cam.local:8554/live?token=abc", "rtsp://***@cam.local:8554/live"),
        ("rtsp://10.0.0.2/stream", "rtsp://10.0.0.2/stream"),
    ],
)
def test_mask_rtsp_url_hides_credentials_and_query(rtsp, url, expected):
    assert rtsp.mask_rtsp_url(url) == expected


def test_redact_secrets_scrubs_url_and_foreign_credentials(rtsp):
    text = f"[rtsp @ 0x1] {SECRET_URL}: 401 Unauthorized; retry rtsp://other:pw@1.2.3.4/x"
    redacted = rtsp.redact_secrets(text, SECRET_URL)

    assert "s3cret" not in redacted and "admin" not in redacted and "pw@" not in redacted
    assert "rtsp://***@10.0.0.1:554/Streaming/Channels/101" in redacted
    assert "rtsp://***@1.2.3.4/x" in redacted


# --- stream manager supervision ---------------------------------------------------------


class _FakeSource:
    def __init__(self, alive: bool = True):
        self.alive = alive
        self.started = 0
        self.stopped = 0

    @property
    def is_alive(self) -> bool:
        return self.alive

    async def start(self) -> None:
        self.started += 1

    async def stop(self) -> None:
        self.stopped += 1
        self.alive = False


def _manager_with(cameras, created):
    from unittest.mock import AsyncMock, MagicMock

    from workers.stream_manager import StreamManager

    def factory(**kwargs):
        source = _FakeSource()
        created.append((kwargs, source))
        return source

    manager = StreamManager(rtsp_reader_factory=factory)
    manager._fetch_cameras = AsyncMock(side_effect=lambda: list(cameras))
    manager._update_pipeline_idle = AsyncMock()
    manager._schedule_connection_report = MagicMock()
    return manager


@pytest.mark.asyncio
async def test_manager_restarts_dead_reader_but_not_removed_camera():
    from config.models import Camera

    cam_a = Camera(id="cam-a", name="A", rtsp_url=SECRET_URL, inference_fps=2)
    cam_b = Camera(id="cam-b", name="B", rtsp_url="rtsp://10.0.0.2/s", inference_fps=5)
    cameras = [cam_a, cam_b]
    created: list = []
    manager = _manager_with(cameras, created)

    await manager._sync_rtsp_cameras()
    assert [kw["fps"] for kw, _ in created] == [2, 5]
    first_a, first_b = created[0][1], created[1][1]

    first_a.alive = False
    await manager._sync_rtsp_cameras()
    assert len(created) == 3
    assert created[2][0]["camera_id"] == "cam-a"
    assert first_a.stopped == 1
    assert first_b.stopped == 0 and manager._sources["cam-b"] is first_b

    cameras.remove(cam_b)
    await manager._sync_rtsp_cameras()
    assert first_b.stopped == 1
    assert "cam-b" not in manager._sources
    assert len(created) == 3


@pytest.mark.asyncio
async def test_manager_restarts_reader_when_inference_fps_changes():
    from config.models import Camera

    cameras = [Camera(id="cam-a", name="A", rtsp_url=SECRET_URL, inference_fps=2)]
    created: list = []
    manager = _manager_with(cameras, created)

    await manager._sync_rtsp_cameras()
    cameras[0] = cameras[0].model_copy(update={"inference_fps": 4})
    await manager._sync_rtsp_cameras()

    assert [kw["fps"] for kw, _ in created] == [2, 4]
    assert created[0][1].stopped == 1


# --- adaptive throttle ------------------------------------------------------------------


def _admitted_fps(manager, camera_id: str, source_fps: float, target_fps: float, seconds: float = 10.0) -> float:
    interval = 1.0 / source_fps
    jitter = (0.01, -0.012, 0.004, -0.006)
    admitted = 0
    for i in range(int(seconds * source_fps)):
        now = 100.0 + i * interval + jitter[i % len(jitter)]
        admitted += manager._take_frame_slot(camera_id, now, target_fps)
    return admitted / seconds


def test_throttle_admits_target_fps_without_rounding_down_to_half_the_source_rate():
    from workers.stream_manager import StreamManager

    manager = StreamManager(rtsp_reader_factory=lambda **_kw: _FakeSource())

    assert _admitted_fps(manager, "cam-5fps", 5, 5) == pytest.approx(5, abs=0.15)
    assert _admitted_fps(manager, "cam-5fps-to-3", 5, 3) == pytest.approx(3, abs=0.2)
    assert _admitted_fps(manager, "cam-2fps", 2, 12) == pytest.approx(2, abs=0.15)


@pytest.mark.asyncio
async def test_throttle_paces_each_camera_below_its_inference_capacity(monkeypatch):
    from unittest.mock import AsyncMock, MagicMock

    from workers import stream_manager
    from workers.stream_manager import StreamManager

    hashes = {
        "ppe:inference:latency_ms:camera": {b"cam-fast": b"150.0", b"cam-busy": b"250.0", b"cam-bad": b"nan?"},
        "ppe:ingestion:frame_lag_ms": {b"cam-fast": b"160", b"cam-busy": b"1250"},
    }
    redis = MagicMock()
    redis.get = AsyncMock(return_value=b"400.0")
    redis.hgetall = AsyncMock(side_effect=lambda key: hashes[key])
    monkeypatch.setattr(stream_manager.frame_queue, "_redis", redis)
    monkeypatch.setattr(stream_manager, "THROUGHPUT_HEADROOM", 1.0)

    manager = StreamManager(rtsp_reader_factory=lambda **_kw: _FakeSource())
    await manager._refresh_inference_latency()

    assert manager._inference_latency_ms == 400.0
    assert manager._camera_latency_ms == {"cam-fast": 150.0, "cam-busy": 250.0}
    assert manager._latency_target_fps("cam-fast", 1, 12) == pytest.approx(1000 / 150 / 1.01)
    assert manager._latency_target_fps("cam-new", 1, 12) == pytest.approx(2.5), "global EWMA fallback"
    assert manager._latency_target_fps("cam-busy", 1, 12) == pytest.approx(2.0), "1 s queued halves the rate"
    assert manager._latency_target_fps("cam-busy", 3, 12) == 3, "never below ADAPTIVE_THROTTLE_MIN_FPS"
