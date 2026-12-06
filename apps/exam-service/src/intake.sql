CREATE TABLE IF NOT EXISTS received_sheet (
  answer_sheet_id text PRIMARY KEY,
  exam_session_id text NOT NULL,
  uploaded_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS received_sheet_session ON received_sheet (exam_session_id);
