"""Local-disk media storage for violation snapshots, thumbnails, and video clips."""

from __future__ import annotations

import re
import uuid
from datetime import datetime
from pathlib import Path

from core.env_util import optional_env

MEDIA_DIR = Path(optional_env("MEDIA_DIR", "media")).resolve()

_SAFE_SEGMENT_RE = re.compile(r"[^A-Za-z0-9._-]+")


def _sanitize_segment(value: str, fallback: str) -> str:
    """Sanitize a path segment to prevent directory traversal or invalid filenames."""
    cleaned = _SAFE_SEGMENT_RE.sub("_", (value or "").strip()).strip("._")
    if not cleaned or cleaned in {".", ".."} or ".." in cleaned:
        return fallback
    return cleaned


async def upload_snapshot(
    media_bytes: bytes,
    camera_id: str,
    detected_at: datetime,
    extension: str = "jpg",
    content_type: str = "image/jpeg",
    stem: str | None = None,
) -> str:
    """Write media bytes to ``MEDIA_DIR/<camera_id>/<stem>.<ext>``.

    Returns:
        Relative API path ``/api/media/<camera_id>/<stem>.<ext>`` served by
        the backend behind authentication.
    """
    _ = content_type  # kept for caller signature compatibility
    ts = detected_at.strftime("%Y%m%d_%H%M%S")
    safe_ext = _sanitize_segment(extension.strip(".").lower(), "jpg")
    safe_camera_id = _sanitize_segment(camera_id, "unknown_camera")
    default_stem = f"{ts}_{uuid.uuid4().hex[:8]}"
    safe_stem = _sanitize_segment(stem, default_stem) if stem else default_stem

    rel_name = f"{safe_camera_id}/{safe_stem}.{safe_ext}"
    target = (MEDIA_DIR / rel_name).resolve()
    if not target.is_relative_to(MEDIA_DIR):
        raise ValueError(f"Refusing to write media outside MEDIA_DIR: {rel_name}")

    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(media_bytes)
    return f"/api/media/{rel_name}"
