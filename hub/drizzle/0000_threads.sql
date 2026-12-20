CREATE TABLE threads (
  project TEXT NOT NULL,
  id TEXT NOT NULL,
  updated TEXT NOT NULL,
  revision INTEGER NOT NULL,
  document TEXT NOT NULL,
  PRIMARY KEY (project, id)
);
CREATE INDEX threads_updated ON threads (project, updated DESC);
