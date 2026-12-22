import logging

from pydantic import Field, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

# Defaults when env is missing or unparsable (see ingestion/.env.example).
_DEFAULT_RTSP_PROBE_TIMEOUT_SEC = 10.0
_DEFAULT_RTSP_FRAME_TIMEOUT_SEC = 30.0
_DEFAULT_RTSP_RECONNECT_MAX_DELAY_SEC = 60
_DEFAULT_CONNECTION_REPORT_DEBOUNCE_SEC = 5.0
_DEFAULT_WORKER_IDLE_POLL_SEC = 2


def _coerce_bounded_float(
    value: object,
    *,
    default: float,
    min_value: float,
    max_value: float,
) -> float:
    if value is None:
        return default
    if isinstance(value, str):
        stripped = value.strip()
        if not stripped:
            return default
        try:
            parsed = float(stripped)
        except ValueError:
            return default
    elif isinstance(value, (int, float)):
        parsed = float(value)
    else:
        return default
    if parsed != parsed:  # NaN
        return default
    return max(min_value, min(max_value, parsed))


def _coerce_bounded_int(
    value: object,
    *,
    default: int,
    min_value: int,
    max_value: int,
) -> int:
    return int(
        round(
            _coerce_bounded_float(
                value,
                default=float(default),
                min_value=float(min_value),
                max_value=float(max_value),
            )
        )
    )


class Settings(BaseSettings):
    # Redis
    redis_host: str = Field(..., min_length=1, max_length=255)
    redis_port: int = Field(..., ge=1, le=65535)
    redis_password: str = ""

    # Inference service
    inference_url: str = Field(..., min_length=4, max_length=2048)

    # Backend API
    backend_url: str = Field(..., min_length=4, max_length=2048)
    ppe_internal_api_secret: str

    # Ingestion behaviour
    camera_poll_interval: int = Field(..., ge=5, le=3600)
    frame_queue_name: str = Field(..., min_length=1, max_length=128)
    fallback_cameras_json: str = ""
    default_required_ppe: str = Field(..., min_length=1, max_length=512)
    worker_concurrency: int = Field(default=4, ge=1, le=64)
    redis_brpop_timeout_sec: int = Field(..., ge=1, le=120)
    worker_error_sleep_sec: int = Field(..., ge=0, le=120)
    inference_request_timeout_sec: int = Field(..., ge=1, le=300)
    backend_report_timeout_sec: int = Field(..., ge=1, le=120)
    backend_fetch_timeout_sec: int = Field(..., ge=1, le=120)
    heartbeat_interval_sec: int = Field(default=5, ge=1, le=300)
    stream_graceful_shutdown_timeout_sec: int = Field(..., ge=1, le=120)
    violation_cooldown_sec: int = Field(default=30, ge=0, le=3600)
    max_frame_queue_depth: int = Field(default=300, ge=1, le=50_000)
    max_completed_jobs: int = Field(default=5000, ge=1, le=1_000_000)
    max_failed_jobs: int = Field(default=2000, ge=1, le=500_000)
    # Job hashes carry a base64 JPEG (~200 KB); expire them if never consumed.
    frame_job_ttl_sec: int = Field(default=120, ge=5, le=86_400)
    # A queued frame older than this is dropped when a newer frame of the same camera exists (0 = off).
    stale_frame_max_age_sec: float = Field(default=2.0, ge=0.0, le=300.0)
    adaptive_throttle_min_fps: int = Field(default=1, ge=1, le=60)
    adaptive_throttle_max_fps: int = Field(default=12, ge=1, le=60)
    log_level: str = Field(default="INFO", max_length=16)
    log_format: str = Field(default="text", max_length=16)

    # Observability (optional)
    ingestion_log_backend_dedupe: bool = Field(default=False)

    # RTSP connectivity & pipeline idle (optional env — defaults in _DEFAULT_* above)
    rtsp_reconnect_delay: int = Field(..., ge=1, le=3600)
    rtsp_reconnect_max_delay_sec: int = Field(
        default=_DEFAULT_RTSP_RECONNECT_MAX_DELAY_SEC,
        ge=1,
        le=3600,
    )
    rtsp_probe_timeout_sec: float = Field(
        default=_DEFAULT_RTSP_PROBE_TIMEOUT_SEC,
        ge=1.0,
        le=120.0,
    )
    rtsp_frame_timeout_sec: float = Field(
        default=_DEFAULT_RTSP_FRAME_TIMEOUT_SEC,
        ge=2.0,
        le=300.0,
    )
    # Watchdog: kill and restart ffmpeg when an established stream yields no frame for this long.
    rtsp_stall_timeout_sec: float = Field(default=15.0, ge=2.0, le=300.0)
    # ffmpeg/ffprobe RTSP socket I/O timeout.
    rtsp_socket_timeout_sec: float = Field(default=10.0, ge=1.0, le=120.0)
    # A session that streams this long resets the reconnect backoff.
    rtsp_stable_reset_sec: float = Field(default=60.0, ge=1.0, le=3600.0)
    # Decoded frames keep the source aspect ratio, downscaled so the longer side fits this.
    rtsp_max_frame_side: int = Field(default=1280, ge=64, le=4096)
    connection_report_debounce_sec: float = Field(
        default=_DEFAULT_CONNECTION_REPORT_DEBOUNCE_SEC,
        ge=0.5,
        le=60.0,
    )
    worker_idle_poll_sec: int = Field(
        default=_DEFAULT_WORKER_IDLE_POLL_SEC,
        ge=1,
        le=120,
    )
    # Unified video source mode: rtsp | file | webcam
    video_source: str = Field(default="rtsp", max_length=16)
    video_path: str = ""
    rtsp_url: str = ""
    webcam_index: int = Field(default=0, ge=0, le=32)
    video_camera_id: str = "11111111-1111-4111-8111-111111111111"
    video_zone_id: str | None = None
    strict_live_mode: bool = False

    @field_validator("rtsp_probe_timeout_sec", mode="before")
    @classmethod
    def _coerce_rtsp_probe_timeout(cls, v: object) -> float:
        return _coerce_bounded_float(
            v,
            default=_DEFAULT_RTSP_PROBE_TIMEOUT_SEC,
            min_value=1.0,
            max_value=120.0,
        )

    @field_validator("rtsp_frame_timeout_sec", mode="before")
    @classmethod
    def _coerce_rtsp_frame_timeout(cls, v: object) -> float:
        return _coerce_bounded_float(
            v,
            default=_DEFAULT_RTSP_FRAME_TIMEOUT_SEC,
            min_value=2.0,
            max_value=300.0,
        )

    @field_validator("connection_report_debounce_sec", mode="before")
    @classmethod
    def _coerce_connection_report_debounce(cls, v: object) -> float:
        return _coerce_bounded_float(
            v,
            default=_DEFAULT_CONNECTION_REPORT_DEBOUNCE_SEC,
            min_value=0.5,
            max_value=60.0,
        )

    @field_validator("rtsp_reconnect_max_delay_sec", mode="before")
    @classmethod
    def _coerce_rtsp_reconnect_max_delay(cls, v: object) -> int:
        return _coerce_bounded_int(
            v,
            default=_DEFAULT_RTSP_RECONNECT_MAX_DELAY_SEC,
            min_value=1,
            max_value=3600,
        )

    @field_validator("worker_idle_poll_sec", mode="before")
    @classmethod
    def _coerce_worker_idle_poll(cls, v: object) -> int:
        return _coerce_bounded_int(
            v,
            default=_DEFAULT_WORKER_IDLE_POLL_SEC,
            min_value=1,
            max_value=120,
        )

    @field_validator("ingestion_log_backend_dedupe", mode="before")
    @classmethod
    def _coerce_bool_flag(cls, v: object) -> bool:
        if isinstance(v, bool):
            return v
        if v is None:
            return False
        s = str(v).strip().lower()
        return s in ("1", "true", "yes", "on")

    @model_validator(mode="after")
    def validate_video_source(self) -> "Settings":
        source = self.video_source.strip().lower()
        if source not in {"rtsp", "file", "webcam"}:
            raise ValueError("VIDEO_SOURCE must be one of: rtsp, file, webcam")
        self.video_source = source
        if self.strict_live_mode and source != "rtsp":
            raise ValueError("STRICT_LIVE_MODE=true requires VIDEO_SOURCE=rtsp")
        if source == "file" and not self.video_path.strip():
            raise ValueError("VIDEO_PATH is required when VIDEO_SOURCE=file")
        if self.adaptive_throttle_max_fps < self.adaptive_throttle_min_fps:
            raise ValueError("ADAPTIVE_THROTTLE_MAX_FPS must be >= ADAPTIVE_THROTTLE_MIN_FPS")
        secret = self.ppe_internal_api_secret.strip()
        if not secret:
            raise ValueError("PPE_INTERNAL_API_SECRET must be configured")
        if len(secret) < 8:
            raise ValueError("PPE_INTERNAL_API_SECRET must be at least 8 characters")
        self.ppe_internal_api_secret = secret
        lf = self.log_format.strip().lower()
        if lf not in {"text", "json"}:
            raise ValueError("LOG_FORMAT must be text or json")
        self.log_format = lf
        return self

    model_config = SettingsConfigDict(env_file=".env", extra="ignore")


settings = Settings()


def log_connectivity_config(log: logging.Logger) -> None:
    """Log effective RTSP / idle tuning at startup (no secrets)."""
    log.info(
        "connectivity config: rtsp_probe_timeout_sec=%.1f rtsp_frame_timeout_sec=%.1f "
        "rtsp_reconnect_max_delay_sec=%s connection_report_debounce_sec=%.1f "
        "worker_idle_poll_sec=%s rtsp_reconnect_delay_sec=%s rtsp_stall_timeout_sec=%.1f "
        "rtsp_socket_timeout_sec=%.1f rtsp_stable_reset_sec=%.1f rtsp_max_frame_side=%s",
        settings.rtsp_probe_timeout_sec,
        settings.rtsp_frame_timeout_sec,
        settings.rtsp_reconnect_max_delay_sec,
        settings.connection_report_debounce_sec,
        settings.worker_idle_poll_sec,
        settings.rtsp_reconnect_delay,
        settings.rtsp_stall_timeout_sec,
        settings.rtsp_socket_timeout_sec,
        settings.rtsp_stable_reset_sec,
        settings.rtsp_max_frame_side,
    )


def backend_auth_headers() -> dict[str, str]:
    return {"X-PPE-Internal-Api-Secret": settings.ppe_internal_api_secret}
