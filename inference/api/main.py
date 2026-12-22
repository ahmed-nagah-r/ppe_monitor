import asyncio
import hmac
import logging
import os
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from functools import partial
from typing import Any, Callable

import cv2
import numpy as np
from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from dotenv import load_dotenv

load_dotenv()

from core.annotator import annotate_frame, encode_jpeg, encode_mp4_clip
from core.compliance import ViolationResult, check_compliance
from core.events import EventManager, FrameRecord, ViolationEvent
from core.identity_fingerprint import fingerprint_uint64_to_hex
from core.logger import get_logger
from core.privacy import blur_faces
from core.recording_env import (
    DEFAULT_REQUIRED_PPE,
    EVIDENCE_VIDEO_FPS,
    EVENT_CROSS_CAM_MAX_HAMMING,
    EVENT_FP_MERGE_MAX_HAMMING,
    EVENT_FP_MERGE_MIN_IOU,
    EVENT_MAX_DURATION_SEC,
    EVENT_ZONE_POST_FINALIZE_SUPPRESS_SEC,
    EVENT_ZONE_SESSION_IDLE_SEC,
    INFERENCE_CORS_ORIGINS,
    POST_RECORD_GRACE_SEC,
    POST_RECORD_MIN_SEC,
    PRE_RECORD_SEC,
    INFERENCE_MODEL_REPLICAS,
    ROLLING_BUFFER_FRAMES,
    SWEEP_INTERVAL_SEC,
    TORCH_NUM_THREADS,
)
from core.storage import upload_snapshot
from detectors.base import Detection, PPEDetector
from detectors.manager import ModelLease, ModelRegistry
from detectors.weights import list_available_weights, resolve_weight_path


# ── State ─────────────────────────────────────────────────────────────────────
model_registry: ModelRegistry = ModelRegistry(
    replicas=INFERENCE_MODEL_REPLICAS, torch_threads=TORCH_NUM_THREADS
)
event_manager: EventManager = EventManager(
    pre_record_sec=PRE_RECORD_SEC,
    post_record_min_sec=POST_RECORD_MIN_SEC,
    post_record_grace_sec=POST_RECORD_GRACE_SEC,
    event_max_duration_sec=EVENT_MAX_DURATION_SEC,
    rolling_buffer_max_frames=ROLLING_BUFFER_FRAMES,
    cross_camera_max_hamming=EVENT_CROSS_CAM_MAX_HAMMING,
    zone_session_idle_sec=EVENT_ZONE_SESSION_IDLE_SEC,
    zone_post_finalize_suppress_sec=EVENT_ZONE_POST_FINALIZE_SUPPRESS_SEC,
    fingerprint_merge_max_hamming=EVENT_FP_MERGE_MAX_HAMMING,
    fingerprint_merge_min_iou=EVENT_FP_MERGE_MIN_IOU,
)
logger = get_logger("inference")

# Each camera's frames must reach its ByteTrack state and event lifecycle in
# order, so a per-camera lock spans decode -> detect -> event update. It is
# taken without any intermediate await, and asyncio.Lock wakes waiters FIFO.
_camera_detect_locks: dict[str, asyncio.Lock] = {}


def _detect_lock_for(camera_id: str) -> asyncio.Lock:
    return _camera_detect_locks.setdefault(camera_id, asyncio.Lock())


# Trigger snapshots run on the request hot path; keep them off both the event
# loop and the per-model detection threads.
SNAPSHOT_WORKERS = 2
_snapshot_executor: ThreadPoolExecutor | None = None


def _snapshot_pool() -> ThreadPoolExecutor:
    global _snapshot_executor
    if _snapshot_executor is None:
        _snapshot_executor = ThreadPoolExecutor(
            max_workers=SNAPSHOT_WORKERS, thread_name_prefix="snapshot"
        )
    return _snapshot_executor


def _shutdown_snapshot_pool() -> None:
    global _snapshot_executor
    if _snapshot_executor is not None:
        _snapshot_executor.shutdown(wait=False)
        _snapshot_executor = None


async def _run_in(
    executor: ThreadPoolExecutor, fn: Callable[..., Any], *args: Any, **kwargs: Any,
) -> Any:
    return await asyncio.get_running_loop().run_in_executor(executor, partial(fn, *args, **kwargs))


def _configure_torch_threads() -> None:
    try:
        import torch
    except ImportError:
        return
    torch.set_num_threads(TORCH_NUM_THREADS)
    logger.info("torch intra-op threads set to %s", TORCH_NUM_THREADS)


# Track which cameras we've already warned about for missing
# `confidence_threshold` so we log the fallback once per camera.
_DEFAULT_THRESHOLD_WARNED: set[str] = set()


def _warn_default_threshold_once(camera_id: str) -> None:
    if camera_id in _DEFAULT_THRESHOLD_WARNED:
        return
    _DEFAULT_THRESHOLD_WARNED.add(camera_id)
    logger.debug(
        "No confidence_threshold provided for camera %s; using detector default",
        camera_id,
    )


def require_internal_secret(
    x_internal_secret: str | None = Header(default=None, alias="X-Internal-Secret"),
) -> None:
    """Require ``X-Internal-Secret`` matching ``PPE_INTERNAL_API_SECRET``."""
    expected = os.getenv("PPE_INTERNAL_API_SECRET", "").strip()
    if not expected:
        raise HTTPException(
            status_code=503,
            detail="Model management endpoints unavailable: PPE_INTERNAL_API_SECRET is not set",
        )
    if not x_internal_secret or not hmac.compare_digest(x_internal_secret, expected):
        raise HTTPException(status_code=401, detail="Invalid or missing X-Internal-Secret header")


async def _sweeper_loop(stop_event: asyncio.Event) -> None:
    """Background task: finalize events even when no /detect calls arrive for a camera."""
    while not stop_event.is_set():
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=SWEEP_INTERVAL_SEC)
        except asyncio.TimeoutError:
            pass
        else:
            break

        try:
            now = datetime.now(timezone.utc)
            await _finalize_and_deliver(await event_manager.sweep(now), now)
        except Exception as e:
            logger.warning(f"Sweeper iteration failed: {e}")


@asynccontextmanager
async def lifespan(app: FastAPI):
    for noisy in ("uvicorn.access", "watchfiles", "watchfiles.main"):
        logging.getLogger(noisy).setLevel(logging.WARNING)
    for noisy in ("ultralytics", "torch"):
        logging.getLogger(noisy).setLevel(logging.WARNING)

    _configure_torch_threads()
    logger.info("Bootstrapping model registry…")
    await model_registry.bootstrap_default()
    logger.info("Model registry ready ✓")
    logger.info(
        "inference_startup_config",
        extra={
            "ppe_fields": {
                "evidence_video_fps": EVIDENCE_VIDEO_FPS,
                "pre_record_sec": PRE_RECORD_SEC,
                "post_record_min_sec": POST_RECORD_MIN_SEC,
                "post_record_grace_sec": POST_RECORD_GRACE_SEC,
                "event_max_duration_sec": EVENT_MAX_DURATION_SEC,
                "sweep_interval_sec": SWEEP_INTERVAL_SEC,
                "rolling_buffer_frames": ROLLING_BUFFER_FRAMES,
                "event_cross_cam_max_hamming": EVENT_CROSS_CAM_MAX_HAMMING,
                "event_zone_session_idle_sec": EVENT_ZONE_SESSION_IDLE_SEC,
                "event_zone_post_finalize_suppress_sec": EVENT_ZONE_POST_FINALIZE_SUPPRESS_SEC,
                "event_fp_merge_max_hamming": EVENT_FP_MERGE_MAX_HAMMING,
                "event_fp_merge_min_iou": EVENT_FP_MERGE_MIN_IOU,
            }
        },
    )

    stop_event = asyncio.Event()
    sweeper_task = asyncio.create_task(_sweeper_loop(stop_event), name="event-sweeper")
    try:
        yield
    finally:
        logger.info("Shutting down — draining active events.")
        stop_event.set()
        sweeper_task.cancel()
        try:
            await sweeper_task
        except (asyncio.CancelledError, Exception):
            pass
        await asyncio.gather(*_media_tasks, return_exceptions=True)

        try:
            now = datetime.now(timezone.utc)
            await _finalize_and_deliver(await event_manager.force_finalize_all(now), now)
        except Exception as e:
            logger.warning(f"Force finalize on shutdown failed: {e}")
        _shutdown_snapshot_pool()
        await model_registry.shutdown()
        logger.info("Shutdown complete.")


# ── App ───────────────────────────────────────────────────────────────────────
app = FastAPI(
    title="PPE Inference Service",
    version="1.0.0",
    lifespan=lifespan,
)


@app.middleware("http")
async def add_request_id_header(request: Request, call_next):
    """Echo/propagate ``X-Request-Id`` for log correlation with callers (ingestion, probes)."""
    incoming = (request.headers.get("x-request-id") or "").strip()
    rid = incoming or str(uuid.uuid4())
    request.state.request_id = rid
    response = await call_next(request)
    response.headers["X-Request-Id"] = rid
    return response


app.add_middleware(
    CORSMiddleware,
    allow_origins=INFERENCE_CORS_ORIGINS,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ── Schemas ───────────────────────────────────────────────────────────────────
class DetectionOut(BaseModel):
    person_id: str
    bbox: list[float]
    ppe_status: dict[str, bool]
    violation: bool
    missing_ppe: list[str]
    confidence: float


class StartedEventOut(BaseModel):
    id: str
    camera_id: str
    track_id: str
    session_id: str
    started_at: str
    missing_ppe: list[str]
    delta_missing_ppe: list[str]
    confidence: float
    snapshot_url: str
    identity_fingerprint: str = ""


class FinalizedEventOut(BaseModel):
    id: str
    camera_id: str
    track_id: str
    started_at: str
    ended_at: str
    missing_ppe: list[str]
    confidence: float
    snapshot_url: str | None = None
    video_url: str | None = None
    thumbnail_url: str | None = None


class DetectResponse(BaseModel):
    camera_id: str
    timestamp: str
    model_version: str
    detections: list[DetectionOut]
    snapshot_url: str | None = None
    started_events: list[StartedEventOut] = []
    finalized_events: list[FinalizedEventOut] = []


class ModelLoadRequest(BaseModel):
    version: str
    model_class: str
    checkpoint: str | None = None
    activate: bool = False


class ModelActivateRequest(BaseModel):
    filename: str


class ActiveModelOut(BaseModel):
    version: str
    filename: str
    classes: list[str]
    unmapped_classes: list[str]


class ModelActivateResponse(BaseModel):
    active: ActiveModelOut


class ModelSwitchResponse(BaseModel):
    active_version: str
    loaded_versions: list[str]


# ── Helpers ───────────────────────────────────────────────────────────────────
class InvalidImageError(ValueError):
    """Uploaded bytes are not a decodable image."""


def decode_frame(data: bytes) -> np.ndarray:
    """Decode uploaded image bytes to a 3-channel BGR uint8 array.

    EXIF orientation is ignored to match the previous PIL decoder.
    """
    if not data:
        raise InvalidImageError("empty image")
    try:
        bgr = cv2.imdecode(
            np.frombuffer(data, dtype=np.uint8),
            cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION,
        )
    except cv2.error as exc:
        raise InvalidImageError(str(exc)) from exc
    if bgr is None:
        raise InvalidImageError("unsupported or corrupt image data")
    return bgr


def _decode_and_detect(
    detector: PPEDetector,
    data: bytes,
    camera_id: str,
    confidence_threshold: float | None,
) -> tuple[np.ndarray, list[Detection]]:
    """CPU-bound part of /detect; runs on the model's detection thread."""
    bgr = decode_frame(data)
    detections = detector.detect(
        bgr, confidence_threshold=confidence_threshold, camera_id=camera_id,
    )
    return bgr, detections


async def _run_detection(
    lease: ModelLease,
    data: bytes,
    camera_id: str,
    confidence_threshold: float | None,
) -> tuple[np.ndarray, list[Detection]]:
    return await _run_in(
        lease.executor, _decode_and_detect, lease.detector, data, camera_id, confidence_threshold,
    )


def _render_snapshot_jpeg(record: FrameRecord) -> bytes:
    safe_frame = blur_faces(record.bgr, record.results)
    return encode_jpeg(annotate_frame(safe_frame, record.results))


def _render_event_clip(
    frames: list[FrameRecord], duration_sec: float, fps: int,
) -> tuple[bytes, bytes]:
    """Annotate frames and return ``(mp4_bytes, thumbnail_jpeg)``."""
    annotated = [
        annotate_frame(blur_faces(record.bgr, record.results), record.results)
        for record in frames
    ]
    return encode_mp4_clip(annotated, duration_sec, fps), encode_jpeg(annotated[-1])


async def _capture_started_snapshot(event: ViolationEvent) -> bool:
    """Encode and save the annotated trigger JPEG for a freshly-opened event.

    Returns ``True`` on success and stores the URL on ``event.snapshot_url``.
    Returns ``False`` if encoding/storage fails — the caller MUST drop the
    event in that case so we never emit a violation without a snapshot.
    """
    record = event.trigger_frame
    if record is None:
        logger.warning(f"Event {event.id[:8]} has no trigger frame; cannot snapshot")
        return False
    try:
        jpeg = await _run_in(_snapshot_pool(), _render_snapshot_jpeg, record)
        stem = f"{event.started_at.strftime('%Y%m%d_%H%M%S')}_{event.id[:8]}_start"
        url = await upload_snapshot(
            jpeg,
            event.camera_id,
            event.started_at,
            extension="jpg",
            content_type="image/jpeg",
            stem=stem,
        )
        event.snapshot_url = url
        logger.debug(
            "Event %s started track=%s missing=%s snapshot=%s",
            event.id[:8],
            event.track_id,
            sorted(event.active_missing_ppe),
            url,
        )
        return True
    except Exception as e:
        logger.warning(f"Event {event.id[:8]} snapshot save failed: {e}")
        return False


async def _finalize_event_media(event: ViolationEvent) -> None:
    """Encode and save the MP4 + final thumbnail for a recording-complete event.

    Idempotent: a second call short-circuits because ``video_url`` is set.
    The trigger ``snapshot_url`` is captured separately at event start, so this
    only produces deferred video evidence.
    """
    if event.video_url:
        return
    frames = event.all_frames()
    if not frames:
        logger.warning(f"Event {event.id[:8]} recording-complete with zero frames")
        return

    # Spec: clip = pre_record_sec + post_record_min_sec, capped to keep the
    # encoder responsive. We also clamp to the actual buffered duration so a
    # tiny event isn't padded to a full 12s.
    spec_duration = PRE_RECORD_SEC + POST_RECORD_MIN_SEC
    actual_duration = len(frames) / max(1, EVIDENCE_VIDEO_FPS)
    duration_sec = min(60.0, max(1.0, min(spec_duration, actual_duration)))
    stem = f"{event.started_at.strftime('%Y%m%d_%H%M%S')}_{event.id[:8]}"

    try:
        # Default thread pool: long clip renders must not delay trigger snapshots.
        mp4_bytes, thumbnail_jpeg = await asyncio.to_thread(
            _render_event_clip, frames, duration_sec, EVIDENCE_VIDEO_FPS,
        )
        video_url = await upload_snapshot(
            mp4_bytes,
            event.camera_id,
            event.started_at,
            extension="mp4",
            content_type="video/mp4",
            stem=stem,
        )
        thumbnail_url = await upload_snapshot(
            thumbnail_jpeg,
            event.camera_id,
            event.started_at,
            extension="jpg",
            content_type="image/jpeg",
            stem=f"{stem}_thumb",
        )
        event.video_url = video_url
        event.thumbnail_url = thumbnail_url
        logger.debug(
            "Event %s video ready track=%s frames=%s url=%s",
            event.id[:8],
            event.track_id,
            len(frames),
            video_url,
        )
    except Exception as e:
        logger.warning(f"Event {event.id[:8]} video finalize failed: {e}")


async def _finalize_and_deliver(events: list[ViolationEvent], now: datetime) -> None:
    """Render clip media, then make the events visible to ``drain_finalized``."""
    for event in events:
        await _finalize_event_media(event)
    if events:
        event_manager.record_for_delivery(events, now)


# Strong refs so background clip renders aren't garbage-collected mid-flight.
_media_tasks: set[asyncio.Task] = set()


def _finalize_in_background(events: list[ViolationEvent], now: datetime) -> None:
    """Render clips off the request path; the camera's next /detect delivers them."""
    if not events:
        return
    task = asyncio.create_task(_finalize_and_deliver(events, now), name="event-media")
    _media_tasks.add(task)
    task.add_done_callback(_media_tasks.discard)


async def _record_frame_events(
    camera_id: str, record: FrameRecord, zone_id: str | None,
) -> None:
    """Buffer the frame, open/extend events, and publish snapshotted starts."""
    await event_manager.record_frame(camera_id, record)
    z_clean = (zone_id or "").strip() or None
    opened_events = await event_manager.update_with_results(
        camera_id, record, zone_id=z_clean,
    )

    # Snapshot save happens on the hot path so we honour the
    # "no snapshot, no violation" invariant.
    snapshot_ready: list[ViolationEvent] = []
    for event in opened_events:
        if await _capture_started_snapshot(event):
            snapshot_ready.append(event)
    if snapshot_ready:
        event_manager.record_started(snapshot_ready, record.detected_at)


# ── Endpoints ─────────────────────────────────────────────────────────────────
@app.get("/health")
async def health():
    model_health = await model_registry.health()
    return {
        "status": "ok",
        "model_loaded": model_health.get("active_version") is not None,
        "active_model_version": model_health.get("active_version"),
        "loaded_model_versions": model_health.get("loaded_versions", []),
        "model_replicas": model_health.get("replicas", {}),
        "active_events": event_manager.active_event_count(),
    }


@app.get("/models/available", dependencies=[Depends(require_internal_secret)])
async def available_models():
    return await asyncio.to_thread(list_available_weights)


@app.get("/models", dependencies=[Depends(require_internal_secret)])
async def list_models():
    return {"models": await model_registry.list_models()}


@app.get("/models/health", dependencies=[Depends(require_internal_secret)])
async def models_health():
    return await model_registry.health()


@app.get("/models/health/{version}", dependencies=[Depends(require_internal_secret)])
async def model_health(version: str):
    try:
        return await model_registry.health(version)
    except KeyError as exc:
        raise HTTPException(404, str(exc))


@app.post(
    "/models/activate",
    response_model=ModelActivateResponse,
    dependencies=[Depends(require_internal_secret)],
)
async def activate_model(req: ModelActivateRequest):
    try:
        entry = await model_registry.activate_filename(req.filename)
        return ModelActivateResponse(active=ActiveModelOut(**entry.to_active_payload()))
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    except FileNotFoundError as exc:
        raise HTTPException(404, str(exc))
    except Exception as exc:
        logger.exception("Model activation failed for filename=%s", req.filename)
        raise HTTPException(422, f"Model load/validation failed: {exc}")


@app.post("/models/load", dependencies=[Depends(require_internal_secret)])
async def load_model(req: ModelLoadRequest):
    try:
        checkpoint_path: str | None = None
        filename: str | None = None
        if req.checkpoint and req.checkpoint.strip():
            resolved = resolve_weight_path(req.checkpoint.strip())
            checkpoint_path = str(resolved)
            filename = resolved.name
        entry = await model_registry.load_model(
            version=req.version.strip(),
            model_class=req.model_class.strip(),
            checkpoint=checkpoint_path,
            activate=req.activate,
            filename=filename,
        )
        return {
            "version": entry.version,
            "filename": entry.filename,
            "classes": list(entry.classes),
            "unmapped_classes": list(entry.unmapped_classes),
            "active": entry.active,
            "loaded_at": entry.loaded_at.isoformat(),
        }
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    except FileNotFoundError as exc:
        raise HTTPException(404, str(exc))
    except Exception as exc:
        logger.exception("Model load failed")
        raise HTTPException(500, f"Model load failed: {exc}")


@app.post(
    "/models/switch/{version}",
    response_model=ModelSwitchResponse,
    dependencies=[Depends(require_internal_secret)],
)
async def switch_model(version: str):
    try:
        await model_registry.activate(version.strip())
        state = await model_registry.health()
        return ModelSwitchResponse(
            active_version=str(state["active_version"]),
            loaded_versions=list(state["loaded_versions"]),
        )
    except KeyError as exc:
        raise HTTPException(404, str(exc))


@app.post(
    "/models/rollback",
    response_model=ModelActivateResponse,
    dependencies=[Depends(require_internal_secret)],
)
async def rollback_model():
    try:
        entry = await model_registry.rollback()
        return ModelActivateResponse(active=ActiveModelOut(**entry.to_active_payload()))
    except RuntimeError as exc:
        raise HTTPException(400, str(exc))


@app.delete("/models/{version}", dependencies=[Depends(require_internal_secret)])
async def unload_model(version: str, force: bool = False):
    try:
        await model_registry.unload(version.strip(), force=force)
        return {"status": "ok", "unloaded": version}
    except KeyError as exc:
        raise HTTPException(404, str(exc))
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(400, str(exc))


@app.post("/detect", response_model=DetectResponse)
async def detect(
    frame: UploadFile = File(..., description="JPEG or PNG frame"),
    camera_id: str = Form(...),
    timestamp: str = Form(..., description="ISO8601 timestamp"),
    required_ppe: str = Form(
        default=DEFAULT_REQUIRED_PPE,
        description="Comma-separated list of required PPE for this zone",
    ),
    confidence_threshold: float | None = Form(
        default=None,
        description="Optional per-camera confidence override (0.05 - 1.0)",
    ),
    model_version: str | None = Form(
        default=None,
        description="Optional model version override. Defaults to active version.",
    ),
    zone_id: str | None = Form(
        default=None,
        description="Optional zone UUID for cross-camera violation deduplication",
    ),
):
    """Run PPE detection on a single frame.

    - Decodes the upload, runs the detector + compliance check, and updates the
      per-track event lifecycle.
    - Encoding and storage happen only on event finalization (event end), not
      per frame, so /detect stays fast.
    - Returns recently finalized events so the ingestion worker can post one
      violation per real event.
    """
    raw = await frame.read()

    try:
        detected_at = datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
    except ValueError:
        detected_at = datetime.now(timezone.utc)
    if detected_at.tzinfo is None:
        detected_at = detected_at.replace(tzinfo=timezone.utc)

    zone_required = [p.strip() for p in required_ppe.split(",") if p.strip()]
    if confidence_threshold is not None and not (0.05 <= confidence_threshold <= 1.0):
        raise HTTPException(400, "confidence_threshold must be between 0.05 and 1.0")
    if confidence_threshold is None:
        _warn_default_threshold_once(camera_id)

    requested_model_version = model_version.strip() if model_version else None
    try:
        lease = await model_registry.acquire(requested_model_version, camera_id=camera_id)
    except KeyError as exc:
        raise HTTPException(404, str(exc))
    except RuntimeError as exc:
        raise HTTPException(503, str(exc))

    async with _detect_lock_for(camera_id):
        try:
            bgr, raw_detections = await _run_detection(
                lease, raw, camera_id, confidence_threshold,
            )
        except InvalidImageError as e:
            raise HTTPException(400, f"Invalid image: {e}")
        finally:
            await lease.release()
        results: list[ViolationResult] = check_compliance(raw_detections, zone_required)
        record = FrameRecord(detected_at=detected_at, bgr=bgr, results=results)
        await _record_frame_events(camera_id, record, zone_id)

    # Sweeping only this camera keeps one client's clock from finalizing other
    # cameras' events; the background sweeper covers idle cameras.
    ready_for_video = await event_manager.sweep(detected_at, camera_id=camera_id)
    # A clip render takes ~1-2 s; awaiting it here would stall this camera's stream.
    _finalize_in_background(ready_for_video, detected_at)

    started_recent = event_manager.drain_started(detected_at, camera_id=camera_id)
    finalized_recent = event_manager.drain_finalized(detected_at, camera_id=camera_id)

    return DetectResponse(
        camera_id=camera_id,
        timestamp=detected_at.isoformat(),
        model_version=lease.version,
        detections=[
            DetectionOut(
                person_id=r.person_id,
                bbox=r.bbox,
                ppe_status=r.ppe_status,
                violation=r.violation,
                missing_ppe=r.missing_ppe,
                confidence=r.confidence,
            )
            for r in results
        ],
        snapshot_url=None,
        started_events=[
            StartedEventOut(
                id=event.id,
                camera_id=event.camera_id,
                track_id=event.track_id,
                session_id=event.session_id,
                started_at=event.started_at.isoformat(),
                missing_ppe=sorted(event.last_drained_delta_ppe),
                delta_missing_ppe=sorted(event.last_drained_delta_ppe),
                confidence=round(float(event.confidence_max), 3),
                snapshot_url=str(event.snapshot_url),
                identity_fingerprint=fingerprint_uint64_to_hex(event.identity_fingerprint),
            )
            for event in started_recent
            if event.snapshot_url
        ],
        finalized_events=[
            FinalizedEventOut(
                id=event.id,
                camera_id=event.camera_id,
                track_id=event.track_id,
                started_at=event.started_at.isoformat(),
                ended_at=(event.finalized_at or event.last_seen_at).isoformat(),
                missing_ppe=sorted(event.active_missing_ppe),
                confidence=round(float(event.confidence_max), 3),
                snapshot_url=event.snapshot_url,
                video_url=event.video_url,
                thumbnail_url=event.thumbnail_url,
            )
            for event in finalized_recent
        ],
    )


@app.post("/predict", response_model=DetectResponse)
async def predict(
    frame: UploadFile = File(..., description="JPEG or PNG frame"),
    camera_id: str = Form(...),
    timestamp: str = Form(...),
    required_ppe: str = Form(default=DEFAULT_REQUIRED_PPE),
    confidence_threshold: float | None = Form(default=None),
    model_version: str | None = Form(default=None),
    zone_id: str | None = Form(default=None),
):
    return await detect(
        frame=frame,
        camera_id=camera_id,
        timestamp=timestamp,
        required_ppe=required_ppe,
        confidence_threshold=confidence_threshold,
        model_version=model_version,
        zone_id=zone_id,
    )
