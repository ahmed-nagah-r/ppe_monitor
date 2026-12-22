# Model Weights Directory

Place Ultralytics YOLO `.pt` checkpoint files in this directory so they can be
selected and activated from the PPE Monitor Settings → Model tab (admin only)
or via the `ACTIVE_MODEL_FILE` environment variable.

## Rules
- Only `.pt` files directly inside this directory are listed and loadable.
- Subdirectories and path traversal (`..`, `/`) are rejected.
- In Docker, this folder is mounted read-only at `/app/weights` (`WEIGHTS_DIR=/app/weights`).
- If your custom model uses non-standard class names, you can extend the alias
  map by setting `CLASS_ALIASES_FILE` to a JSON file mapping normalized class
  names to `person`, `helmet`, `vest`, `gloves`, `goggles`, `boots`, or
  `no_<slug>`.
