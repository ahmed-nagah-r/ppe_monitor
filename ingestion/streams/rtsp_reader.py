"""
RTSP stream reader: async probing, supervised ffmpeg sessions with a stall
watchdog, and jittered exponential-backoff reconnects.
"""

import asyncio
import json
import random
import re
import time
from collections import deque
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Awaitable, Callable
from urllib.parse import urlsplit

import cv2
import numpy as np

from config.settings import settings
from utils.logger import get_logger

log = get_logger("ingestion.rtsp")

STDERR_TAIL_LINES = 10
BACKOFF_JITTER = 0.2
PROBE_ANALYZE_DURATION_US = 1_000_000

ConnectionHealthCallback = Callable[[str, str | None], Awaitable[None]]
FrameCallback = Callable[[np.ndarray, str], Awaitable[None]]

_URL_CREDENTIALS_RE = re.compile(r"([a-zA-Z][a-zA-Z0-9+.-]*://)[^/\s]*@")


def mask_rtsp_url(url: str) -> str:
    """Return ``scheme://***@host:port/path`` with credentials and query string removed."""
    try:
        parts = urlsplit(url)
        host = parts.hostname or ""
        port = parts.port
    except ValueError:
        return "rtsp://***"
    if ":" in host:
        host = f"[{host}]"
    userinfo = "***@" if "@" in parts.netloc else ""
    port_part = f":{port}" if port else ""
    return f"{parts.scheme or 'rtsp'}://{userinfo}{host}{port_part}{parts.path}"


def redact_secrets(text: str, url: str) -> str:
    """Strip the raw URL and any ``scheme://user:pass@`` credentials from free text."""
    if url:
        text = text.replace(url, mask_rtsp_url(url))
    return _URL_CREDENTIALS_RE.sub(r"\1***@", text)


@dataclass(frozen=True)
class StreamInfo:
    width: int
    height: int
    fps: float | None = None
    sample_aspect_ratio: float = 1.0


def _parse_ratio(value: object, sep: str) -> float | None:
    raw = str(value or "").strip()
    if not raw:
        return None
    try:
        if sep in raw:
            num, den = raw.split(sep, 1)
            den_f = float(den)
            return float(num) / den_f if den_f > 0 else None
        return float(raw)
    except ValueError:
        return None


def compute_output_size(
    width: int,
    height: int,
    max_side: int,
    sample_aspect_ratio: float = 1.0,
) -> tuple[int, int]:
    """Aspect-preserving (display aspect) size with the longer side <= ``max_side`` and even dims."""
    display_w = width * sample_aspect_ratio if sample_aspect_ratio > 0 else float(width)
    scale = min(1.0, max_side / max(display_w, float(height)))
    out_w = max(2, int(round(display_w * scale / 2)) * 2)
    out_h = max(2, int(round(height * scale / 2)) * 2)
    return out_w, out_h


def build_ffmpeg_cmd(rtsp_url: str, fps: int, width: int, height: int) -> list[str]:
    socket_timeout_us = int(settings.rtsp_socket_timeout_sec * 1_000_000)
    return [
        "ffmpeg",
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "warning",
        "-rtsp_transport",
        "tcp",
        "-timeout",
        str(socket_timeout_us),
        "-fflags",
        "nobuffer+discardcorrupt",
        "-flags",
        "low_delay",
        "-probesize",
        "32",
        "-analyzeduration",
        "0",
        "-reorder_queue_size",
        "0",
        "-i",
        rtsp_url,
        "-map",
        "0:v:0",
        "-vf",
        f"fps={fps},scale={width}:{height}",
        "-pix_fmt",
        "bgr24",
        "-vcodec",
        "rawvideo",
        "-an",
        "-f",
        "rawvideo",
        "pipe:1",
    ]


async def _run_ffprobe(cmd: list[str], timeout: float) -> tuple[int | None, str, str]:
    """Run ffprobe without blocking the event loop; returns ``(returncode, stdout, stderr)``."""
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.TimeoutError:
        return None, "", "ffprobe timed out"
    finally:
        await terminate_process(proc, grace_sec=1.0)
    return proc.returncode, stdout.decode(errors="replace"), stderr.decode(errors="replace")


async def probe_stream_info(rtsp_url: str, timeout_sec: float | None = None) -> StreamInfo | None:
    """Probe the first video stream's geometry and frame rate; ``None`` when unreachable."""
    timeout = timeout_sec if timeout_sec is not None else settings.rtsp_probe_timeout_sec
    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-rtsp_transport",
        "tcp",
        "-timeout",
        str(int(settings.rtsp_socket_timeout_sec * 1_000_000)),
        "-analyzeduration",
        str(PROBE_ANALYZE_DURATION_US),
        "-probesize",
        str(PROBE_ANALYZE_DURATION_US),
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=codec_type,width,height,avg_frame_rate,r_frame_rate,sample_aspect_ratio",
        "-of",
        "json",
        rtsp_url,
    ]
    try:
        returncode, stdout, stderr = await _run_ffprobe(cmd, timeout)
    except Exception as exc:
        log.warning("ffprobe failed to run url=%s: %s", mask_rtsp_url(rtsp_url), redact_secrets(str(exc), rtsp_url))
        return None
    if returncode != 0:
        last_line = stderr.strip().splitlines()[-1] if stderr.strip() else ""
        log.warning(
            "probe failed url=%s code=%s: %s",
            mask_rtsp_url(rtsp_url),
            returncode,
            redact_secrets(last_line, rtsp_url),
        )
        return None
    try:
        streams = json.loads(stdout or "{}").get("streams") or []
        stream = next(s for s in streams if s.get("codec_type") == "video")
        width = int(stream.get("width") or 0)
        height = int(stream.get("height") or 0)
    except (ValueError, StopIteration, AttributeError, TypeError):
        return None
    if width <= 0 or height <= 0:
        return None
    fps = _parse_ratio(stream.get("avg_frame_rate"), "/") or _parse_ratio(stream.get("r_frame_rate"), "/")
    sar = _parse_ratio(stream.get("sample_aspect_ratio"), ":")
    return StreamInfo(
        width=width,
        height=height,
        fps=fps if fps and fps > 0 else None,
        sample_aspect_ratio=sar if sar and sar > 0 else 1.0,
    )


async def probe_rtsp_stream(rtsp_url: str, timeout_sec: float | None = None) -> bool:
    """Lightweight reachability check before starting a long-lived ffmpeg process."""
    return await probe_stream_info(rtsp_url, timeout_sec) is not None


async def terminate_process(proc: asyncio.subprocess.Process, grace_sec: float) -> int | None:
    """Stop ``proc`` if it is still running and always reap it.

    Safe on a process that already exited: ``terminate``/``kill`` on a reaped
    child raise ``ProcessLookupError`` (an ``OSError``), which is ignored.
    """
    for signal_proc in (proc.terminate, proc.kill):
        if proc.returncode is None:
            try:
                signal_proc()
            except OSError:
                pass
        try:
            return await asyncio.wait_for(proc.wait(), timeout=grace_sec)
        except asyncio.TimeoutError:
            continue
    log.error("pid=%s did not exit after SIGKILL", proc.pid)
    return proc.returncode


async def _drain_stderr(stream: asyncio.StreamReader | None, tail: deque[str]) -> None:
    """Keep ffmpeg's stderr pipe empty, retaining only the last lines for exit diagnostics."""
    if stream is None:
        return
    try:
        while True:
            line = await stream.readline()
            if not line:
                return
            tail.append(line.decode(errors="replace").rstrip())
    except (ValueError, OSError):
        return


class RTSPReader:
    def __init__(
        self,
        camera_id: str,
        rtsp_url: str,
        fps: int | None,
        on_frame: FrameCallback,
        on_health: ConnectionHealthCallback | None = None,
    ):
        self.camera_id = camera_id
        self.rtsp_url = rtsp_url
        self.fps = max(1, int(fps)) if fps else None
        self.on_frame = on_frame
        self.on_health = on_health
        self.masked_url = mask_rtsp_url(rtsp_url)
        self.restart_count = 0
        self._running = False
        self._task: asyncio.Task | None = None
        self._proc: asyncio.subprocess.Process | None = None
        self._last_frame_monotonic = 0.0
        self._reconnect_attempt = 0

    @property
    def is_alive(self) -> bool:
        return self._task is not None and not self._task.done()

    async def _emit_health(self, status: str, error: str | None = None) -> None:
        if not self.on_health:
            return
        try:
            await self.on_health(status, error)
        except Exception as exc:
            log.warning("on_health error camera_id=%s: %s", self.camera_id, exc)

    async def start(self) -> None:
        if self.is_alive:
            return
        self._running = True
        self._task = asyncio.create_task(self._run(), name=f"stream-{self.camera_id}")

    async def stop(self) -> None:
        self._running = False
        task, self._task = self._task, None
        if task:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        proc, self._proc = self._proc, None
        if proc is not None:
            await terminate_process(proc, settings.stream_graceful_shutdown_timeout_sec)

    def _backoff_seconds(self) -> float:
        base = float(settings.rtsp_reconnect_delay)
        cap = float(settings.rtsp_reconnect_max_delay_sec)
        delay = min(cap, base * (2 ** min(self._reconnect_attempt, 6)))
        return delay

    def _next_backoff_seconds(self) -> float:
        return self._backoff_seconds() * random.uniform(1.0 - BACKOFF_JITTER, 1.0 + BACKOFF_JITTER)

    def _output_fps(self, info: StreamInfo) -> int:
        requested = self.fps or settings.adaptive_throttle_max_fps
        if info.fps:
            requested = min(requested, max(1, int(round(info.fps))))
        return max(1, requested)

    async def _run(self) -> None:
        """Supervise ffmpeg sessions until ``stop()``; any session failure leads to a backoff restart."""
        try:
            while self._running:
                try:
                    await self._stream_once()
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    message = redact_secrets(str(exc) or type(exc).__name__, self.rtsp_url)
                    log.warning("camera_id=%s stream session crashed: %s", self.camera_id, message)
                    await self._emit_health("unreachable", message)
                if not self._running:
                    break
                delay = self._next_backoff_seconds()
                self._reconnect_attempt += 1
                self.restart_count += 1
                log.info(
                    "camera_id=%s restarting stream in %.1fs (attempt %s, url=%s)",
                    self.camera_id,
                    delay,
                    self._reconnect_attempt,
                    self.masked_url,
                )
                await asyncio.sleep(delay)
        finally:
            await self._emit_health("disconnected", "Reader stopped")
            log.debug("stopped camera_id=%s", self.camera_id)

    async def _stream_once(self) -> None:
        """Run one probe + ffmpeg session; returns when the stream ends, stalls or is stopped."""
        info = await probe_stream_info(self.rtsp_url)
        if info is None:
            await self._emit_health("unreachable", "RTSP probe failed")
            return
        if not self._running:
            return

        fps = self._output_fps(info)
        width, height = compute_output_size(
            info.width, info.height, settings.rtsp_max_frame_side, info.sample_aspect_ratio
        )
        frame_bytes = width * height * 3
        # The default 64 KiB stream limit pauses/resumes the pipe every 128 KiB,
        # roughly tripling event-loop CPU per multi-MB raw frame.
        proc = await asyncio.create_subprocess_exec(
            *build_ffmpeg_cmd(self.rtsp_url, fps, width, height),
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=frame_bytes,
        )
        self._proc = proc
        stderr_tail: deque[str] = deque(maxlen=STDERR_TAIL_LINES)
        stderr_task = asyncio.create_task(_drain_stderr(proc.stderr, stderr_tail))
        started = time.monotonic()
        log.info(
            "camera_id=%s ffmpeg started pid=%s url=%s source=%sx%s@%s output=%sx%s@%sfps",
            self.camera_id,
            proc.pid,
            self.masked_url,
            info.width,
            info.height,
            f"{info.fps:g}" if info.fps else "?",
            width,
            height,
            fps,
        )

        reason = "stopped"
        frames = 0
        try:
            reason, frames = await self._pump_frames(proc, width, height)
        finally:
            returncode = await terminate_process(proc, settings.stream_graceful_shutdown_timeout_sec)
            if self._proc is proc:
                self._proc = None
            try:
                await asyncio.wait_for(stderr_task, timeout=1.0)
            except asyncio.TimeoutError:
                stderr_task.cancel()
            tail = redact_secrets(" | ".join(stderr_tail), self.rtsp_url)
            log_fn = log.warning if self._running else log.info
            log_fn(
                "camera_id=%s ffmpeg exited pid=%s code=%s reason=%s ran=%.0fs frames=%s stderr_tail=%s",
                self.camera_id,
                proc.pid,
                returncode,
                reason,
                time.monotonic() - started,
                frames,
                tail or "-",
            )
        if self._running:
            await self._emit_health("disconnected", reason)

    async def _pump_frames(
        self,
        proc: asyncio.subprocess.Process,
        width: int,
        height: int,
    ) -> tuple[str, int]:
        """Forward frames until EOF or the stall watchdog fires; returns ``(reason, frame_count)``."""
        frame_bytes = width * height * 3
        first_frame_at: float | None = None
        frames = 0
        while self._running:
            timeout = (
                float(settings.rtsp_stall_timeout_sec)
                if first_frame_at is not None
                else float(settings.rtsp_frame_timeout_sec)
            )
            try:
                raw = await asyncio.wait_for(proc.stdout.readexactly(frame_bytes), timeout=timeout)
            except asyncio.TimeoutError:
                return f"stall watchdog: no frame within {timeout:.0f}s", frames
            except asyncio.IncompleteReadError:
                return "stream ended", frames

            now = time.monotonic()
            self._last_frame_monotonic = now
            frames += 1
            if first_frame_at is None:
                first_frame_at = now
                await self._emit_health("connected", None)
            elif self._reconnect_attempt and now - first_frame_at >= settings.rtsp_stable_reset_sec:
                self._reconnect_attempt = 0

            frame = np.frombuffer(raw, dtype=np.uint8).reshape((height, width, 3))
            ts = datetime.now(timezone.utc).isoformat()
            try:
                await self.on_frame(frame.copy(), ts)
            except Exception as exc:
                log.warning("on_frame error camera_id=%s: %s", self.camera_id, exc)
        return "stopped", frames


def encode_frame_jpeg(frame: np.ndarray, quality: int = 80) -> bytes:
    ok, buf = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, quality])
    if not ok:
        raise RuntimeError("JPEG encode failed")
    return buf.tobytes()
