import asyncio
import time
from datetime import datetime, timezone

import cv2
import numpy as np

from config.settings import settings
from utils.logger import get_logger
from streams.rtsp_reader import RTSPReader
from streams.stream_reader import (
    ConnectionHealthCallback,
    FrameCallback,
    StreamReader,
    VideoSourceInterface,
)

log = get_logger("ingestion.video_source")


class RTSPStreamSource(StreamReader):
    def __init__(
        self,
        camera_id: str,
        rtsp_url: str,
        fps: int | None,
        on_frame: FrameCallback,
        on_health: ConnectionHealthCallback | None = None,
    ):
        self._reader = RTSPReader(
            camera_id=camera_id,
            rtsp_url=rtsp_url,
            fps=fps,
            on_frame=on_frame,
            on_health=on_health,
        )

    @property
    def is_alive(self) -> bool:
        return self._reader.is_alive

    async def start(self) -> None:
        await self._reader.start()

    async def stop(self) -> None:
        await self._reader.stop()


class OpenCvCaptureSource(StreamReader):
    def __init__(
        self,
        source: str | int,
        source_name: str,
        fps: int | None,
        on_frame: FrameCallback,
        loop_video: bool = False,
    ):
        self.source = source
        self.source_name = source_name
        self.fps = max(1, int(fps)) if fps else None
        self.effective_fps = self.fps or 5
        self.on_frame = on_frame
        self.loop_video = loop_video
        self._running = False
        self._task: asyncio.Task | None = None

    async def start(self) -> None:
        self._running = True
        self._task = asyncio.create_task(self._run(), name=f"source-{self.source_name}")

    async def stop(self) -> None:
        self._running = False
        if self._task:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)
            self._task = None

    async def _run(self) -> None:
        cap = cv2.VideoCapture(self.source)
        if not cap.isOpened():
            raise RuntimeError(f"Failed to open {self.source_name} source: {self.source}")
        if self.fps is None:
            native_fps = cap.get(cv2.CAP_PROP_FPS)
            if native_fps and native_fps > 0:
                self.effective_fps = int(round(native_fps))
            else:
                self.effective_fps = 5
        interval = 1.0 / max(1, self.effective_fps)
        log.debug("opened source=%s native_sampling_fps=%s", self.source_name, self.effective_fps)
        last_sampled = 0.0
        try:
            while self._running:
                ok, frame = cap.read()
                if not ok:
                    if self.loop_video:
                        cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
                        await asyncio.sleep(0.02)
                        continue
                    break
                now = time.monotonic()
                if now - last_sampled < interval:
                    await asyncio.sleep(0)
                    continue
                last_sampled = now
                timestamp = datetime.now(timezone.utc).isoformat()
                await self.on_frame(frame.copy(), timestamp)
                await asyncio.sleep(0)
        finally:
            cap.release()
            log.debug("stopped source=%s", self.source_name)


class VideoFileSource(OpenCvCaptureSource):
    def __init__(self, video_path: str, fps: int | None, on_frame: FrameCallback):
        super().__init__(
            source=video_path,
            source_name="file",
            fps=fps,
            on_frame=on_frame,
            loop_video=True,
        )


class WebcamSource(OpenCvCaptureSource):
    def __init__(self, webcam_index: int, fps: int | None, on_frame: FrameCallback):
        super().__init__(
            source=webcam_index,
            source_name="webcam",
            fps=fps,
            on_frame=on_frame,
            loop_video=False,
        )


def build_single_source(on_frame: FrameCallback) -> StreamReader:
    if settings.video_source == "rtsp":
        return RTSPStreamSource(
            camera_id=settings.video_camera_id,
            rtsp_url=settings.rtsp_url,
            fps=None,
            on_frame=on_frame,
        )
    if settings.video_source == "file":
        return VideoFileSource(
            video_path=settings.video_path,
            fps=None,
            on_frame=on_frame,
        )
    return WebcamSource(
        webcam_index=settings.webcam_index,
        fps=None,
        on_frame=on_frame,
    )
