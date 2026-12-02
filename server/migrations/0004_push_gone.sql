-- Push addresses the push service reported as expired. A device that still uploads to one is told so (410)
-- and subscribes again, instead of the server re-creating a subscription that can never receive anything.
CREATE TABLE IF NOT EXISTS push_gone (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);
