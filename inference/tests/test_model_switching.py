"""Tests for model switching, WEIGHTS_DIR allow-list, secret auth, and class alias mapping."""

from __future__ import annotations

import hashlib
import json
import os
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

os.environ.setdefault("DETECTION_CONFIDENCE", "0.35")

from detectors.base import Detection, PPEDetector
from detectors.factory import build_detector, load_detector, register, unregister
from detectors.manager import ModelRegistry
from detectors.ultralytics_detector import (
    load_class_aliases,
    map_model_classes,
    normalize_class_name,
)
from detectors.weights import (
    list_available_weights,
    resolve_startup_checkpoint,
    resolve_weight_path,
    validate_weight_filename,
)


@dataclass
class _StubDetector(PPEDetector):
    checkpoint: str | None = None
    _classes: list[str] = field(default_factory=lambda: ["helmet", "vest", "person"])
    _unmapped: list[str] = field(default_factory=list)
    validated: bool = False

    @property
    def classes(self) -> list[str]:
        return list(self._classes)

    @property
    def unmapped_classes(self) -> list[str]:
        return list(self._unmapped)

    def warmup(self) -> None:
        return

    def validate(self) -> None:
        self.validated = True

    def detect(self, frame: np.ndarray, confidence_threshold: float | None = None) -> list[Detection]:
        _ = frame, confidence_threshold
        return []


# ── Alias mapping ─────────────────────────────────────────────────────────────
def test_normalize_class_name():
    assert normalize_class_name("  Hard-Hat  ") == "hard_hat"
    assert normalize_class_name("NO-Safety Vest") == "no_safety_vest"
    assert normalize_class_name("Hi   Vis") == "hi_vis"


def test_map_model_classes_aliases_and_unmapped():
    names = {
        0: "Hardhat",
        1: "NO-Hardhat",
        2: "Safety Vest",
        3: "NO-Safety Vest",
        4: "Worker",
        5: "Safety Glasses",
        6: "Glove",
        7: "Safety Boots",
        8: "Forklift",
    }
    _raw_by_id, raw_list, person_id, ppe_ids, neg_map, unmapped = map_model_classes(names)

    assert raw_list == list(names.values())
    assert person_id == 4  # Found by name ("Worker"), not hardcoded index 5
    assert ppe_ids == {
        "helmet": [0],
        "vest": [2],
        "goggles": [5],
        "gloves": [6],
        "boots": [7],
    }
    assert neg_map == {1: "helmet", 3: "vest"}
    assert unmapped == ["Forklift"]


def test_map_model_classes_chv_colour_helmets():
    names = {0: "person", 1: "vest", 2: "blue", 3: "red", 4: "white", 5: "yellow"}
    _, _, person_id, ppe_ids, neg_map, unmapped = map_model_classes(names)

    assert person_id == 0
    assert ppe_ids == {"vest": [1], "helmet": [2, 3, 4, 5]}
    assert neg_map == {}
    assert unmapped == []


def test_load_class_aliases_json_override(tmp_path: Path):
    override_file = tmp_path / "aliases.json"
    override_file.write_text(json.dumps({"yellow-cap": "helmet", "no-cap": "no_helmet"}), encoding="utf-8")

    aliases = load_class_aliases(str(override_file))
    assert aliases["yellow_cap"] == "helmet"
    assert aliases["no_cap"] == "no_helmet"

    names = {0: "yellow-cap", 1: "no-cap", 2: "person"}
    _, _, person_id, ppe_ids, neg_map, unmapped = map_model_classes(names, aliases=aliases)
    assert person_id == 2
    assert ppe_ids == {"helmet": [0]}
    assert neg_map == {1: "helmet"}
    assert unmapped == []


# ── Filename validation & traversal rejection ─────────────────────────────────
@pytest.mark.parametrize(
    "bad_name",
    [
        "",
        "   ",
        "../model.pt",
        "..\\model.pt",
        "sub/model.pt",
        "/etc/passwd.pt",
        "model.bin",
        "model.pth",
        "model",
    ],
)
def test_validate_weight_filename_rejects_bad_names(bad_name: str):
    with pytest.raises(ValueError):
        validate_weight_filename(bad_name)


def test_resolve_weight_path_and_list_available(tmp_path: Path):
    weights_dir = tmp_path / "weights"
    weights_dir.mkdir()
    pt_file = weights_dir / "custom_v1.pt"
    payload = b"fake-pt-weights-bytes"
    pt_file.write_bytes(payload)
    (weights_dir / "README.md").write_text("ignore me", encoding="utf-8")

    resolved = resolve_weight_path("custom_v1.pt", weights_dir=weights_dir)
    assert resolved == pt_file.resolve()

    with pytest.raises(FileNotFoundError):
        resolve_weight_path("missing.pt", weights_dir=weights_dir)

    listing = list_available_weights(weights_dir=weights_dir)
    assert listing["weights_dir"] == str(weights_dir.resolve())
    assert len(listing["files"]) == 1
    assert listing["files"][0] == {
        "filename": "custom_v1.pt",
        "size_bytes": len(payload),
        "sha256": hashlib.sha256(payload).hexdigest(),
    }


def test_startup_selection_order(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    weights_dir = tmp_path / "weights"
    weights_dir.mkdir()
    (weights_dir / "model.pt").write_bytes(b"default")
    (weights_dir / "alt.pt").write_bytes(b"alt")
    monkeypatch.setenv("WEIGHTS_DIR", str(weights_dir))

    # 1. ACTIVE_MODEL_FILE takes priority
    monkeypatch.setenv("ACTIVE_MODEL_FILE", "alt.pt")
    name, path = resolve_startup_checkpoint()
    assert name == "alt.pt"
    assert Path(path) == (weights_dir / "alt.pt").resolve()

    # 2. Without ACTIVE_MODEL_FILE, falls back to WEIGHTS_DIR/model.pt
    monkeypatch.delenv("ACTIVE_MODEL_FILE", raising=False)
    name, path = resolve_startup_checkpoint()
    assert name == "model.pt"
    assert Path(path) == (weights_dir / "model.pt").resolve()


# ── No silent heuristic fallback ──────────────────────────────────────────────
def test_no_silent_fallback_on_explicit_build(monkeypatch: pytest.MonkeyPatch):
    def _broken_builder(_cp: str | None) -> PPEDetector:
        raise RuntimeError("corrupt checkpoint")

    register("_broken_test_model", _broken_builder)
    try:
        with pytest.raises(RuntimeError, match="corrupt checkpoint"):
            build_detector("_broken_test_model", "bad.pt")

        monkeypatch.setenv("MODEL_CLASS", "_broken_test_model")
        monkeypatch.setenv("ALLOW_HEURISTIC_FALLBACK", "false")
        with pytest.raises(RuntimeError, match="corrupt checkpoint"):
            load_detector()

        monkeypatch.setenv("ALLOW_HEURISTIC_FALLBACK", "true")
        det = load_detector()
        assert det.__class__.__name__ == "HeuristicDetector"
    finally:
        unregister("_broken_test_model")


# ── API secret auth + activate / rollback contract ────────────────────────────
def test_models_routes_secret_auth_and_activate_rollback(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    weights_dir = tmp_path / "weights"
    weights_dir.mkdir()
    (weights_dir / "m1.pt").write_bytes(b"weights-1")
    (weights_dir / "m2.pt").write_bytes(b"weights-2")

    monkeypatch.setenv("WEIGHTS_DIR", str(weights_dir))
    monkeypatch.setenv("MODEL_CLASS", "ppe_custom")

    import api.main as api_main

    fresh_registry = ModelRegistry()
    monkeypatch.setattr(api_main, "model_registry", fresh_registry)

    def _stub_build(_model_class: str, checkpoint: str | None) -> PPEDetector:
        fname = Path(checkpoint).name if checkpoint else "none"
        if fname == "m2.pt":
            return _StubDetector(
                checkpoint=checkpoint,
                _classes=["Hardhat", "Safety Vest", "Worker", "Cone"],
                _unmapped=["Cone"],
            )
        return _StubDetector(
            checkpoint=checkpoint,
            _classes=["helmet", "vest", "person"],
            _unmapped=[],
        )

    monkeypatch.setattr("detectors.manager.build_detector", _stub_build)

    client = TestClient(api_main.app, raise_server_exceptions=False)

    # /health is open without secret
    assert client.get("/health").status_code == 200

    # When PPE_INTERNAL_API_SECRET is unset -> 503
    monkeypatch.delenv("PPE_INTERNAL_API_SECRET", raising=False)
    assert client.get("/models/available").status_code == 503
    assert client.get("/models").status_code == 503
    assert client.post("/models/activate", json={"filename": "m1.pt"}).status_code == 503

    # When secret is set -> missing/wrong header returns 401
    monkeypatch.setenv("PPE_INTERNAL_API_SECRET", "super-secret-value")
    assert client.get("/models/available").status_code == 401
    assert client.get("/models/available", headers={"X-Internal-Secret": "wrong"}).status_code == 401

    headers = {"X-Internal-Secret": "super-secret-value"}

    # GET /models/available
    resp = client.get("/models/available", headers=headers)
    assert resp.status_code == 200
    body = resp.json()
    assert body["weights_dir"] == str(weights_dir.resolve())
    assert [f["filename"] for f in body["files"]] == ["m1.pt", "m2.pt"]

    # Bad filename -> 400
    assert client.post("/models/activate", json={"filename": "../m1.pt"}, headers=headers).status_code == 400
    # Missing file -> 404
    assert client.post("/models/activate", json={"filename": "nope.pt"}, headers=headers).status_code == 404

    # Activate m1.pt
    r1 = client.post("/models/activate", json={"filename": "m1.pt"}, headers=headers)
    assert r1.status_code == 200
    assert r1.json() == {
        "active": {
            "version": "m1.pt",
            "filename": "m1.pt",
            "classes": ["helmet", "vest", "person"],
            "unmapped_classes": [],
        }
    }

    # Activate m2.pt
    r2 = client.post("/models/activate", json={"filename": "m2.pt"}, headers=headers)
    assert r2.status_code == 200
    assert r2.json() == {
        "active": {
            "version": "m2.pt",
            "filename": "m2.pt",
            "classes": ["Hardhat", "Safety Vest", "Worker", "Cone"],
            "unmapped_classes": ["Cone"],
        }
    }

    # GET /models includes filename, classes, unmapped_classes, active
    listed = client.get("/models", headers=headers).json()["models"]
    by_ver = {m["version"]: m for m in listed}
    assert by_ver["m2.pt"]["active"] is True
    assert by_ver["m2.pt"]["unmapped_classes"] == ["Cone"]
    assert by_ver["m1.pt"]["active"] is False

    # POST /models/rollback -> back to m1.pt with exact active shape
    rb = client.post("/models/rollback", headers=headers)
    assert rb.status_code == 200
    assert rb.json() == {
        "active": {
            "version": "m1.pt",
            "filename": "m1.pt",
            "classes": ["helmet", "vest", "person"],
            "unmapped_classes": [],
        }
    }
