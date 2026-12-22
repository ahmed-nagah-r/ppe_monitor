"""Centralized inference recording / EventManager tuning from environment (fail-fast on bad values)."""

from __future__ import annotations

import math
import os

from core.env_util import require_env


def _bounded_float(name: str, default: float, low: float, high: float) -> float:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        v = float(raw)
    except ValueError as exc:
        raise RuntimeError(f"{name} must be a finite number") from exc
    if not math.isfinite(v):
        raise RuntimeError(f"{name} must be a finite number")
    if v < low or v > high:
        raise RuntimeError(f"{name} must be between {low} and {high} inclusive")
    return v


def _bounded_int(name: str, default: int, low: int, high: int) -> int:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        v = int(raw, 10)
    except ValueError as exc:
        raise RuntimeError(f"{name} must be an integer") from exc
    if v < low or v > high:
        raise RuntimeError(f"{name} must be between {low} and {high} inclusive")
    return v


DEFAULT_REQUIRED_PPE = require_env("DEFAULT_REQUIRED_PPE")
EVIDENCE_VIDEO_FPS = _bounded_int("EVIDENCE_VIDEO_FPS", 6, 1, 15)
PRE_RECORD_SEC = _bounded_float("PRE_RECORD_SEC", 10.0, 2.0, 60.0)
POST_RECORD_MIN_SEC = _bounded_float("POST_RECORD_MIN_SEC", 2.0, 0.0, 600.0)
POST_RECORD_GRACE_SEC = _bounded_float("POST_RECORD_GRACE_SEC", 1.5, 0.1, 30.0)
EVENT_MAX_DURATION_SEC = _bounded_float("EVENT_MAX_DURATION_SEC", 300.0, POST_RECORD_MIN_SEC, 3600.0)
SWEEP_INTERVAL_SEC = _bounded_float("SWEEP_INTERVAL_SEC", 1.0, 0.25, 30.0)
EVENT_CROSS_CAM_MAX_HAMMING = _bounded_int("EVENT_CROSS_CAM_MAX_HAMMING", 24, 0, 64)
EVENT_ZONE_SESSION_IDLE_SEC = _bounded_float("EVENT_ZONE_SESSION_IDLE_SEC", 900.0, 10.0, 3600.0)
EVENT_ZONE_POST_FINALIZE_SUPPRESS_SEC = _bounded_float(
    "EVENT_ZONE_POST_FINALIZE_SUPPRESS_SEC", 90.0, 5.0, 3600.0
)
EVENT_FP_MERGE_MAX_HAMMING = _bounded_int("EVENT_FP_MERGE_MAX_HAMMING", 12, 0, 64)
EVENT_FP_MERGE_MIN_IOU = _bounded_float("EVENT_FP_MERGE_MIN_IOU", 0.12, 0.0, 1.0)
INFERENCE_CORS_ORIGINS = [
    origin.strip()
    for origin in require_env("INFERENCE_CORS_ORIGINS").split(",")
    if origin.strip()
]

ROLLING_BUFFER_FRAMES = max(8, int((PRE_RECORD_SEC + 2.0) * EVIDENCE_VIDEO_FPS))

_CPU_COUNT = os.cpu_count() or 1
# Independent detector copies per model; cameras are pinned to one replica each.
# One replica stops scaling past ~16 torch threads, so large hosts run several.
INFERENCE_MODEL_REPLICAS = _bounded_int(
    "INFERENCE_MODEL_REPLICAS", max(1, min(4, _CPU_COUNT // 12)), 1, 16
)
# Per replica. Leaves ~1/4 of the cores for decode, tracking and evidence encoding.
TORCH_NUM_THREADS = _bounded_int(
    "TORCH_NUM_THREADS",
    max(1, min(16, (_CPU_COUNT * 3 // 4) // INFERENCE_MODEL_REPLICAS)),
    1,
    256,
)
