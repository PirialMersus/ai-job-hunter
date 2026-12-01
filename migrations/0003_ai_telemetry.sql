ALTER TABLE jobs ADD COLUMN ai_provider TEXT;
ALTER TABLE jobs ADD COLUMN ai_model TEXT;

CREATE TABLE IF NOT EXISTS ai_provider_events (
  id TEXT PRIMARY KEY,
  job_id TEXT,
  provider_name TEXT NOT NULL,
  model_name TEXT,
  event_type TEXT NOT NULL CHECK (
    event_type IN ('success', 'error', 'fallback', 'deferred')
  ),
  error_kind TEXT,
  http_status INTEGER,
  message TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ai_events_created ON ai_provider_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_events_provider ON ai_provider_events(provider_name, event_type);
