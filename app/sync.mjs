// Sync between machines through the repo without touching the work: the board goes to refs/kotar/state, written
// with git plumbing (no working tree, index, branch or worktree sees it). One events file per host; each machine
// imports the other hosts' events it has not seen and replays them (last writer wins on a field changed on both).
// Usage: node --experimental-sqlite --no-warnings app/sync.mjs <project> [--push]
import { execFileSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { openStore, nodeId } from './store/store.mjs';
import { boardService } from './board.mjs';

const REF = 'refs/kotar/state';
const REMOTE_REF = 'refs/kotar/remote-state';
const fileOf = (host) => `events-${host.replace(/[^\w.-]/g, '_')}.jsonl`;

const gitIn = (root) => (args, input) =>
  execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 1 << 28 }).trim();
const tryGit = (git, args) => { try { return git(args); } catch { return null; } };

// Task keys are numbered on each machine, so two machines can give the same key to different tasks. A task is
// known by its identity (`created` + the host it was made on, board.identity). Replaying another host's events:
// - a task put whose identity is here already lands on that task, whatever its key there;
// - a task made on that host goes under the key that host itself settled on for it (the last key its file puts it
//   under), so a rename there is followed here rather than guessed again;
// - a put on a key that holds another task: the task created first keeps the key (same instant: the smaller host
//   name), the other gets the next free key past every key here, in git history and in that host's file, with the
//   old one as an alias (a local loser is renamed with an exported event, so the other machines learn it);
// - every later event of that host names the task by its key there, so ids are mapped per host (meta `map:`);
// - a task delete that only ends a rename on that host (the same identity was put under another key) is skipped.
// `created` is a task's identity and is never changed after it is made.
function importer(store, project) {
  const board = boardService(store);
  const meta = {
    get: (k) => store.db.prepare('SELECT v FROM meta WHERE k = ?').get(k)?.v,
    set: (k, v) => store.db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v').run(k, v),
    hostIds: (host, v) => store.db.prepare('SELECT k FROM meta WHERE k LIKE ? AND v = ?').all(`ident:${project}:${host}:%`, v).map((r) => r.k),
  };
  const keyOf = (id) => String(id).split(':').slice(2).join(':');
  const isTask = (id) => String(id ?? '').split(':')[1] === 'task';
  let byIdentity = null; // identity -> local task id, built on first use
  const index = () => (byIdentity ??= new Map(store.nodes(project, 'task').map((n) => [board.identity(n), n.id])));
  const older = (a, b) => (a < b ? true : a > b ? false : null);
  let settled = new Map(); // identity -> the key its own host gives it (set per host file)
  let hostMax = {}; // prefix -> highest number that host's file names
  const identOf = (e) => `${e.patch.created ?? e.at}|${e.patch.origin ?? e.host}`;

  function putTask(e, actor) {
    const host = e.host;
    const mapTo = (id) => meta.get(`map:${project}:${host}:${id}`) ?? id;
    let key = keyOf(e.node);
    const props = { ...e.patch };
    if (props.parent) { // a subtask follows its parent's key here
      const pkey = keyOf(mapTo(nodeId(project, 'task', props.parent)));
      if (pkey !== props.parent && key.startsWith(`${props.parent}.`)) key = pkey + key.slice(props.parent.length);
      props.parent = pkey;
    }
    const ident = identOf(e);
    if ((props.origin ?? host) === host && settled.has(ident)) key = settled.get(ident);
    meta.set(`ident:${project}:${host}:${e.node}`, ident);
    const settle = (n) => {
      if (n.id !== e.node) meta.set(`map:${project}:${host}:${e.node}`, n.id);
      index().set(ident, n.id);
      return n;
    };
    const same = index().get(ident);
    if (same) {
      const here = store.getNode(same);
      const alias = [...new Set([...(here.props.alias ?? []), ...(props.alias ?? [])])].filter((k) => k !== here.key);
      // its own host names it by another key that is free here: follow it, so both name it the same
      if (here.key !== key && (props.origin ?? host) === host && !store.getNode(nodeId(project, 'task', key))) {
        board.renameTask(project, here.key, key, { actor, reason: `renamed on ${host}` });
        return settle(store.putNode({ project, kind: 'task', key, props: { ...props, alias: [...new Set([...alias, here.key])] } }, { actor }));
      }
      return settle(store.putNode({ project, kind: 'task', key: here.key, props: { ...props, ...(alias.length && { alias }) } }, { actor }));
    }
    const cur = store.getNode(nodeId(project, 'task', key));
    if (!cur) return settle(store.putNode({ project, kind: 'task', key, props }, { actor }));
    const [cCreated, cHost] = board.identity(cur).split('|');
    const [iCreated, iHost] = ident.split('|');
    const localFirst = older(cCreated, iCreated) ?? older(cHost, iHost) ?? true;
    const free = () => (props.parent ? `${props.parent}.${Math.max(0, ...store.edgesTo(nodeId(project, 'task', props.parent), 'subtask_of')
      .map((x) => Number(keyOf(x.src).split('.').pop()) || 0)) + 1}` : (() => {
      const prefix = key.split('-')[0];
      const mine = board.nextKey(project, prefix);
      const n = Math.max(Number(mine.split('-')[1]), (hostMax[prefix] ?? 0) + 1);
      return `${prefix}-${String(n).padStart(3, '0')}`;
    })());
    if (localFirst) {
      const to = free();
      return settle(store.putNode({ project, kind: 'task', key: to, props: { ...props, alias: [...new Set([...(props.alias ?? []), key])] } }, { actor }));
    }
    const to = free();
    board.renameTask(project, key, to, { actor: 'kotar', reason: `key ${key} belongs to ${host}'s earlier task` });
    index().set(board.identity(store.getNode(nodeId(project, 'task', to))), nodeId(project, 'task', to));
    return settle(store.putNode({ project, kind: 'task', key, props }, { actor }));
  }

  // Reads a host's whole file first: the key it settled on for each of its own tasks, and the keys it uses.
  function learn(all) {
    settled = new Map();
    hostMax = {};
    for (const e of all) {
      if (e.op !== 'node.put' || !isTask(e.node)) continue;
      const key = keyOf(e.node);
      const m = /^([A-Z]+)-(\d+)/.exec(key);
      if (m) hostMax[m[1]] = Math.max(hostMax[m[1]] ?? 0, Number(m[2]));
      if ((e.patch.origin ?? e.host) === e.host) settled.set(identOf(e), key);
    }
  }

  // Replays one exported event into the store as sync, so it is not exported again from here.
  function replay(e, actor) {
    const mapTo = (id) => (id ? meta.get(`map:${project}:${e.host}:${id}`) ?? id : id);
    if (e.op === 'node.put' && isTask(e.node)) return putTask(e, actor);
    const node = mapTo(e.node);
    if (e.op === 'node.del' && isTask(e.node)) {
      const ident = meta.get(`ident:${project}:${e.host}:${e.node}`);
      if (ident && meta.hostIds(e.host, ident).length > 1) return null; // the end of a rename there, not a delete
      const here = store.getNode(node);
      if (!here || (ident && board.identity(here) !== ident)) return null;
      index().delete(board.identity(here));
      return store.delNode(node, { actor });
    }
    const [project_, kind, ...rest] = String(node ?? '').split(':');
    const key = rest.join(':');
    if (e.op === 'node.put') return store.putNode({ project: project_, kind, key, props: e.patch }, { actor });
    if (e.op === 'node.patch') return store.getNode(node) && store.patchNode(node, e.patch, { actor });
    if (e.op === 'node.del') return store.delNode(node, { actor });
    if (e.op === 'edge.put') return store.link(node, mapTo(e.patch.dst), e.patch.kind, { props: e.patch.props, weight: e.patch.weight, actor });
    if (e.op === 'edge.del') return store.unlink(node, mapTo(e.patch.dst), e.patch.kind, { actor });
    return store.record(e.project, node, e.op, e.patch, { actor }); // time marks, heartbeats, searches: facts
  }
  return { learn, replay };
}

// Imports the other hosts' events from a state ref; returns how many were new.
export function importState(store, project, ref = REF) {
  const git = gitIn(store.project(project).root);
  if (!tryGit(git, ['rev-parse', '--verify', '-q', ref])) return 0;
  const { learn, replay } = importer(store, project);
  let n = 0;
  for (const entry of git(['ls-tree', '--name-only', ref]).split('\n')) {
    if (!entry.startsWith('events-') || entry === fileOf(store.host)) continue;
    const metaKey = `sync:${project}:${entry}`;
    const done = Number(store.db.prepare('SELECT v FROM meta WHERE k = ?').get(metaKey)?.v ?? 0);
    const all = git(['show', `${ref}:${entry}`]).split('\n').filter(Boolean).map((l) => JSON.parse(l))
      .filter((e) => (e.project ?? String(e.node ?? '').split(':')[0]) === project); // the file may hold other projects
    learn(all);
    const events = all.filter((e) => e.seq > done);
    store.tx(() => {
      for (const e of events) replay(e, `sync:${e.host}`);
      if (events.length) store.db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v').run(metaKey, String(events.at(-1).seq));
    });
    n += events.length;
  }
  return n;
}

// Writes board.json and this host's events into refs/kotar/state, keeping the other hosts' files of `base`.
export function exportState(store, project, base = REF) {
  const git = gitIn(store.project(project).root);
  const own = store.db.prepare("SELECT * FROM events WHERE project = ? AND actor NOT LIKE 'sync:%' ORDER BY seq").all(project);
  const blob = (text) => git(['hash-object', '-w', '--stdin'], text);
  const entries = new Map();
  const baseCommit = tryGit(git, ['rev-parse', '--verify', '-q', base]);
  if (baseCommit) for (const l of git(['ls-tree', base]).split('\n').filter(Boolean)) entries.set(l.split('\t')[1], l);
  const put = (name, text) => entries.set(name, `100644 blob ${blob(text)}\t${name}`);
  put('board.json', JSON.stringify(store.exportProject(project), null, 1) + '\n');
  put(fileOf(store.host), own.map((e) => JSON.stringify({ ...e, patch: JSON.parse(e.patch) })).join('\n') + '\n');
  const tree = git(['mktree'], [...entries.values()].join('\n') + '\n');
  const parent = tryGit(git, ['rev-parse', '--verify', '-q', REF]);
  const parents = [...new Set([parent, baseCommit].filter(Boolean))].flatMap((p) => ['-p', p]);
  const commit = git(['commit-tree', tree, ...parents, '-m', `kotar state: ${project} from ${store.host}`],);
  git(['update-ref', REF, commit]);
  return commit;
}

// Fetch the shared state (when there is a remote), import it, export ours on top, and push only that ref.
export function syncProject(store, project, { push = false, remote = 'origin' } = {}) {
  const git = gitIn(store.project(project).root);
  const hasRemote = !!tryGit(git, ['remote', 'get-url', remote]);
  const fetched = hasRemote && tryGit(git, ['fetch', '-q', remote, `+${REF}:${REMOTE_REF}`]) !== null;
  const imported = importState(store, project, fetched ? REMOTE_REF : REF);
  const commit = exportState(store, project, fetched ? REMOTE_REF : REF);
  // shortcut: a push racing another machine's push is refused (no force); the next sync fetches and retries.
  const pushed = push && hasRemote ? tryGit(git, ['push', '-q', remote, `${REF}:${REF}`]) !== null : false;
  store.record(project, null, 'sync', { imported, commit, pushed }, { actor: 'sync' });
  return { imported, commit, pushed };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [project, flag] = process.argv.slice(2);
  if (!project) throw new Error('usage: sync.mjs <project> [--push]');
  console.log(JSON.stringify(syncProject(openStore(), project, { push: flag === '--push' })));
}
