from abc import ABC, abstractmethod
from dataclasses import dataclass
import numpy as np


# Canonical PPE slugs supported by the database constraint and compliance engine.
PPE_CLASSES = ["helmet", "vest", "gloves", "goggles", "boots"]

DEFAULT_CAMERA_ID = "default"


@dataclass
class Detection:
    person_id: str
    bbox: list[float]          # [x, y, w, h]
    ppe_status: dict[str, bool]  # {"helmet": True, "vest": False, ...}
    confidence: float
    violation: bool
    missing_ppe: list[str]


class PPEDetector(ABC):
    """
    Abstract base class for all PPE detection models.
    Swap implementations via MODEL_CLASS env var without touching service logic.
    """

    @abstractmethod
    def detect(
        self,
        frame: np.ndarray,
        confidence_threshold: float | None = None,
        camera_id: str = DEFAULT_CAMERA_ID,
    ) -> list[Detection]:
        """
        Run detection on a single BGR frame.

        Args:
            frame: numpy array of shape (H, W, 3) in BGR format
            camera_id: stream the frame belongs to; tracking detectors keep
                independent tracker state per camera

        Returns:
            List of Detection objects, one per person detected
        """
        ...

    def reset_tracking(self) -> None:
        """Drop all per-camera tracker state (called when this model becomes active)."""
        return None

    @abstractmethod
    def warmup(self) -> None:
        """Run a dummy inference to warm up the model on startup."""
        ...

    def validate(self) -> None:
        """Run a stateless validation pass (must not mutate tracker state)."""
        self.warmup()

    @property
    def classes(self) -> list[str]:
        """Raw class names exposed by the underlying model."""
        return []

    @property
    def unmapped_classes(self) -> list[str]:
        """Raw class names that did not map to person or a supported PPE slug."""
        return []
