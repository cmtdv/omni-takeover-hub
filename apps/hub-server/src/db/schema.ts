export const schema = `
  CREATE TABLE IF NOT EXISTS devices (
    device_id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('cloud-browser', 'android-phone', 'ios-phone')),
    agent_name TEXT,
    tags_json TEXT NOT NULL,
    stream_width INTEGER NOT NULL CHECK (stream_width >= 0),
    stream_height INTEGER NOT NULL CHECK (stream_height >= 0),
    stream_fps REAL NOT NULL CHECK (stream_fps >= 0),
    stream_transport TEXT NOT NULL CHECK (stream_transport IN (
      'cdp-screencast', 'scrcpy-h264', 'airplay-uxplay', 'uvc-capture', 'wda-mjpeg'
    )),
    last_seen_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS credential_metadata (
    credential_id TEXT PRIMARY KEY NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('1password-service-account', 'apple-passwords-dpapi')),
    label TEXT NOT NULL,
    allowed_origins_json TEXT NOT NULL,
    allowed_app_ids_json TEXT NOT NULL,
    username_hint TEXT NOT NULL,
    has_totp INTEGER NOT NULL CHECK (has_totp IN (0, 1)),
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS autofill_policies (
    rule_id TEXT PRIMARY KEY NOT NULL,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    agent_pattern TEXT NOT NULL,
    device_pattern TEXT NOT NULL,
    target_identifier TEXT NOT NULL,
    credential_id TEXT NOT NULL REFERENCES credential_metadata(credential_id),
    auto_submit INTEGER NOT NULL CHECK (auto_submit IN (0, 1)),
    max_consecutive_failures INTEGER NOT NULL CHECK (max_consecutive_failures > 0)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS intervention_events (
    event_id TEXT PRIMARY KEY NOT NULL,
    device_id TEXT NOT NULL REFERENCES devices(device_id),
    severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
    reason TEXT NOT NULL CHECK (reason IN (
      'unknown_credential', 'circuit_breaker_tripped', 'captcha_detected', 'agent_requested'
    )),
    target_identifier TEXT NOT NULL,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  ) STRICT;

  CREATE TABLE IF NOT EXISTS recent_auth_failures (
    device_id TEXT NOT NULL REFERENCES devices(device_id),
    target_identifier TEXT NOT NULL,
    failed_at_ms INTEGER NOT NULL,
    PRIMARY KEY (device_id, target_identifier)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS pending_auth_attempts (
    device_id TEXT PRIMARY KEY NOT NULL REFERENCES devices(device_id),
    target_identifier TEXT NOT NULL,
    started_at_ms INTEGER NOT NULL,
    failure_limit INTEGER NOT NULL CHECK (failure_limit > 0)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS audit_logs (
    audit_id INTEGER PRIMARY KEY,
    device_id TEXT NOT NULL REFERENCES devices(device_id),
    action TEXT NOT NULL CHECK (action IN ('autofill', 'takeover_acquire', 'takeover_release')),
    outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'denied', 'failed', 'expired')),
    created_at TEXT NOT NULL
  ) STRICT;
`;
