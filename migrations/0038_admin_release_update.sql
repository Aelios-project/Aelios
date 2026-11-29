-- One-click updates from release bundles (no GitHub). One row: where to install, the sealed
-- Cloudflare token, and the running or last attempt. attempt_id doubles as the proof that the
-- Cloudflare account and Worker named here are this Worker (see src/api/admin/updateRelease.ts).
CREATE TABLE admin_release_update (
  id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT,
  worker TEXT,
  token_enc TEXT,
  updated_at INTEGER,
  attempt_id TEXT,
  running_since INTEGER,
  last_reason TEXT,
  last_target TEXT,
  last_detail TEXT,
  last_at INTEGER
);
