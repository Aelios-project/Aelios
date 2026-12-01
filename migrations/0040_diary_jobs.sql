CREATE TABLE IF NOT EXISTS diary_jobs (
  id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  date_label TEXT NOT NULL,
  phase TEXT NOT NULL DEFAULT 'queued',
  status TEXT NOT NULL DEFAULT 'queued',
  trigger TEXT NOT NULL DEFAULT 'manual',
  lease_token TEXT,
  lease_until TEXT,
  segment_count INTEGER,
  completed_segments INTEGER NOT NULL DEFAULT 0,
  segment_notes_json TEXT,
  known_message_ids_json TEXT,
  existing_draft_json TEXT,
  title TEXT,
  reason TEXT,
  error TEXT,
  model TEXT,
  message_count INTEGER,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_diary_jobs_ns_date_status
  ON diary_jobs (namespace, date_label, status);

CREATE INDEX IF NOT EXISTS idx_diary_jobs_ns_started
  ON diary_jobs (namespace, started_at DESC);
