CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source_type TEXT NOT NULL,
  endpoint_or_token TEXT NOT NULL,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT,
  last_success_at TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  dedupe_hash TEXT NOT NULL UNIQUE,
  source_id TEXT NOT NULL,
  external_id TEXT,
  original_url TEXT NOT NULL,
  canonical_url TEXT NOT NULL,
  title TEXT NOT NULL,
  company TEXT NOT NULL,
  raw_description TEXT NOT NULL,
  content_hash TEXT NOT NULL DEFAULT '',
  category_priority TEXT NOT NULL CHECK (category_priority IN ('A', 'B', 'C')),
  matched_category_label TEXT NOT NULL,
  prefilter_score INTEGER NOT NULL DEFAULT 0,
  location TEXT NOT NULL DEFAULT 'Unknown',
  work_format TEXT NOT NULL DEFAULT 'unknown',
  employment_type TEXT NOT NULL DEFAULT 'unknown',
  salary_min REAL,
  salary_max REAL,
  salary_currency TEXT,
  salary_period TEXT,
  salary_estimated INTEGER NOT NULL DEFAULT 0,
  ukraine_eligible TEXT NOT NULL DEFAULT 'uncertain' CHECK (ukraine_eligible IN ('eligible', 'not_eligible', 'uncertain')),
  required_technologies_json TEXT,
  required_experience TEXT,
  english_level TEXT,
  skills_match_score INTEGER,
  hireability_score INTEGER,
  job_quality_score INTEGER,
  work_life_balance_score INTEGER,
  ai_analysis_json TEXT,
  contacts_json TEXT,
  cover_letter_draft TEXT,
  outreach_message_draft TEXT,
  status TEXT NOT NULL DEFAULT 'queued_for_ai' CHECK (
    status IN (
      'queued_for_ai',
      'analyzed',
      'rejected_prefilter',
      'saved',
      'dismissed',
      'applied_manual'
    )
  ),
  notified_instant_at TEXT,
  included_in_digest_at TEXT,
  discovered_at TEXT NOT NULL DEFAULT (datetime('now')),
  analyzed_at TEXT,
  FOREIGN KEY (source_id) REFERENCES sources(id)
);

CREATE INDEX IF NOT EXISTS idx_jobs_status_priority ON jobs(status, category_priority, discovered_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_canonical_url ON jobs(canonical_url);

CREATE TABLE IF NOT EXISTS analysis_queue (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL UNIQUE,
  priority_rank INTEGER NOT NULL CHECK (priority_rank IN (1, 2, 3)),
  prefilter_score INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'processing', 'completed', 'failed')
  ),
  next_retry_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_analysis_queue_order
  ON analysis_queue(status, priority_rank ASC, prefilter_score DESC, next_retry_at ASC, created_at ASC);

CREATE TABLE IF NOT EXISTS job_feedback (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (
    action IN ('good_job', 'not_suitable', 'save', 'hide_similar')
  ),
  rejection_reason TEXT CHECK (
    rejection_reason IN (
      'salary',
      'technologies',
      'seniority',
      'english',
      'location_restrictions',
      'work_schedule',
      'poor_conditions',
      'other'
    )
  ),
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_job_feedback_job ON job_feedback(job_id, created_at DESC);

CREATE TABLE IF NOT EXISTS suppressed_patterns (
  id TEXT PRIMARY KEY,
  source_feedback_id TEXT NOT NULL,
  company_normalized TEXT,
  title_keywords_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (source_feedback_id) REFERENCES job_feedback(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS task_runs (
  id TEXT PRIMARY KEY,
  run_type TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'partial', 'failed')),
  jobs_discovered INTEGER NOT NULL DEFAULT 0,
  jobs_queued INTEGER NOT NULL DEFAULT 0,
  jobs_analyzed INTEGER NOT NULL DEFAULT 0,
  notifications_sent INTEGER NOT NULL DEFAULT 0,
  error_summary TEXT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS notification_logs (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  notification_type TEXT NOT NULL CHECK (notification_type IN ('instant', 'digest')),
  telegram_message_id TEXT,
  sent_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_unique_type ON notification_logs(job_id, notification_type);

CREATE TABLE IF NOT EXISTS app_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
