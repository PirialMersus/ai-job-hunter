PRAGMA foreign_keys = OFF;

CREATE TABLE IF NOT EXISTS jobs_multi_user (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL DEFAULT 'primary',
  dedupe_hash TEXT NOT NULL,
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
  ai_provider TEXT,
  ai_model TEXT,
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
  UNIQUE(dedupe_hash, user_id),
  FOREIGN KEY (source_id) REFERENCES sources(id)
);

INSERT INTO jobs_multi_user (
  id, user_id, dedupe_hash, source_id, external_id, original_url, canonical_url,
  title, company, raw_description, content_hash, category_priority, matched_category_label,
  prefilter_score, location, work_format, employment_type, salary_min, salary_max,
  salary_currency, salary_period, salary_estimated, ukraine_eligible,
  required_technologies_json, required_experience, english_level,
  skills_match_score, hireability_score, job_quality_score, work_life_balance_score,
  ai_analysis_json, ai_provider, ai_model, contacts_json, cover_letter_draft, outreach_message_draft,
  status, notified_instant_at, included_in_digest_at, discovered_at, analyzed_at
)
SELECT
  id, 'primary', dedupe_hash, source_id, external_id, original_url, canonical_url,
  title, company, raw_description, content_hash, category_priority, matched_category_label,
  prefilter_score, location, work_format, employment_type, salary_min, salary_max,
  salary_currency, salary_period, salary_estimated, ukraine_eligible,
  required_technologies_json, required_experience, english_level,
  skills_match_score, hireability_score, job_quality_score, work_life_balance_score,
  ai_analysis_json, ai_provider, ai_model, contacts_json, cover_letter_draft, outreach_message_draft,
  status, notified_instant_at, included_in_digest_at, discovered_at, analyzed_at
FROM jobs;

DROP TABLE jobs;
ALTER TABLE jobs_multi_user RENAME TO jobs;

CREATE INDEX IF NOT EXISTS idx_jobs_user_status_priority ON jobs(user_id, status, category_priority, discovered_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_canonical_url ON jobs(canonical_url);

ALTER TABLE analysis_queue ADD COLUMN user_id TEXT NOT NULL DEFAULT 'primary';
CREATE INDEX IF NOT EXISTS idx_analysis_queue_user_status ON analysis_queue(user_id, status, priority_rank ASC, next_retry_at ASC);

ALTER TABLE job_feedback ADD COLUMN user_id TEXT NOT NULL DEFAULT 'primary';
CREATE INDEX IF NOT EXISTS idx_job_feedback_user_job ON job_feedback(user_id, job_id);

ALTER TABLE suppressed_patterns ADD COLUMN user_id TEXT NOT NULL DEFAULT 'primary';
CREATE INDEX IF NOT EXISTS idx_suppressed_patterns_user ON suppressed_patterns(user_id);

ALTER TABLE notification_logs ADD COLUMN user_id TEXT NOT NULL DEFAULT 'primary';
CREATE INDEX IF NOT EXISTS idx_notification_logs_user ON notification_logs(user_id, notification_type, sent_at DESC);

PRAGMA foreign_keys = ON;
