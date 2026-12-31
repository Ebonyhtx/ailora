-- ADR-0120: Device-bound PWA Web Push (VAPID) subscriptions.
-- VAPID private key lives strictly in SealedVault under the isolated 'push' namespace
-- (cred://web_push_vapid_private); this table stores only public browser subscription
-- endpoints/keys and is excluded from backup export/restore.
CREATE TABLE push_subscriptions (
  id            TEXT PRIMARY KEY,
  device_id     TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  endpoint      TEXT NOT NULL UNIQUE,
  p256dh        TEXT NOT NULL,
  auth          TEXT NOT NULL,
  user_agent    TEXT NOT NULL DEFAULT '',
  enabled       INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_error_at TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
) STRICT;

CREATE INDEX idx_push_subscriptions_device
  ON push_subscriptions(device_id, enabled);
