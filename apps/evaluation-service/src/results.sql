CREATE TABLE IF NOT EXISTS published_result (
  event_id text PRIMARY KEY,
  exam_session_id text NOT NULL,
  scoring_run_id text NOT NULL,
  answer_sheet_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  published_at timestamptz NOT NULL,
  payload jsonb NOT NULL,
  UNIQUE (answer_sheet_id, revision)
);
CREATE INDEX IF NOT EXISTS published_result_session ON published_result (exam_session_id);

CREATE TABLE IF NOT EXISTS notification_outbox (
  event_id text PRIMARY KEY REFERENCES published_result (event_id),
  payload jsonb NOT NULL,
  published_at timestamptz
);
CREATE INDEX IF NOT EXISTS notification_outbox_pending ON notification_outbox (event_id)
  WHERE published_at IS NULL;
