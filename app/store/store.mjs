// The kotar store: projects, graph nodes and edges, and an append-only event log, in one SQLite file.
// Every write goes through here so it lands in `events` (history, live updates, sync).
// Run node with --experimental-sqlite on Node 22.12 (built in, no dependency).
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'schema.sql'), 'utf8');

export const defaultDbPath = () => process.env.KOTAR_DB || path.join(os.homedir(), '.kotar', 'kotar.db');
export const nodeId = (project, kind, key) => `${project}:${kind}:${key}`;

export class Conflict extends Error {
  constructor(id, expected, actual) {
    super(`${id}: version ${expected} is stale, now ${actual}`);
    this.id = id;
    this.ver = actual;
  }
}

// Keys whose value changed between two props objects; a removed key maps to null.
export const diff = (before, after) => {
  const out = {};
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = JSON.stringify(before[k]);
    const b = JSON.stringify(after[k]);
    if (a !== b) out[k] = after[k] === undefined ? null : after[k];
  }
  return out;
};

export function openStore(file = defaultDbPath(), { host = os.hostname() } = {}) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA);

  const now = () => new Date().toISOString();
  const q = {
    event: db.prepare('INSERT INTO events (at, host, actor, project, node, op, patch) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    getNode: db.prepare('SELECT * FROM nodes WHERE id = ?'),
    insNode: db.prepare('INSERT INTO nodes (id, project, kind, key, ver, props, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)'),
    updNode: db.prepare('UPDATE nodes SET props = ?, ver = ver + 1, updated_at = ? WHERE id = ?'),
    delNode: db.prepare('DELETE FROM nodes WHERE id = ?'),
    delNodeEdges: db.prepare('DELETE FROM edges WHERE src = ? OR dst = ?'),
    nodes: db.prepare('SELECT * FROM nodes WHERE project = ? AND kind = ? ORDER BY key'),
    allNodes: db.prepare('SELECT * FROM nodes WHERE project = ? ORDER BY kind, key'),
    getEdge: db.prepare('SELECT * FROM edges WHERE src = ? AND dst = ? AND kind = ?'),
    putEdge: db.prepare(`INSERT INTO edges (src, dst, kind, props, weight) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (src, dst, kind) DO UPDATE SET props = excluded.props, weight = excluded.weight`),
    delEdge: db.prepare('DELETE FROM edges WHERE src = ? AND dst = ? AND kind = ?'),
    from: db.prepare('SELECT * FROM edges WHERE src = ? ORDER BY kind, dst'),
    to: db.prepare('SELECT * FROM edges WHERE dst = ? ORDER BY kind, src'),
    projEdges: db.prepare(`SELECT e.* FROM edges e JOIN nodes n ON n.id = e.src WHERE n.project = ? ORDER BY e.src, e.kind, e.dst`),
    since: db.prepare('SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?'),
    getProject: db.prepare('SELECT * FROM projects WHERE id = ?'),
    putProject: db.prepare(`INSERT INTO projects (id, name, root, board_dir, config) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET name = excluded.name, root = excluded.root, board_dir = excluded.board_dir, config = excluded.config`),
    projects: db.prepare('SELECT * FROM projects ORDER BY id'),
    lastBeat: db.prepare(`SELECT at, patch FROM events WHERE project = ? AND op = 'session.heartbeat' AND json_extract(patch, '$.session') = ?
      ORDER BY seq DESC LIMIT 1`),
  };

  const row = (r) => r && { ...r, props: JSON.parse(r.props) };
  const edge = (r) => r && { ...r, props: JSON.parse(r.props) };
  const log = (actor, project, node, op, patch) =>
    q.event.run(now(), host, actor, project ?? null, node ?? null, op, JSON.stringify(patch));

  let depth = 0;
  // Runs fn in one transaction; nested calls join the outer one.
  const tx = (fn) => {
    if (depth > 0) return fn();
    db.exec('BEGIN IMMEDIATE');
    depth++;
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    } finally {
      depth--;
    }
  };

  const store = {
    db,
    host,
    tx,
    close: () => db.close(),

    putProject({ id, name = id, root = null, board_dir = null, config = {} }, { actor = 'kotar' } = {}) {
      tx(() => {
        q.putProject.run(id, name, root, board_dir, JSON.stringify(config));
        log(actor, id, null, 'project.put', { name, root, board_dir, config });
      });
    },
    project: (id) => {
      const p = q.getProject.get(id);
      return p && { ...p, config: JSON.parse(p.config) };
    },
    projects: () => q.projects.all().map((p) => ({ ...p, config: JSON.parse(p.config) })),

    getNode: (id) => row(q.getNode.get(id)),
    nodes: (project, kind) => (kind ? q.nodes.all(project, kind) : q.allNodes.all(project)).map(row),

    // Creates the node or replaces its props. No event when nothing changed. `ver`, when given, must match.
    putNode({ project, kind, key, props = {} }, { actor = 'kotar', ver } = {}) {
      const id = nodeId(project, kind, key);
      return tx(() => {
        const cur = row(q.getNode.get(id));
        if (!cur) {
          q.insNode.run(id, project, kind, key, JSON.stringify(props), now());
          log(actor, project, id, 'node.put', props);
          return store.getNode(id);
        }
        if (ver !== undefined && ver !== cur.ver) throw new Conflict(id, ver, cur.ver);
        const change = diff(cur.props, props);
        if (Object.keys(change).length === 0) return cur;
        q.updNode.run(JSON.stringify(props), now(), id);
        log(actor, project, id, 'node.patch', change);
        return store.getNode(id);
      });
    },

    // Merges `patch` into the node's props (null removes a key). `ver`, when given, must match.
    patchNode(id, patch, { actor = 'kotar', ver } = {}) {
      return tx(() => {
        const cur = row(q.getNode.get(id));
        if (!cur) throw new Error(`no node ${id}`);
        if (ver !== undefined && ver !== cur.ver) throw new Conflict(id, ver, cur.ver);
        const next = { ...cur.props };
        for (const [k, v] of Object.entries(patch)) {
          if (v === null) delete next[k];
          else next[k] = v;
        }
        const change = diff(cur.props, next);
        if (Object.keys(change).length === 0) return cur;
        q.updNode.run(JSON.stringify(next), now(), id);
        log(actor, cur.project, id, 'node.patch', change);
        return store.getNode(id);
      });
    },

    delNode(id, { actor = 'kotar' } = {}) {
      tx(() => {
        const cur = q.getNode.get(id);
        if (!cur) return;
        q.delNodeEdges.run(id, id);
        q.delNode.run(id);
        log(actor, cur.project, id, 'node.del', {});
      });
    },

    link(src, dst, kind, { props = {}, weight = 1, actor = 'kotar' } = {}) {
      tx(() => {
        const cur = edge(q.getEdge.get(src, dst, kind));
        if (cur && cur.weight === weight && JSON.stringify(cur.props) === JSON.stringify(props)) return;
        q.putEdge.run(src, dst, kind, JSON.stringify(props), weight);
        log(actor, src.split(':')[0], src, 'edge.put', { dst, kind, props, weight });
      });
    },
    unlink(src, dst, kind, { actor = 'kotar' } = {}) {
      tx(() => {
        if (!q.getEdge.get(src, dst, kind)) return;
        q.delEdge.run(src, dst, kind);
        log(actor, src.split(':')[0], src, 'edge.del', { dst, kind });
      });
    },
    // Makes `src`'s edges of `kind` exactly `dsts` (one event per added or removed edge).
    setLinks(src, kind, dsts, opts = {}) {
      tx(() => {
        const want = new Set(dsts);
        for (const e of q.from.all(src)) if (e.kind === kind && !want.has(e.dst)) store.unlink(src, e.dst, kind, opts);
        for (const d of want) store.link(src, d, kind, opts);
      });
    },
    edgesFrom: (id, kind) => q.from.all(id).map(edge).filter((e) => !kind || e.kind === kind),
    edgesTo: (id, kind) => q.to.all(id).map(edge).filter((e) => !kind || e.kind === kind),

    // A fact that is not node state (a time mark, a heartbeat, a search's feedback): an event only.
    record: (project, node, op, patch = {}, { actor = 'kotar' } = {}) => {
      log(actor, project, node, op, patch);
    },
    eventsFor: (node, op) =>
      db.prepare(`SELECT * FROM events WHERE node = ?${op ? ' AND op = ?' : ''} ORDER BY seq`)
        .all(...[node, op].filter(Boolean)).map((e) => ({ ...e, patch: JSON.parse(e.patch) })),
    eventsOf: (project, op) =>
      db.prepare('SELECT * FROM events WHERE project = ? AND op = ? ORDER BY seq').all(project, op).map((e) => ({ ...e, patch: JSON.parse(e.patch) })),
    // When a session last sent a heartbeat in the project (ISO), or null: claims and the land lock read liveness here.
    lastHeartbeat: (project, session) => q.lastBeat.get(project, session)?.at ?? null,
    // the last beat itself: { at, state, note } or null
    lastBeat: (project, session) => { const r = q.lastBeat.get(project, session); return r ? { at: r.at, ...JSON.parse(r.patch) } : null; },
    lastSeq: () => db.prepare('SELECT COALESCE(MAX(seq), 0) s FROM events').get().s,

    // Machine-local bookkeeping that is not board state (no event): sync cursors, GitHub maps and hashes.
    meta: {
      get: (k) => db.prepare('SELECT v FROM meta WHERE k = ?').get(k)?.v,
      set: (k, v) => { db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v').run(k, String(v)); },
      del: (k) => { db.prepare('DELETE FROM meta WHERE k = ?').run(k); },
      list: (prefix) => db.prepare('SELECT k, v FROM meta WHERE substr(k, 1, ?) = ? ORDER BY k').all(prefix.length, prefix),
    },

    eventsSince: (seq = 0, limit = 1000) => q.since.all(seq, limit).map((e) => ({ ...e, patch: JSON.parse(e.patch) })),

    // The whole project as plain data: the repo export and the sync format.
    exportProject(project) {
      return {
        project: store.project(project),
        nodes: store.nodes(project).map(({ id, kind, key, ver, props }) => ({ id, kind, key, ver, props })),
        edges: q.projEdges.all(project).map(edge).map(({ src, dst, kind, props, weight }) => ({ src, dst, kind, props, weight })),
      };
    },
  };
  return store;
}
