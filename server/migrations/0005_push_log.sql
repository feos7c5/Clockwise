-- What the push service answered for every notice of the last days, so the app can show whether its
-- notifications were delivered (and why not).
CREATE TABLE IF NOT EXISTS push_log (
  sub_id TEXT NOT NULL,
  tag TEXT NOT NULL,
  at INTEGER NOT NULL,
  sent_at INTEGER NOT NULL,
  status INTEGER NOT NULL,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS push_log_sub ON push_log (sub_id, sent_at);
