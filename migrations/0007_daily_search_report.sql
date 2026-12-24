ALTER TABLE task_runs ADD COLUMN jobs_pruned INTEGER;
CREATE INDEX idx_task_runs_report ON task_runs(finished_at, run_type);
CREATE TABLE daily_search_reports (
  report_date TEXT PRIMARY KEY NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('reserved','sent','retry','unknown','rejected')),
  retry_at INTEGER NOT NULL DEFAULT 0
);
INSERT INTO app_settings(setting_key,setting_value)
VALUES ('daily_search_report_enabled_at', datetime('now'));
