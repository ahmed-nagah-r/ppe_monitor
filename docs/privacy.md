# Privacy and data protection

PPE Monitor records images of people at work. This page describes what is stored, where, for how
long, who can see it, and how to answer access and erasure requests. Everything runs on your own
hosts: Postgres in the `pgdata` volume and media files in the `media` volume. No third-party
storage or identity provider is involved.

## What is stored

| Data | Where | Contains personal data |
| --- | --- | --- |
| User accounts (`user`) | Postgres | Name, email, role, bcrypt password hash, login-failure counters |
| Violation sessions and events | Postgres | Camera, zone, times, missing PPE, reviewer (`resolved_by`) |
| Identity fingerprints (`identity_fingerprint`, `identity_fp_anchors`) | Postgres | Perceptual hashes used to group detections of the same person |
| Snapshots, thumbnails, clips | `media` volume, `MEDIA_DIR/<camera_id>/` | Images of people |
| Audit trail (`audit_log`) | Postgres | Actor, action, target, client IP, small metadata |
| Webhook secrets | Postgres, AES-256-GCM encrypted with `DATA_ENCRYPTION_KEY` | No |

Set `BLUR_FACES=true` on the inference service to blur faces before images are written.

## Access control

- Media is served only through `GET /api/media/<camera_id>/<file>` and requires a signed-in user
  (Bearer token or `access_token` cookie) or the internal service secret. Paths are validated and
  confined to `MEDIA_DIR`. Responses use `Cache-Control: private`.
- Admins manage users, settings, models, the audit log, exports, erasure, and media purges.
  Supervisors can review violations. A user can read only their own record via `GET /api/users/:id`.
- Sessions are revoked when a user's role changes, the account is deactivated or erased, or a
  password is reset.
- Accounts lock for `AUTH_LOCKOUT_MINUTES` after `AUTH_LOCKOUT_MAX_ATTEMPTS` consecutive failed
  sign-ins. Passwords must be at least `PASSWORD_MIN_LENGTH` characters (minimum 10) and not on
  the common-password denylist.

## Retention

A daily job (`SNAPSHOT_RETENTION_INTERVAL_MS`) enforces these windows. Evidence that a reviewer
has **locked** (`snapshot_locked`) is never pruned automatically.

| Setting | Default | Effect |
| --- | --- | --- |
| `SNAPSHOT_RETENTION_DAYS` | 90 (required) | Clears snapshot and thumbnail URLs on violations, sessions, and events, then deletes the files |
| `VIDEO_RETENTION_DAYS` | same as snapshots | Same for clips |
| `IDENTITY_RETENTION_DAYS` | 30 | Clears identity fingerprints |
| `AUDIT_LOG_RETENTION_DAYS` | 365 | Deletes older audit rows |

Files are deleted only when no other row still references them. Each run that changes anything
writes a `retention.run` audit entry with counts.

Note that the first run after importing old data prunes everything older than the configured
windows. Raise the windows or lock the evidence first if you need to keep it.

## Audit trail

`audit_log` is insert-only: a database trigger rejects updates and deletes, except retention
purges and the erasure step that removes an erased user's link and IP from their entries.
Recorded actions include:

- `auth.login.success` and `auth.login.failure` (with a reason), password change, setup, and reset
- `user.create`, `user.update`, `user.role_change`, `user.delete`, `user.password_reset`,
  `user.export`, `user.erase`
- `violation.resolve`, `violation.bulk_resolve`, `violation.snapshot_lock`, `violation.delete`
- `settings.update`, `model.activate`, `model.rollback`, `model.reconcile`
- `media.access` (sampled: one entry per user and camera folder per `MEDIA_AUDIT_SAMPLE_MINUTES`)
- `media.purge`, `retention.run`

Admins can read it with `GET /api/audit-log`. The endpoint takes `page`, `limit` (up to 200),
`action`, `actor_user_id`, `target_type`, `target_id`, `from`, and `to`.

Application logs mask emails, tokens, bearer headers, and long hex strings, and redact fields
whose names look like passwords, secrets, tokens, cookies, or API keys.

## Data subject requests

**Access.** `GET /api/users/:id/export` (admin) returns a JSON attachment with the user record
(no password hash), their audit entries, and the violations they resolved.

**Erasure.** `POST /api/users/:id/erase` (admin) works as follows:

- The name becomes `Erased user` and the email becomes `erased-<id>@invalid`.
- The password hash and pending tokens are removed, and the account is deactivated.
- All sessions are revoked.
- The user's audit entries lose their client IP.

The row is kept so that `resolved_by` and audit references stay consistent. Admins cannot erase
their own account.

**People on camera.** Detections are not linked to names. To remove footage of a location, use
`POST /api/system/media/purge` (admin) with `{"camera_id": "..."}` or `{"zone_id": "..."}`. Add
`"include_locked": true` to remove locked evidence as well. The purge clears the URLs and deletes
the files. It responds with `{ camera_ids, rows_cleared, files_deleted }` and is audited as
`media.purge`.

## Keys and secrets

- `DATA_ENCRYPTION_KEY` is 32 bytes (64 hex characters) and is required in production.
  `scripts/generate-docker-env.sh` creates one in `backend/.env` if it is missing. Back it up:
  without it, stored webhook secrets cannot be decrypted. Plaintext secrets left over from older
  versions are encrypted automatically at startup.
- `JWT_SECRET`, `PPE_INTERNAL_API_SECRET`, and `POSTGRES_PASSWORD` live only in `.env` files,
  which are git-ignored.
