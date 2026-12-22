"""Tests for optional face-blur privacy filter."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import pytest

from core import privacy


@dataclass
class _DummyResult:
    bbox: list[float]


def _make_patterned_frame() -> np.ndarray:
    """Create a high-contrast checkerboard frame so Gaussian blur visibly changes pixels."""
    frame = np.zeros((200, 200, 3), dtype=np.uint8)
    frame[::2, ::2] = 255
    frame[1::2, 1::2] = 255
    return frame


def test_blur_faces_disabled_by_default(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("BLUR_FACES", raising=False)
    assert privacy.is_face_blur_enabled() is False

    frame = _make_patterned_frame()
    out = privacy.blur_faces(frame, [_DummyResult(bbox=[20, 20, 100, 150])])
    assert np.array_equal(out, frame)


def test_blur_faces_fallback_blurs_top_20_percent_when_cascade_unavailable(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setenv("BLUR_FACES", "true")
    monkeypatch.setattr(privacy, "_get_face_cascade", lambda: None)

    frame = _make_patterned_frame()
    original = frame.copy()
    # Person bbox: x=20..120, y=20..170 (h=150 -> top 20% = 30px -> y=20..50)
    out = privacy.blur_faces(frame, [_DummyResult(bbox=[20.0, 20.0, 100.0, 150.0])])

    # Input frame must not be mutated
    assert np.array_equal(frame, original)
    # Top 20% region must be modified (blurred)
    assert not np.array_equal(out[20:50, 20:120], original[20:50, 20:120])
    # Lower body region must remain untouched
    assert np.array_equal(out[80:170, 20:120], original[80:170, 20:120])


def test_blur_faces_uses_cascade_when_face_detected(monkeypatch: pytest.MonkeyPatch):
    class _FakeCascade:
        def detectMultiScale(self, *_args, **_kwargs):
            return np.array([[40, 30, 50, 50]])

    monkeypatch.setenv("BLUR_FACES", "true")
    monkeypatch.setattr(privacy, "_get_face_cascade", lambda: _FakeCascade())

    frame = _make_patterned_frame()
    out = privacy.blur_faces(frame, [])

    assert not np.array_equal(out[30:80, 40:90], frame[30:80, 40:90])
    assert np.array_equal(out[120:180, 120:180], frame[120:180, 120:180])
