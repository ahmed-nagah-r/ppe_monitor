from __future__ import annotations

import os
from typing import Callable

from core.env_util import require_env
from core.logger import get_logger

from .base import PPEDetector
from .weights import resolve_startup_checkpoint

_log = get_logger("inference.factory")

DetectorBuilder = Callable[[str | None], PPEDetector]

_registry: dict[str, DetectorBuilder] = {}
_TRUTHY = {"1", "true", "yes", "on"}


def register(name: str, builder: DetectorBuilder) -> None:
    """Register a detector builder. Last registration wins for the same name."""
    key = name.strip().lower()
    _registry[key] = builder


def unregister(name: str) -> None:
    _registry.pop(name.strip().lower(), None)


def registered() -> list[str]:
    return sorted(_registry.keys())


def build_detector(model_class: str, checkpoint: str | None = None) -> PPEDetector:
    """Build and warm up a detector. Never falls back silently on failure."""
    key = model_class.strip().lower()
    if key not in _registry:
        raise ValueError(
            f"Unknown MODEL_CLASS '{model_class}'. Registered: {registered()}",
        )
    detector = _registry[key](checkpoint)
    detector.warmup()
    return detector


def allow_heuristic_fallback() -> bool:
    return os.getenv("ALLOW_HEURISTIC_FALLBACK", "false").strip().lower() in _TRUTHY


def load_detector() -> PPEDetector:
    """Load the startup detector using ACTIVE_MODEL_FILE -> WEIGHTS_DIR/model.pt -> inference/model.pt."""
    model_class = require_env("MODEL_CLASS").lower()
    checkpoint: str | None = None
    if model_class != "heuristic":
        try:
            _filename, checkpoint = resolve_startup_checkpoint()
        except FileNotFoundError:
            checkpoint = os.getenv("MODEL_CHECKPOINT", "").strip() or None
    try:
        return build_detector(model_class, checkpoint)
    except Exception as exc:
        if allow_heuristic_fallback() and model_class != "heuristic":
            from .heuristic_detector import HeuristicDetector

            _log.error(
                "ALLOW_HEURISTIC_FALLBACK=true: startup detector '%s' (%s) failed to load (%s); "
                "falling back to HeuristicDetector! This is NOT suitable for production.",
                model_class,
                checkpoint,
                exc,
            )
            detector = HeuristicDetector()
            detector.warmup()
            return detector
        raise


def _register_builtin_detectors() -> None:
    """Idempotent: safe to call multiple times."""

    def build_ultralytics(checkpoint: str | None) -> PPEDetector:
        from .ultralytics_detector import UltralyticsDetector

        return UltralyticsDetector(checkpoint=checkpoint)

    def build_heuristic(_checkpoint: str | None) -> PPEDetector:
        from .heuristic_detector import HeuristicDetector

        return HeuristicDetector()

    for alias in (
        "ultralytics",
        "ppe_custom",
        "yolo",
        "yolov5",
        "yolov8",
        "yolov11",
        "yolo11",
        "rtdetr",
    ):
        register(alias, build_ultralytics)
    register("heuristic", build_heuristic)


def _register_entry_point_plugins() -> None:
    try:
        from importlib.metadata import entry_points
    except ImportError:
        return
    try:
        eps = entry_points(group="ppe_monitor.detectors")
    except TypeError:
        # Python 3.9: no group= kwarg; skip external plugins
        return
    for ep in eps:
        try:
            builder = ep.load()
            if callable(builder):
                register(ep.name, builder)
        except Exception as e:
            _log.warning("failed to load detector plugin %s: %s", ep.name, e)


_register_builtin_detectors()
_register_entry_point_plugins()
