from __future__ import annotations

import os

import numpy as np
import torch
from ultralytics.engine.results import Results
from ultralytics.utils import YAML, IterableSimpleNamespace
from ultralytics.utils.checks import check_yaml

os.environ.setdefault("DETECTION_CONFIDENCE", "0.35")

from detectors.ultralytics_detector import TRACKER_CONFIG, UltralyticsDetector

FRAME_SHAPE = (1080, 1920, 3)
PERSON_A = [100.0, 100.0, 300.0, 600.0]
PERSON_B = [1200.0, 200.0, 1400.0, 700.0]


class _FakeModel:
    """Stands in for YOLO: ``predict`` returns the queued person boxes."""

    def __init__(self) -> None:
        self.next_boxes: list[list[float]] = []

    def predict(self, frame: np.ndarray, conf: float, verbose: bool) -> list[Results]:
        _ = conf, verbose
        rows = [[*xyxy, 0.9, 0.0] for xyxy in self.next_boxes]
        boxes = torch.tensor(rows, dtype=torch.float32).reshape(-1, 6)
        return [Results(orig_img=frame, path="", names={0: "person"}, boxes=boxes)]


def _tracking_detector() -> tuple[UltralyticsDetector, _FakeModel]:
    detector = UltralyticsDetector.__new__(UltralyticsDetector)
    model = _FakeModel()
    detector.model = model
    detector.conf = 0.35
    detector.person_class_id = 0
    detector.ppe_class_ids = {}
    detector._ppe_id_to_slug = {}
    detector._negative_class_to_key = {}
    detector.person_only_mode = True
    detector._tracker_cfg = IterableSimpleNamespace(**YAML.load(check_yaml(TRACKER_CONFIG)))
    detector._trackers = {}
    return detector, model


def _person_ids(
    detector: UltralyticsDetector, model: _FakeModel, camera_id: str, boxes: list[list[float]]
) -> list[str]:
    model.next_boxes = boxes
    frame = np.zeros(FRAME_SHAPE, dtype=np.uint8)
    return [d.person_id for d in detector.detect(frame, camera_id=camera_id)]


def _full_body_box() -> list[float]:
    return [800.0, 60.0, 1100.0, 1020.0]


def _upper_body_box() -> list[float]:
    return [800.0, 40.0, 1100.0, 540.0]


def _heavy_top_crop_box() -> list[float]:
    return [800.0, -1500.0, 1100.0, 1080.0]


def test_full_body_all_regions_visible():
    visible = UltralyticsDetector._visible_body_regions(_full_body_box(), FRAME_SHAPE)
    assert visible == {
        "helmet": True,
        "goggles": True,
        "vest": True,
        "gloves": True,
        "boots": True,
    }


def test_upper_body_boots_not_visible():
    visible = UltralyticsDetector._visible_body_regions(_upper_body_box(), FRAME_SHAPE)
    assert visible["boots"] is False


def test_heavy_top_crop_only_boots_region():
    visible = UltralyticsDetector._visible_body_regions(_heavy_top_crop_box(), FRAME_SHAPE)
    assert visible["boots"] is True
    assert visible["helmet"] is False


def test_effective_confidence_clamping():
    assert UltralyticsDetector._effective_confidence(0.35, None) == 0.35
    assert UltralyticsDetector._effective_confidence(0.35, 0.9) == 0.9
    assert UltralyticsDetector._effective_confidence(0.35, 0.0) == 0.05
    assert UltralyticsDetector._effective_confidence(0.35, 2.0) == 1.0


def test_track_ids_are_namespaced_per_camera():
    detector, model = _tracking_detector()

    ids_a = _person_ids(detector, model, "camA", [PERSON_A])
    ids_b = _person_ids(detector, model, "camB", [PERSON_A])

    assert len(ids_a) == 1 and len(ids_b) == 1
    assert ids_a[0].startswith("trk_camA_")
    assert ids_b[0].startswith("trk_camB_")
    assert ids_a != ids_b, "same raw ByteTrack id on two cameras must not collide"


def test_other_camera_frames_do_not_age_out_tracks():
    detector, model = _tracking_detector()
    first = _person_ids(detector, model, "camA", [PERSON_A])

    # Far more empty frames than track_buffer: a shared tracker would drop camA's track.
    for _ in range(detector._tracker_cfg.track_buffer + 10):
        assert _person_ids(detector, model, "camB", []) == []
    _person_ids(detector, model, "camB", [PERSON_B])

    assert _person_ids(detector, model, "camA", [PERSON_A]) == first


def test_reset_tracking_starts_new_id_namespace():
    detector, model = _tracking_detector()
    before = _person_ids(detector, model, "camA", [PERSON_A])

    detector.reset_tracking()
    after = _person_ids(detector, model, "camA", [PERSON_A])

    assert after[0].startswith("trk_camA_")
    assert after != before, "ids issued after a model switch must not reuse earlier ids"
