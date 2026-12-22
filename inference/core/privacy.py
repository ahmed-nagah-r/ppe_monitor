"""Optional face-blurring privacy filter applied before saving evidence media."""

from __future__ import annotations

import os
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import cv2
import numpy as np

_TRUTHY = {"1", "true", "yes", "on"}
_CASCADE_LOADED = False
_FACE_CASCADE: cv2.CascadeClassifier | None = None


def is_face_blur_enabled() -> bool:
    """Return True when BLUR_FACES env var is enabled (default: false)."""
    return os.getenv("BLUR_FACES", "false").strip().lower() in _TRUTHY


def _get_face_cascade() -> cv2.CascadeClassifier | None:
    global _CASCADE_LOADED, _FACE_CASCADE
    if _CASCADE_LOADED:
        return _FACE_CASCADE
    _CASCADE_LOADED = True
    try:
        haarcascades = getattr(getattr(cv2, "data", None), "haarcascades", None)
        if not haarcascades:
            return None
        cascade_path = Path(haarcascades) / "haarcascade_frontalface_default.xml"
        if not cascade_path.is_file():
            return None
        classifier = cv2.CascadeClassifier(str(cascade_path))
        if classifier.empty():
            return None
        _FACE_CASCADE = classifier
    except Exception:
        _FACE_CASCADE = None
    return _FACE_CASCADE


def _blur_region(img: np.ndarray, x1: int, y1: int, x2: int, y2: int) -> None:
    h, w = img.shape[:2]
    rx1 = max(0, min(w, x1))
    ry1 = max(0, min(h, y1))
    rx2 = max(0, min(w, x2))
    ry2 = max(0, min(h, y2))
    if rx2 <= rx1 or ry2 <= ry1:
        return
    roi = img[ry1:ry2, rx1:rx2]
    kw = max(3, ((rx2 - rx1) // 3) | 1)
    kh = max(3, ((ry2 - ry1) // 3) | 1)
    img[ry1:ry2, rx1:rx2] = cv2.GaussianBlur(roi, (kw, kh), 0)


def blur_faces(
    frame: np.ndarray,
    results: Sequence[Any] | None = None,
    *,
    enabled: bool | None = None,
) -> np.ndarray:
    """Blur detected faces in ``frame`` when enabled.

    Uses OpenCV's bundled Haar frontal-face cascade when available. If the
    cascade is unavailable or detects no faces, falls back to blurring the
    top ~20% of each person bounding box in ``results``.
    """
    should_blur = is_face_blur_enabled() if enabled is None else enabled
    if not should_blur:
        return frame

    out = frame.copy()
    blurred_any = False

    cascade = _get_face_cascade()
    if cascade is not None:
        gray = cv2.cvtColor(out, cv2.COLOR_BGR2GRAY)
        faces = cascade.detectMultiScale(
            gray,
            scaleFactor=1.1,
            minNeighbors=4,
            minSize=(20, 20),
        )
        for (fx, fy, fw, fh) in faces:
            _blur_region(out, int(fx), int(fy), int(fx + fw), int(fy + fh))
            blurred_any = True

    if not blurred_any and results:
        for r in results:
            bbox = getattr(r, "bbox", None)
            if not bbox or len(bbox) < 4:
                continue
            x, y, w, h = (float(bbox[0]), float(bbox[1]), float(bbox[2]), float(bbox[3]))
            head_h = max(1, int(round(h * 0.20)))
            _blur_region(out, int(round(x)), int(round(y)), int(round(x + w)), int(round(y)) + head_h)

    return out
