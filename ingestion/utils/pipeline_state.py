"""Shared Redis keys for ingestion ↔ inference idle coordination and throughput telemetry."""

PIPELINE_IDLE_KEY = "ppe:pipeline:idle"
PIPELINE_CONNECTED_CAMERAS_KEY = "ppe:pipeline:connected_cameras"
INFERENCE_LATENCY_KEY = "ppe:inference:latency_ms"
# Hashes keyed by camera id.
CAMERA_LATENCY_KEY = "ppe:inference:latency_ms:camera"
PROCESSED_FRAMES_KEY = "ppe:ingestion:processed"
FRAME_LAG_KEY = "ppe:ingestion:frame_lag_ms"
STALE_DROPPED_KEY = "ppe:ingestion:stale_dropped"


async def set_pipeline_idle(redis_client, idle: bool) -> None:
    await redis_client.set(PIPELINE_IDLE_KEY, "1" if idle else "0")


async def get_pipeline_idle(redis_client) -> bool:
    raw = await redis_client.get(PIPELINE_IDLE_KEY)
    if raw is None:
        return False
    value = raw.decode() if isinstance(raw, bytes) else str(raw)
    return value == "1"


async def set_connected_camera_count(redis_client, count: int) -> None:
    await redis_client.set(PIPELINE_CONNECTED_CAMERAS_KEY, str(max(0, count)))
