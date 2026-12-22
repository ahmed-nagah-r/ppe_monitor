from __future__ import annotations

import asyncio
import gc
import os
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from core.logger import get_logger
from detectors.base import PPEDetector
from detectors.factory import build_detector, load_detector
from detectors.weights import resolve_weight_path

logger = get_logger("inference")


def _set_thread_torch_threads(torch_threads: int) -> None:
    try:
        import torch
    except ImportError:
        return
    torch.set_num_threads(torch_threads)


def _detection_executor(torch_threads: int | None = None) -> ThreadPoolExecutor:
    # One thread per detector: ultralytics predictors are not thread-safe.
    if torch_threads is None:
        return ThreadPoolExecutor(max_workers=1, thread_name_prefix="detect")
    return ThreadPoolExecutor(
        max_workers=1,
        thread_name_prefix="detect",
        initializer=_set_thread_torch_threads,
        initargs=(torch_threads,),
    )


@dataclass
class DetectorReplica:
    """One independent copy of a model with its own detection thread and trackers."""

    detector: PPEDetector
    executor: ThreadPoolExecutor = field(repr=False)


@dataclass
class ModelEntry:
    version: str
    model_class: str
    checkpoint: str | None
    detector: PPEDetector
    filename: str | None = None
    classes: list[str] = field(default_factory=list)
    unmapped_classes: list[str] = field(default_factory=list)
    loaded_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))
    active_refs: int = 0
    active: bool = False
    health: str = "ready"
    last_error: str | None = None
    executor: ThreadPoolExecutor = field(default_factory=_detection_executor, repr=False)
    # replicas[0] is always (detector, executor).
    replicas: list[DetectorReplica] = field(default_factory=list, repr=False)
    camera_replicas: dict[str, int] = field(default_factory=dict, repr=False)

    def __post_init__(self) -> None:
        if not self.replicas:
            self.replicas = [DetectorReplica(self.detector, self.executor)]

    def replica_for(self, camera_id: str | None) -> DetectorReplica:
        """Pin each camera to one replica so its ByteTrack state and frame order stay together.

        New cameras go to the replica with the fewest pinned cameras.
        """
        if camera_id is None or len(self.replicas) == 1:
            return self.replicas[0]
        index = self.camera_replicas.get(camera_id)
        if index is None:
            load = Counter(self.camera_replicas.values())
            index = min(range(len(self.replicas)), key=lambda i: load[i])
            self.camera_replicas[camera_id] = index
        return self.replicas[index]

    def reset_tracking(self) -> None:
        for replica in self.replicas:
            replica.detector.reset_tracking()
        self.camera_replicas = {}

    def to_active_payload(self) -> dict[str, Any]:
        return {
            "version": self.version,
            "filename": self.filename or self.version,
            "classes": list(self.classes),
            "unmapped_classes": list(self.unmapped_classes),
        }


class ModelLease:
    """Reference-counted model lease for request-safe hot swapping."""

    def __init__(
        self,
        manager: "ModelRegistry",
        entry: ModelEntry,
        replica: DetectorReplica | None = None,
    ):
        self._manager = manager
        self.entry = entry
        replica = replica or entry.replicas[0]
        self.detector = replica.detector
        self.executor = replica.executor
        self.version = entry.version
        self._released = False

    async def release(self) -> None:
        if self._released:
            return
        self._released = True
        await self._manager.release(self.version)

    async def __aenter__(self) -> "ModelLease":
        return self

    async def __aexit__(self, _exc_type: Any, _exc: Any, _tb: Any) -> None:
        await self.release()


class ModelRegistry:
    def __init__(self, replicas: int = 1, torch_threads: int | None = None):
        self._replica_count = max(1, replicas)
        self._torch_threads = torch_threads
        self._models: dict[str, ModelEntry] = {}
        self._active_version: str | None = None
        self._previous_versions: list[str] = []
        self._lock = asyncio.Lock()

    async def bootstrap_default(self, version: str | None = None) -> None:
        async with self._lock:
            if self._active_version is not None:
                return
            detector = await asyncio.to_thread(load_detector)
            model_class = os.getenv("MODEL_CLASS", "").strip().lower() or "ppe_custom"
            checkpoint = getattr(detector, "checkpoint", None)
            filename = Path(checkpoint).name if checkpoint else None
            resolved_version = version or filename or "default"
            # The heuristic fallback has no checkpoint and nothing worth replicating.
            extra = self._replica_count - 1 if checkpoint else 0
            replicas = [
                self._new_replica(detector),
                *await self._build_replicas(model_class, checkpoint, extra),
            ]
            entry = self._new_entry(
                version=resolved_version,
                model_class=model_class,
                checkpoint=checkpoint,
                filename=filename,
                replicas=replicas,
                active=True,
            )
            self._models[resolved_version] = entry
            self._active_version = resolved_version
            logger.info(
                "Default model bootstrapped: version=%s filename=%s replicas=%d torch_threads=%s",
                resolved_version,
                filename,
                len(entry.replicas),
                self._torch_threads,
            )

    async def load_model(
        self,
        version: str,
        model_class: str,
        checkpoint: str | None = None,
        activate: bool = False,
        filename: str | None = None,
    ) -> ModelEntry:
        async with self._lock:
            if version in self._models:
                raise ValueError(f"Model version already loaded: {version}")

        logger.info(
            "Loading model version=%s class=%s checkpoint=%s",
            version,
            model_class,
            checkpoint or "<env/default>",
        )
        replicas = await self._build_replicas(model_class, checkpoint, self._replica_count)
        try:
            await self._validate_detector(replicas[0].detector)
        except Exception:
            self._release_replicas(replicas)
            raise
        resolved_filename = filename or (Path(checkpoint).name if checkpoint else None)
        entry = self._new_entry(
            version=version,
            model_class=model_class,
            checkpoint=checkpoint,
            filename=resolved_filename,
            replicas=replicas,
        )

        async with self._lock:
            self._models[version] = entry
            if activate:
                self._activate_locked(version)
            logger.info(
                "Model loaded: version=%s active=%s replicas=%d",
                version,
                entry.active,
                len(entry.replicas),
            )
            return entry

    async def activate_filename(
        self,
        filename: str,
        model_class: str | None = None,
    ) -> ModelEntry:
        """Validate ``filename`` inside WEIGHTS_DIR, load if needed, and activate it."""
        weight_path = resolve_weight_path(filename)
        safe_name = weight_path.name

        async with self._lock:
            if safe_name in self._models:
                self._activate_locked(safe_name)
                return self._models[safe_name]

        chosen_class = (model_class or os.getenv("MODEL_CLASS", "").strip() or "ppe_custom").lower()
        if chosen_class == "heuristic":
            chosen_class = "ppe_custom"
        return await self.load_model(
            version=safe_name,
            model_class=chosen_class,
            checkpoint=str(weight_path),
            activate=True,
            filename=safe_name,
        )

    async def activate(self, version: str) -> ModelEntry:
        async with self._lock:
            if version not in self._models:
                raise KeyError(f"Unknown model version: {version}")
            self._activate_locked(version)
            entry = self._models[version]
        logger.info("Activated model version=%s", version)
        return entry

    async def rollback(self) -> ModelEntry:
        async with self._lock:
            while self._previous_versions:
                candidate = self._previous_versions.pop()
                if candidate in self._models:
                    self._activate_locked(candidate)
                    logger.info("Rolled back active model to version=%s", candidate)
                    return self._models[candidate]
            raise RuntimeError("No previous model version available for rollback")

    async def acquire(
        self,
        requested_version: str | None = None,
        camera_id: str | None = None,
    ) -> ModelLease:
        async with self._lock:
            if requested_version is not None and requested_version not in self._models:
                raise KeyError(f"Unknown model version: {requested_version}")
            version = requested_version or self._active_version
            if version is None or version not in self._models:
                raise RuntimeError("No active model available")
            entry = self._models[version]
            entry.active_refs += 1
            replica = entry.replica_for(camera_id)
        return ModelLease(self, entry, replica)

    async def release(self, version: str) -> None:
        async with self._lock:
            entry = self._models.get(version)
            if entry is None:
                return
            entry.active_refs = max(0, entry.active_refs - 1)

    async def unload(self, version: str, force: bool = False) -> None:
        async with self._lock:
            if version not in self._models:
                raise KeyError(f"Unknown model version: {version}")
            if self._active_version == version:
                raise ValueError("Cannot unload active model version")
            entry = self._models[version]
            if entry.active_refs > 0 and not force:
                raise RuntimeError(
                    f"Model {version} still has in-flight requests: {entry.active_refs}"
                )
            del self._models[version]

        self._release_replicas(entry.replicas)
        logger.info("Unloaded model version=%s", version)

    async def list_models(self) -> list[dict[str, Any]]:
        async with self._lock:
            active = self._active_version
            out = []
            for entry in self._models.values():
                out.append(
                    {
                        "version": entry.version,
                        "filename": entry.filename,
                        "model_class": entry.model_class,
                        "checkpoint": entry.checkpoint,
                        "classes": list(entry.classes),
                        "unmapped_classes": list(entry.unmapped_classes),
                        "active": entry.version == active,
                        "active_refs": entry.active_refs,
                        "replicas": len(entry.replicas),
                        "loaded_at": entry.loaded_at.isoformat(),
                        "health": entry.health,
                        "last_error": entry.last_error,
                    }
                )
            out.sort(key=lambda item: item["loaded_at"])
            return out

    async def health(self, version: str | None = None) -> dict[str, Any]:
        async with self._lock:
            if version is None:
                active_entry = (
                    self._models[self._active_version]
                    if self._active_version and self._active_version in self._models
                    else None
                )
                return {
                    "status": "ok" if active_entry else "degraded",
                    "active_version": self._active_version,
                    "loaded_versions": sorted(self._models.keys()),
                    "replicas": {v: len(e.replicas) for v, e in sorted(self._models.items())},
                }
            entry = self._models.get(version)
            if not entry:
                raise KeyError(f"Unknown model version: {version}")
            return {
                "version": entry.version,
                "status": entry.health,
                "active": self._active_version == entry.version,
                "active_refs": entry.active_refs,
                "replicas": len(entry.replicas),
                "loaded_at": entry.loaded_at.isoformat(),
                "last_error": entry.last_error,
            }

    async def shutdown(self) -> None:
        async with self._lock:
            models = list(self._models.values())
            self._models.clear()
            self._active_version = None
            self._previous_versions.clear()
        for entry in models:
            self._release_replicas(entry.replicas)
        logger.info("Model registry shutdown complete")

    def _new_replica(self, detector: PPEDetector) -> DetectorReplica:
        return DetectorReplica(detector, _detection_executor(self._torch_threads))

    async def _build_replicas(
        self,
        model_class: str,
        checkpoint: str | None,
        count: int,
    ) -> list[DetectorReplica]:
        replicas: list[DetectorReplica] = []
        try:
            for _ in range(count):
                detector = await asyncio.to_thread(build_detector, model_class, checkpoint)
                replicas.append(self._new_replica(detector))
        except Exception:
            self._release_replicas(replicas)
            raise
        return replicas

    @staticmethod
    def _new_entry(*, replicas: list[DetectorReplica], **fields: Any) -> ModelEntry:
        primary = replicas[0]
        return ModelEntry(
            detector=primary.detector,
            executor=primary.executor,
            replicas=replicas,
            classes=list(getattr(primary.detector, "classes", [])),
            unmapped_classes=list(getattr(primary.detector, "unmapped_classes", [])),
            **fields,
        )

    def _release_replicas(self, replicas: list[DetectorReplica]) -> None:
        for replica in replicas:
            replica.executor.shutdown(wait=False)
            self._release_detector_resources(replica.detector)

    async def _validate_detector(self, detector: PPEDetector) -> None:
        # Stateless sanity check: must not call track(persist=True).
        await asyncio.to_thread(detector.validate)

    def _activate_locked(self, version: str) -> None:
        if version not in self._models:
            raise KeyError(f"Unknown model version: {version}")
        current = self._active_version
        if current == version:
            return
        if current is not None:
            self._models[current].active = False
            self._previous_versions.append(current)
        entry = self._models[version]
        # Tracks from an earlier active period are stale for every camera and replica.
        entry.reset_tracking()
        entry.active = True
        self._active_version = version

    def _release_detector_resources(self, detector: PPEDetector) -> None:
        # Best effort resource cleanup for CPU/GPU memory.
        try:
            import torch

            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except Exception:
            pass
        del detector
        gc.collect()
