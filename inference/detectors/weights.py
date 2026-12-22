"""Weights directory allow-list, filename validation, and startup resolution."""

from __future__ import annotations

import hashlib
import os
from pathlib import Path
from typing import Any

_INFERENCE_ROOT = Path(__file__).resolve().parents[1]


def get_weights_dir() -> Path:
    """Return the resolved WEIGHTS_DIR (default: ``inference/weights``)."""
    raw = os.getenv("WEIGHTS_DIR", "").strip()
    if raw:
        return Path(raw).resolve()
    return (_INFERENCE_ROOT / "weights").resolve()


def validate_weight_filename(filename: str) -> str:
    """Validate that ``filename`` is a plain ``.pt`` filename with no path traversal.

    Raises:
        ValueError: if the filename is empty, contains slashes or ``..``, or
            does not end with ``.pt``.
    """
    cleaned = (filename or "").strip()
    if not cleaned:
        raise ValueError("Model filename must not be empty")
    if "/" in cleaned or "\\" in cleaned or ".." in cleaned:
        raise ValueError(f"Invalid model filename (path traversal not allowed): {cleaned}")
    if Path(cleaned).name != cleaned:
        raise ValueError(f"Invalid model filename: {cleaned}")
    if not cleaned.lower().endswith(".pt"):
        raise ValueError(f"Model filename must end with .pt: {cleaned}")
    return cleaned


def resolve_weight_path(filename: str, weights_dir: Path | None = None) -> Path:
    """Resolve ``filename`` strictly inside ``WEIGHTS_DIR``.

    Raises:
        ValueError: if ``filename`` is invalid or escapes ``WEIGHTS_DIR``.
        FileNotFoundError: if the file does not exist inside ``WEIGHTS_DIR``.
    """
    safe_name = validate_weight_filename(filename)
    base_dir = (weights_dir or get_weights_dir()).resolve()
    candidate = (base_dir / safe_name).resolve()
    if not candidate.is_relative_to(base_dir):
        raise ValueError(f"Model path escapes WEIGHTS_DIR: {safe_name}")
    if not candidate.is_file():
        raise FileNotFoundError(f"Model weight file not found: {safe_name}")
    return candidate


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def list_available_weights(weights_dir: Path | None = None) -> dict[str, Any]:
    """List ``.pt`` files directly inside ``WEIGHTS_DIR`` with size and SHA-256."""
    base_dir = (weights_dir or get_weights_dir()).resolve()
    files: list[dict[str, Any]] = []
    if base_dir.is_dir():
        for entry in sorted(base_dir.iterdir(), key=lambda p: p.name):
            if not entry.is_file():
                continue
            if not entry.name.lower().endswith(".pt"):
                continue
            resolved = entry.resolve()
            if not resolved.is_relative_to(base_dir):
                continue
            stat = resolved.stat()
            files.append(
                {
                    "filename": entry.name,
                    "size_bytes": stat.st_size,
                    "sha256": _sha256_file(resolved),
                }
            )
    return {
        "weights_dir": str(base_dir),
        "files": files,
    }


def resolve_startup_checkpoint() -> tuple[str, str]:
    """Determine startup ``(filename, checkpoint_path)`` in priority order.

    1. ``ACTIVE_MODEL_FILE`` env (filename in ``WEIGHTS_DIR``)
    2. ``model.pt`` in ``WEIGHTS_DIR``
    3. ``inference/model.pt`` fallback
    """
    weights_dir = get_weights_dir()
    active_env = os.getenv("ACTIVE_MODEL_FILE", "").strip()
    if active_env:
        path = resolve_weight_path(active_env, weights_dir=weights_dir)
        return path.name, str(path)

    default_in_weights = (weights_dir / "model.pt").resolve()
    if default_in_weights.is_file() and default_in_weights.is_relative_to(weights_dir):
        return "model.pt", str(default_in_weights)

    bundled = (_INFERENCE_ROOT / "model.pt").resolve()
    if bundled.is_file():
        return "model.pt", str(bundled)

    raise FileNotFoundError(
        f"No startup model found: checked ACTIVE_MODEL_FILE, {weights_dir / 'model.pt'}, and {bundled}",
    )
