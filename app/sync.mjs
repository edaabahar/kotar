// Sync between machines through the repo without touching the work: the board goes to refs/kotar/state, written
// with git plumbing (no working tree, index, branch or worktree sees it). One events file per host; each machine
// imports the other hosts' events it has not seen and replays them (last writer wins on a field changed on both).
// Usage: node --experimental-sqlite --no-warnings app/sync.mjs <project> [--push]
import { execFileSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { openStore } from './store/store.mjs';

const REF = 'refs/kotar/state';
const REMOTE_REF = 'refs/kotar/remote-state';
const fileOf = (host) => `events-${host.replace(/[^\w.-]/g, '_')}.jsonl`;

const gitIn = (root) => (args, input) =>
  execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 1 << 28 }).trim();
const tryGit = (git, args) => { try { return git(args); } catch { return null; } };

// Replays one exported event into the store as sync, so it is not exported again from here.
function replay(store, e, actor) {
  const [project, kind, ...rest] = String(e.node ?? '').split(':');
  const key = rest.join(':');
  if (e.op === 'node.put') return store.putNode({ project, kind, key, props: e.patch }, { actor });
  if (e.op === 'node.patch') return store.getNode(e.node) && store.patchNode(e.node, e.patch, { actor });
  if (e.op === 'node.del') return store.delNode(e.node, { actor });
  if (e.op === 'edge.put') return store.link(e.node, e.patch.dst, e.patch.kind, { props: e.patch.props, weight: e.patch.weight, actor });
  if (e.op === 'edge.del') return store.unlink(e.node, e.patch.dst, e.patch.kind, { actor });
  return store.record(e.project, e.node, e.op, e.patch, { actor }); // time marks, heartbeats, searches: facts
}

// Imports the other hosts' events from a state ref; returns how many were new.
export function importState(store, project, ref = REF) {
  const git = gitIn(store.project(project).root);
  if (!tryGit(git, ['rev-parse', '--verify', '-q', ref])) return 0;
  let n = 0;
  for (const entry of git(['ls-tree', '--name-only', ref]).split('\n')) {
    if (!entry.startsWith('events-') || entry === fileOf(store.host)) continue;
    const metaKey = `sync:${project}:${entry}`;
    const done = Number(store.db.prepare('SELECT v FROM meta WHERE k = ?').get(metaKey)?.v ?? 0);
    const events = git(['show', `${ref}:${entry}`]).split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.seq > done);
    store.tx(() => {
      for (const e of events) replay(store, e, `sync:${e.host}`);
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
