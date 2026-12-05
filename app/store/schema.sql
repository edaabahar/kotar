-- kotar app store. Every change goes through store.mjs and appends to events.
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root TEXT,
  board_dir TEXT,
  config TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,            -- <project>:<kind>:<key>
  project TEXT NOT NULL,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  ver INTEGER NOT NULL DEFAULT 1,
  props TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  UNIQUE (project, kind, key)
);
CREATE INDEX IF NOT EXISTS nodes_kind ON nodes (project, kind);

CREATE TABLE IF NOT EXISTS edges (
  src TEXT NOT NULL,
  dst TEXT NOT NULL,
  kind TEXT NOT NULL,
  props TEXT NOT NULL DEFAULT '{}',
  weight REAL NOT NULL DEFAULT 1,
  PRIMARY KEY (src, dst, kind)
);
CREATE INDEX IF NOT EXISTS edges_dst ON edges (dst, kind);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  host TEXT NOT NULL,
  actor TEXT NOT NULL,
  project TEXT,
  node TEXT,
  op TEXT NOT NULL,               -- node.put, node.patch, node.del, edge.put, edge.del, project.put
  patch TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS events_node ON events (node);
