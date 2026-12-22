"""
Frame queue publisher compatible with BullMQ Redis keys.
"""

import base64
import json
import time
import uuid

import redis.asyncio as aioredis

from config.settings import settings
from utils.logger import get_logger

log = get_logger("ingestion.queue")


class FrameQueue:
    def __init__(self):
        self._redis: aioredis.Redis | None = None
        self._last_enqueued_ms: dict[str, int] = {}

    async def connect(self) -> None:
        self._redis = aioredis.Redis(
            host=settings.redis_host,
            port=settings.redis_port,
            password=settings.redis_password or None,
            decode_responses=False,
        )
        await self._redis.ping()
        log.debug("redis connected host=%s port=%s", settings.redis_host, settings.redis_port)

    async def disconnect(self) -> None:
        if self._redis:
            await self._redis.aclose()

    async def enqueue_frame(
        self,
        camera_id: str,
        jpeg_bytes: bytes,
        timestamp: str,
        required_ppe: list[str],
        zone_id: str | None = None,
        detection_confidence: float | None = None,
    ) -> str:
        job_id = uuid.uuid4().hex
        queue = settings.frame_queue_name
        frame_b64 = base64.b64encode(jpeg_bytes).decode()
        enqueued_ms = int(time.time() * 1000)

        job_data = {
            "id": job_id,
            "name": "detect",
            "data": {
                "camera_id": camera_id,
                "zone_id": zone_id,
                "timestamp": timestamp,
                "required_ppe": required_ppe,
                "detection_confidence": detection_confidence,
                "frame_b64": frame_b64,
            },
            "opts": {},
            "timestamp": enqueued_ms,
            "attemptsMade": 0,
            "processedOn": None,
            "finishedOn": None,
            "returnvalue": None,
            "failedReason": None,
        }

        job_key = f"bull:{queue}:{job_id}"
        pipe = self._redis.pipeline()
        pipe.hset(job_key, mapping={k: json.dumps(v) for k, v in job_data.items()})
        pipe.expire(job_key, settings.frame_job_ttl_sec)
        pipe.lpush(f"bull:{queue}:wait", job_id)
        # Keep Redis bounded over long runs; these keys are transient telemetry.
        pipe.ltrim(f"bull:{queue}:completed", 0, settings.max_completed_jobs - 1)
        pipe.ltrim(f"bull:{queue}:failed", 0, settings.max_failed_jobs - 1)
        await pipe.execute()
        self._last_enqueued_ms[camera_id] = enqueued_ms
        return job_id

    def last_enqueued_ms(self, camera_id: str) -> int | None:
        """Enqueue time of the newest frame this process queued for ``camera_id``."""
        return self._last_enqueued_ms.get(camera_id)

    async def queue_length(self) -> int:
        queue = settings.frame_queue_name
        return await self._redis.llen(f"bull:{queue}:wait")


frame_queue = FrameQueue()
