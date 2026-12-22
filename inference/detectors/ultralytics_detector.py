"""Ultralytics YOLO-family detector (YOLOv5/v8/v11, RT-DETR weights via ultralytics)."""

from __future__ import annotations

import json
import os
import re
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

try:
    import torch
    from ultralytics import YOLO
    from ultralytics.trackers.byte_tracker import BYTETracker
    from ultralytics.utils import YAML, IterableSimpleNamespace
    from ultralytics.utils.checks import check_yaml
except Exception as import_error:
    YOLO = None
    YOLO_IMPORT_ERROR = import_error
else:
    YOLO_IMPORT_ERROR = None

from core.env_util import require_env
from core.logger import get_logger

from .base import DEFAULT_CAMERA_ID, Detection, PPE_CLASSES, PPEDetector
from .weights import get_weights_dir

_log = get_logger("inference.ultralytics")

_NORMALIZE_RE = re.compile(r"[\s\-]+")
_MULTI_UNDERSCORE_RE = re.compile(r"_+")

SUPPORTED_PPE_SLUGS: tuple[str, ...] = tuple(PPE_CLASSES)
NEGATIVE_PPE_SLUGS: frozenset[str] = frozenset(f"no_{slug}" for slug in SUPPORTED_PPE_SLUGS)
VALID_CANONICAL_TARGETS: frozenset[str] = (
    frozenset({"person"}) | frozenset(SUPPORTED_PPE_SLUGS) | NEGATIVE_PPE_SLUGS
)

DEFAULT_CLASS_ALIASES: dict[str, str] = {
    # Person
    "person": "person",
    "worker": "person",
    "human": "person",
    "people": "person",
    # Positive PPE
    "helmet": "helmet",
    "hardhat": "helmet",
    "hard_hat": "helmet",
    "safety_helmet": "helmet",
    # CHV (Color Helmet and Vest) dataset labels helmets by colour only.
    "blue": "helmet",
    "red": "helmet",
    "white": "helmet",
    "yellow": "helmet",
    "blue_helmet": "helmet",
    "red_helmet": "helmet",
    "white_helmet": "helmet",
    "yellow_helmet": "helmet",
    "vest": "vest",
    "safety_vest": "vest",
    "hi_vis": "vest",
    "hi_vis_vest": "vest",
    "reflective_vest": "vest",
    "high_visibility_vest": "vest",
    "gloves": "gloves",
    "glove": "gloves",
    "safety_gloves": "gloves",
    "goggles": "goggles",
    "glasses": "goggles",
    "safety_glasses": "goggles",
    "safety_goggles": "goggles",
    "eye_protection": "goggles",
    "boots": "boots",
    "boot": "boots",
    "safety_boots": "boots",
    "shoes": "boots",
    "safety_shoes": "boots",
    # Negative PPE
    "no_helmet": "no_helmet",
    "no_hardhat": "no_helmet",
    "no_hard_hat": "no_helmet",
    "no_safety_helmet": "no_helmet",
    "no_vest": "no_vest",
    "no_safety_vest": "no_vest",
    "no_hi_vis": "no_vest",
    "no_reflective_vest": "no_vest",
    "no_gloves": "no_gloves",
    "no_glove": "no_gloves",
    "no_safety_gloves": "no_gloves",
    "no_goggles": "no_goggles",
    "no_glasses": "no_goggles",
    "no_safety_glasses": "no_goggles",
    "no_safety_goggles": "no_goggles",
    "no_boots": "no_boots",
    "no_boot": "no_boots",
    "no_safety_boots": "no_boots",
    "no_shoes": "no_boots",
    "no_safety_shoes": "no_boots",
}


def normalize_class_name(name: str) -> str:
    """Normalize a raw model class name (lowercase, strip, spaces/hyphens -> ``_``)."""
    cleaned = _NORMALIZE_RE.sub("_", str(name).strip().lower())
    return _MULTI_UNDERSCORE_RE.sub("_", cleaned).strip("_")


def load_class_aliases(aliases_file: str | None = None) -> dict[str, str]:
    """Build the class alias map from built-in defaults + optional JSON override."""
    aliases = dict(DEFAULT_CLASS_ALIASES)
    path_str = aliases_file if aliases_file is not None else os.getenv("CLASS_ALIASES_FILE", "").strip()
    if not path_str:
        return aliases
    path = Path(path_str)
    if not path.is_file():
        raise FileNotFoundError(f"CLASS_ALIASES_FILE not found: {path}")
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError("CLASS_ALIASES_FILE must contain a JSON object mapping alias -> canonical name")
    for k, v in raw.items():
        norm_k = normalize_class_name(str(k))
        norm_v = normalize_class_name(str(v))
        if norm_v not in VALID_CANONICAL_TARGETS:
            raise ValueError(
                f"Invalid canonical target '{v}' for alias '{k}'. "
                f"Allowed: {sorted(VALID_CANONICAL_TARGETS)}"
            )
        aliases[norm_k] = norm_v
    return aliases


def map_model_classes(
    names: dict | list | tuple,
    aliases: dict[str, str] | None = None,
) -> tuple[dict[int, str], list[str], int | None, dict[str, list[int]], dict[int, str], list[str]]:
    """Map raw ``model.names`` to person, positive PPE, negative PPE, and unmapped classes.

    Returns:
        ``(raw_names_by_id, raw_class_list, person_class_id, ppe_class_ids, negative_class_to_key, unmapped_classes)``
    """
    alias_map = aliases if aliases is not None else load_class_aliases()
    if isinstance(names, dict):
        raw_by_id = {int(k): str(v).strip() for k, v in sorted(names.items(), key=lambda kv: int(kv[0]))}
    elif isinstance(names, (list, tuple)):
        raw_by_id = {i: str(v).strip() for i, v in enumerate(names)}
    else:
        raw_by_id = {}

    raw_class_list = list(raw_by_id.values())
    person_class_id: int | None = None
    ppe_class_ids: dict[str, list[int]] = {}
    negative_class_to_key: dict[int, str] = {}
    unmapped: list[str] = []

    for cls_id, raw_name in raw_by_id.items():
        norm = normalize_class_name(raw_name)
        canonical = alias_map.get(norm)
        if canonical == "person":
            if person_class_id is None:
                person_class_id = cls_id
        elif canonical in SUPPORTED_PPE_SLUGS:
            ppe_class_ids.setdefault(canonical, []).append(cls_id)
        elif canonical in NEGATIVE_PPE_SLUGS:
            negative_class_to_key[cls_id] = canonical.removeprefix("no_")
        else:
            unmapped.append(raw_name)

    return raw_by_id, raw_class_list, person_class_id, ppe_class_ids, negative_class_to_key, unmapped


def resolve_model_checkpoint(explicit: str | None) -> str:
    """Prefer explicit arg, then ``WEIGHTS_DIR/model.pt``, then ``inference/model.pt``."""
    if explicit is not None and str(explicit).strip():
        return str(explicit).strip()
    env = os.getenv("MODEL_CHECKPOINT", "").strip()
    if env:
        return env
    weights_default = get_weights_dir() / "model.pt"
    if weights_default.is_file():
        return str(weights_default)
    inference_root = Path(__file__).resolve().parents[1]
    bundled = inference_root / "model.pt"
    if bundled.is_file():
        return str(bundled)
    raise RuntimeError(
        "No model checkpoint found in WEIGHTS_DIR or inference/model.pt. "
        "Place a .pt file in inference/weights/ or set ACTIVE_MODEL_FILE.",
    )


PERSON_CLASS_ID = 5
try:
    CONFIDENCE_THRESHOLD = float(require_env("DETECTION_CONFIDENCE"))
except ValueError as exc:
    raise RuntimeError("DETECTION_CONFIDENCE must be a number") from exc
if not (0.0 < CONFIDENCE_THRESHOLD <= 1.0):
    raise RuntimeError("DETECTION_CONFIDENCE must be greater than 0 and at most 1")
GENERIC_MODEL_ASSUME_PPE_MISSING = os.getenv("GENERIC_MODEL_ASSUME_PPE_MISSING", "true").strip().lower() in {
    "1",
    "true",
    "yes",
    "on",
}
TRACKER_CONFIG = "bytetrack.yaml"


@dataclass
class CameraTracker:
    """ByteTrack state for one camera.

    ``namespace`` is unique per tracker instance, so track ids never collide
    across cameras or with ids issued before a model switch / tracker reset.
    """

    tracker: Any
    namespace: str


class UltralyticsDetector(PPEDetector):
    """
    Loads any Ultralytics-compatible checkpoint (`.pt` or hub id).

    Custom PPE-YOLOv11s (AFPN / CA) weights require :mod:`ppe_custom` to be imported
    before construction; this class imports it automatically so ``parse_model``
    matches the trained architecture.
    """

    def __init__(self, checkpoint: str | None = None):
        if YOLO is None:
            raise RuntimeError(f"ultralytics is unavailable: {YOLO_IMPORT_ERROR}")
        import ppe_custom  # noqa: F401 — register custom blocks + parse_model before load

        self.checkpoint = resolve_model_checkpoint(checkpoint)
        self.model = YOLO(self.checkpoint)
        self.conf = CONFIDENCE_THRESHOLD
        self._tracker_cfg = IterableSimpleNamespace(**YAML.load(check_yaml(TRACKER_CONFIG)))
        self._trackers: dict[str, CameraTracker] = {}

        (
            raw_by_id,
            raw_class_list,
            person_id,
            ppe_class_ids,
            negative_class_to_key,
            unmapped,
        ) = map_model_classes(getattr(self.model, "names", {}))

        self.class_names: dict[int, str] = {k: normalize_class_name(v) for k, v in raw_by_id.items()}
        self._raw_classes: list[str] = raw_class_list
        self._unmapped_classes: list[str] = unmapped
        self.person_class_id: int = person_id if person_id is not None else PERSON_CLASS_ID
        self.ppe_class_ids: dict[str, list[int]] = ppe_class_ids
        self._ppe_id_to_slug: dict[int, str] = {
            cls_id: slug
            for slug, ids in ppe_class_ids.items()
            for cls_id in ids
        }
        self._negative_class_to_key: dict[int, str] = negative_class_to_key
        self.person_only_mode = len(self.ppe_class_ids) == 0 and len(self._negative_class_to_key) == 0
        if self.person_only_mode:
            _log.warning(
                "generic detector mode: no PPE classes in checkpoint; person-only policy "
                "(assume missing PPE=%s)",
                GENERIC_MODEL_ASSUME_PPE_MISSING,
            )

    @property
    def classes(self) -> list[str]:
        return list(self._raw_classes)

    @property
    def unmapped_classes(self) -> list[str]:
        return list(self._unmapped_classes)

    def warmup(self) -> None:
        dummy = np.zeros((640, 640, 3), dtype=np.uint8)
        self.model.predict(dummy, conf=self.conf, verbose=False)

    def validate(self) -> None:
        """Non-tracking validation pass so ByteTrack state is never polluted."""
        sample = np.zeros((320, 320, 3), dtype=np.uint8)
        self.model.predict(sample, conf=self.conf, verbose=False)

    def reset_tracking(self) -> None:
        # Rebind rather than clear(): an in-flight detect() keeps its tracker.
        self._trackers = {}

    def _new_tracker(self) -> Any:
        return BYTETracker(args=self._tracker_cfg)

    def _tracker_for(self, camera_id: str) -> CameraTracker:
        trackers = self._trackers
        state = trackers.get(camera_id)
        if state is None:
            state = CameraTracker(
                tracker=self._new_tracker(),
                namespace=f"{camera_id}_{uuid.uuid4().hex[:6]}",
            )
            trackers[camera_id] = state
        return state

    def _apply_tracker(self, result: Any, state: CameraTracker) -> Any:
        """Feed one predict() result through the camera's ByteTrack.

        Mirrors ultralytics' ``on_predict_postprocess_end`` for ByteTrack so the
        output matches ``model.track(persist=True)``, but with per-camera state.
        """
        boxes = result.boxes
        if boxes is None:
            return result
        tracks = state.tracker.update(boxes.cpu().numpy(), result.orig_img)
        if len(tracks) == 0:
            if any(not t.is_activated for t in state.tracker.tracked_stracks):
                return result[:0]
            return result
        tracked = result[tracks[:, -1].astype(int)]
        tracked.update(boxes=torch.as_tensor(tracks[:, :-1]))
        return tracked

    @staticmethod
    def _effective_confidence(base: float, override: float | None) -> float:
        if override is None:
            return base
        return max(0.05, min(1.0, float(override)))

    @staticmethod
    def _region_visible(
        y1: float,
        person_h: float,
        frame_h: float,
        start_ratio: float,
        end_ratio: float,
        min_visible_fraction: float,
    ) -> bool:
        region_top = y1 + person_h * start_ratio
        region_bot = y1 + person_h * end_ratio
        visible_top = max(region_top, 0.0)
        visible_bot = min(region_bot, float(frame_h))
        visible_height = max(0.0, visible_bot - visible_top)
        region_height = max(1e-6, person_h * (end_ratio - start_ratio))
        return (visible_height / region_height) >= min_visible_fraction

    @staticmethod
    def _visible_body_regions(
        person_xyxy: list[float],
        frame_shape: tuple[int, int, int],
    ) -> dict[str, bool]:
        frame_h, frame_w = float(frame_shape[0]), float(frame_shape[1])
        _x1, y1, x2, y2 = person_xyxy
        person_h = max(1.0, y2 - y1)
        person_w = max(1.0, x2 - _x1)

        head_visible = (
            UltralyticsDetector._region_visible(y1, person_h, frame_h, 0.0, 0.22, 0.7)
            and y1 >= 0.0
        )
        torso_visible = UltralyticsDetector._region_visible(
            y1, person_h, frame_h, 0.30, 0.65, 0.7
        )
        hands_region_visible = UltralyticsDetector._region_visible(
            y1, person_h, frame_h, 0.35, 0.70, 0.7
        )
        hands_visible = hands_region_visible and (person_w / max(1.0, frame_w)) >= 0.05
        feet_region_visible = UltralyticsDetector._region_visible(
            y1, person_h, frame_h, 0.72, 1.00, 0.35
        )
        feet_visible = feet_region_visible and y2 >= (frame_h * 0.85)

        return {
            "helmet": head_visible,
            "goggles": head_visible,
            "vest": torso_visible,
            "gloves": hands_visible,
            "boots": feet_visible,
        }

    def detect(
        self,
        frame: np.ndarray,
        confidence_threshold: float | None = None,
        camera_id: str = DEFAULT_CAMERA_ID,
    ) -> list[Detection]:
        conf = self._effective_confidence(self.conf, confidence_threshold)
        results = self.model.predict(frame, conf=conf, verbose=False)
        camera_tracker = self._tracker_for(camera_id)
        detections: list[Detection] = []

        for raw_result in results:
            result = self._apply_tracker(raw_result, camera_tracker)
            boxes = result.boxes
            if boxes is None or len(boxes) == 0:
                continue

            person_boxes = []
            ppe_boxes: list[tuple[list[float], str]] = []
            neg_boxes: list[tuple[list[float], str]] = []

            for box in boxes:
                cls_id = int(box.cls[0])
                conf_b = float(box.conf[0])
                xyxy = box.xyxy[0].tolist()
                xywh = box.xywh[0].tolist()
                track_id_raw = getattr(box, "id", None)
                if track_id_raw is not None:
                    try:
                        track_id = f"trk_{camera_tracker.namespace}_{int(track_id_raw[0])}"
                    except (TypeError, IndexError, ValueError):
                        track_id = None
                else:
                    track_id = None

                if cls_id == self.person_class_id:
                    person_boxes.append({
                        "bbox": xywh,
                        "xyxy": xyxy,
                        "conf": conf_b,
                        "track_id": track_id,
                    })
                elif cls_id in self._negative_class_to_key:
                    neg_boxes.append((xyxy, self._negative_class_to_key[cls_id]))
                elif cls_id in self._ppe_id_to_slug:
                    ppe_boxes.append((xyxy, self._ppe_id_to_slug[cls_id]))

            for person in person_boxes:
                visibility = self._visible_body_regions(person["xyxy"], frame.shape)
                if self.person_only_mode:
                    ppe_status = {}
                    for cls in PPE_CLASSES:
                        if not visibility.get(cls, True):
                            ppe_status[cls] = True
                        else:
                            ppe_status[cls] = False if GENERIC_MODEL_ASSUME_PPE_MISSING else True
                else:
                    ppe_status = {cls: False for cls in PPE_CLASSES}
                px1, py1, px2, py2 = person["xyxy"]

                if not self.person_only_mode:
                    for ppe_xyxy, ppe_class in ppe_boxes:
                        if self._overlaps(ppe_xyxy, [px1, py1, px2, py2]):
                            ppe_status[ppe_class] = True
                    for neg_xyxy, neg_key in neg_boxes:
                        if self._overlaps(neg_xyxy, [px1, py1, px2, py2]):
                            ppe_status[neg_key] = False

                missing = [
                    cls
                    for cls, present in ppe_status.items()
                    if not present and visibility.get(cls, True)
                ]
                cx, cy, w, h = person["bbox"]

                person_id = person["track_id"] or f"trk_unassigned_{uuid.uuid4().hex[:8]}"

                detections.append(Detection(
                    person_id=person_id,
                    bbox=[cx - w / 2, cy - h / 2, w, h],
                    ppe_status=ppe_status,
                    confidence=round(person["conf"], 3),
                    violation=len(missing) > 0,
                    missing_ppe=missing,
                ))

        return detections

    @staticmethod
    def _overlaps(box_a: list[float], box_b: list[float], threshold: float = 0.1) -> bool:
        ax1, ay1, ax2, ay2 = box_a
        bx1, by1, bx2, by2 = box_b

        ix1 = max(ax1, bx1)
        iy1 = max(ay1, by1)
        ix2 = min(ax2, bx2)
        iy2 = min(ay2, by2)

        if ix2 <= ix1 or iy2 <= iy1:
            return False

        inter_area = (ix2 - ix1) * (iy2 - iy1)
        a_area = max((ax2 - ax1) * (ay2 - ay1), 1)
        return (inter_area / a_area) >= threshold


# Backwards compatibility for imports still using the old class name
YOLOv8Detector = UltralyticsDetector
