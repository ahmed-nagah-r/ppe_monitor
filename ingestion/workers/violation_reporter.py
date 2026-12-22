"""POST/PATCH violation lifecycle events from inference to the backend API."""

from __future__ import annotations

import logging
import time
import uuid
from collections import OrderedDict

import httpx

from config.settings import backend_auth_headers, settings
from utils.logger import get_logger, log_with_fields
from workers.result_mapper import normalize_ppe_label

log = get_logger("ingestion.worker")

REPORTED_EVENT_CACHE_MAX = 4096
SHADOW_EVENT_MAP_MAX = 8192


def backend_headers() -> dict[str, str]:
    return {**backend_auth_headers(), "X-Request-Id": str(uuid.uuid4())}


class ViolationReporter:
    """Idempotent forwarding of inference started/finalized events to the backend."""

    def __init__(self) -> None:
        self._posted_event_ids: OrderedDict[str, float] = OrderedDict()
        self._patched_event_ids: OrderedDict[str, float] = OrderedDict()
        self._shadow_to_canonical_event_id: OrderedDict[str, str] = OrderedDict()

    def canonical_event_id(self, event_id: str) -> str:
        return self._shadow_to_canonical_event_id.get(event_id, event_id)

    def _remember_shadow_event(self, shadow_id: str, canonical_id: str) -> None:
        self._shadow_to_canonical_event_id[shadow_id] = canonical_id
        while len(self._shadow_to_canonical_event_id) > SHADOW_EVENT_MAP_MAX:
            self._shadow_to_canonical_event_id.popitem(last=False)

    async def report_started_events(
        self,
        *,
        camera_id: str,
        zone_id: str | None,
        events: list[dict],
    ) -> None:
        headers = backend_headers()

        for event in events:
            event_id = str(event.get("id", "")).strip()
            session_id = str(event.get("session_id", "")).strip()
            snapshot_url = (event.get("snapshot_url") or "").strip()
            if not event_id or not session_id or not snapshot_url:
                continue
            event_camera_id = self._event_camera_id(event, camera_id)
            if event_camera_id is None:
                continue

            delta_raw = event.get("delta_missing_ppe")
            if not isinstance(delta_raw, list) or len(delta_raw) == 0:
                continue

            track_id = str(event.get("track_id", "")).strip()
            fp = str(event.get("identity_fingerprint") or "").strip().lower()

            for label in delta_raw:
                normalized = normalize_ppe_label(str(label))
                if not normalized:
                    continue

                dedupe_key = f"{event_id}:{session_id}:{normalized}"
                if not self._reserve_post(dedupe_key):
                    continue

                payload = {
                    "event_id": event_id,
                    "session_id": session_id,
                    "camera_id": event_camera_id,
                    "track_id": track_id or None,
                    "delta_missing_ppe": [normalized],
                    "snapshot_url": snapshot_url,
                    "confidence": round(float(event.get("confidence", 0) or 0), 3),
                    "detected_at": event.get("started_at"),
                }
                if len(fp) == 16 and all(c in "0123456789abcdef" for c in fp):
                    payload["identity_fingerprint"] = fp

                try:
                    async with httpx.AsyncClient(
                        timeout=settings.backend_report_timeout_sec
                    ) as client:
                        resp = await client.post(
                            f"{settings.backend_url}/violations",
                            json=payload,
                            headers=headers,
                        )
                        if resp.status_code == 200:
                            body = resp.json()
                            if isinstance(body, dict) and body.get("deduplicated"):
                                canon = body.get("canonical_event_id")
                                if isinstance(canon, str) and canon.strip():
                                    self._remember_shadow_event(event_id, canon.strip())
                                if settings.ingestion_log_backend_dedupe:
                                    log_with_fields(
                                        log,
                                        logging.INFO,
                                        "ingestion_backend_violation_dedupe",
                                        {
                                            "dedupe_key": dedupe_key,
                                            "session_id": body.get("session_id"),
                                            "camera_id": event_camera_id,
                                            "zone_id": zone_id,
                                        },
                                    )
                            else:
                                self._posted_event_ids.pop(dedupe_key, None)
                                log.warning(
                                    "backend unexpected 200 for %s: %s",
                                    dedupe_key,
                                    body,
                                )
                        elif resp.status_code == 201:
                            log.debug(
                                "reported %s session=%s type=%s",
                                event_id[:8],
                                session_id[:8],
                                normalized,
                            )
                        else:
                            self._posted_event_ids.pop(dedupe_key, None)
                            log.warning(
                                "backend rejected %s [%s]: %s",
                                dedupe_key,
                                resp.status_code,
                                resp.text,
                            )
                except Exception as e:
                    self._posted_event_ids.pop(dedupe_key, None)
                    log.warning("failed to post %s: %s", dedupe_key, e)

    async def report_finalized_events(
        self, events: list[dict], camera_id: str | None = None
    ) -> None:
        headers = backend_headers()

        for event in events:
            event_id = str(event.get("id", "")).strip()
            if not event_id:
                continue
            if camera_id is not None and self._event_camera_id(event, camera_id) is None:
                continue
            canonical = self.canonical_event_id(event_id)
            if canonical in self._patched_event_ids:
                continue

            video_url = event.get("video_url") or None
            thumbnail_url = event.get("thumbnail_url") or None
            snapshot_url = event.get("snapshot_url") or None
            if not any((video_url, thumbnail_url, snapshot_url)):
                continue

            patch_body: dict = {}
            if video_url:
                patch_body["video_url"] = video_url
            if thumbnail_url:
                patch_body["thumbnail_url"] = thumbnail_url
            if snapshot_url:
                patch_body["snapshot_url"] = snapshot_url

            try:
                async with httpx.AsyncClient(
                    timeout=settings.backend_report_timeout_sec
                ) as client:
                    resp = await client.patch(
                        f"{settings.backend_url}/violations/by-event/"
                        f"{canonical}/media",
                        json=patch_body,
                        headers=headers,
                    )
                    if resp.status_code in (200, 204):
                        self._mark_patched(canonical)
                        log.info(
                            "event %s media patched video=%s thumb=%s",
                            event_id[:8],
                            "yes" if video_url else "no",
                            "yes" if thumbnail_url else "no",
                        )
                    elif resp.status_code == 404:
                        self._mark_patched(canonical)
                        log.warning(
                            "event %s media PATCH 404 (no row); giving up",
                            canonical[:8],
                        )
                    else:
                        log.warning(
                            "backend rejected media patch %s [%s]: %s",
                            event_id[:8],
                            resp.status_code,
                            resp.text,
                        )
            except Exception as e:
                log.warning("media patch failed for %s: %s", event_id[:8], e)

    @staticmethod
    def _event_camera_id(event: dict, job_camera_id: str) -> str | None:
        """Camera that produced ``event``; ``None`` (logged) if it isn't the job's camera."""
        event_camera_id = str(event.get("camera_id") or "").strip() or job_camera_id
        if event_camera_id != job_camera_id:
            log.warning(
                "skipping event %s: camera %s does not match job camera %s",
                str(event.get("id", ""))[:8],
                event_camera_id,
                job_camera_id,
            )
            return None
        return event_camera_id

    def _reserve_post(self, dedupe_key: str) -> bool:
        if dedupe_key in self._posted_event_ids:
            return False
        self._posted_event_ids[dedupe_key] = time.monotonic()
        while len(self._posted_event_ids) > REPORTED_EVENT_CACHE_MAX:
            self._posted_event_ids.popitem(last=False)
        return True

    def _mark_patched(self, event_id: str) -> None:
        self._patched_event_ids[event_id] = time.monotonic()
        while len(self._patched_event_ids) > REPORTED_EVENT_CACHE_MAX:
            self._patched_event_ids.popitem(last=False)
