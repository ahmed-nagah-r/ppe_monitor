"""Combine multiple PPEDetector instances (hybrid / ensemble models)."""

from __future__ import annotations

import numpy as np

from .base import DEFAULT_CAMERA_ID, Detection, PPEDetector


class CompositeDetector(PPEDetector):
    """Runs several detectors and keeps the highest-confidence Detection per person_id."""

    def __init__(self, members: list[PPEDetector]):
        if not members:
            raise ValueError("CompositeDetector requires at least one member detector")
        self._members = members

    def warmup(self) -> None:
        for member in self._members:
            member.warmup()

    def reset_tracking(self) -> None:
        for member in self._members:
            member.reset_tracking()

    def detect(
        self,
        frame: np.ndarray,
        confidence_threshold: float | None = None,
        camera_id: str = DEFAULT_CAMERA_ID,
    ) -> list[Detection]:
        merged: dict[str, Detection] = {}
        for member in self._members:
            for det in member.detect(frame, confidence_threshold, camera_id):
                existing = merged.get(det.person_id)
                if existing is None or det.confidence > existing.confidence:
                    merged[det.person_id] = det
        return list(merged.values())
