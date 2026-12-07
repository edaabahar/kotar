// node --experimental-sqlite --no-warnings app/sync.test.mjs : two machines share a board through one remote.
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { openStore } from './store/store.mjs';
import { boardService } from './board.mjs';
import { syncProject } from './sync.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kotar-sync-'));
const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' });
const remote = path.join(tmp, 'remote.git');
git(tmp, 'init', '-q', '--bare', remote);
const clone = (name) => {
  const dir = path.join(tmp, name);
  git(tmp, 'clone', '-q', remote, dir);
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
  return dir;
};
const [ra, rb] = [clone('a'), clone('b')];

const A = openStore(':memory:', { host: 'hostA' });
const B = openStore(':memory:', { host: 'hostB' });
A.putProject({ id: 'p', root: ra });
B.putProject({ id: 'p', root: rb });
const ba = boardService(A), bb = boardService(B);

ba.taskCreate('p', { kind: 'bug', title: 'Price wrong', area: 'Shop', files: ['ui/shop.gd'] });
const r1 = syncProject(A, 'p', { push: true });
assert.equal(r1.pushed, true);
assert.equal(git(ra, 'status', '--porcelain'), ''); // the work tree never sees it
assert.equal(git(ra, 'log', '--oneline', 'HEAD').split('\n').filter(Boolean).length, 1); // nor does the branch

const r2 = syncProject(B, 'p', { push: true });
assert.ok(r2.imported > 0);
assert.equal(bb.taskGet('p', 'BUG-001').props.title, 'Price wrong');
assert.deepEqual(bb.taskGet('p', 'BUG-001').files, ['ui/shop.gd']);

bb.taskUpdate('p', 'BUG-001', { priority: 'high' });
syncProject(B, 'p', { push: true });
const r3 = syncProject(A, 'p', { push: true });
assert.equal(ba.taskGet('p', 'BUG-001').props.priority, 'high');
assert.equal(syncProject(A, 'p').imported, 0); // nothing new: replays are not exported back
assert.ok(r3.imported >= 1);
assert.deepEqual(git(ra, 'ls-tree', '--name-only', 'refs/kotar/state').split('\n').filter(Boolean).sort(), ['board.json', 'events-hostA.jsonl', 'events-hostB.jsonl']);

// Numbering: a key git history already names (another machine's work) is never given again.
git(ra, 'commit', '-q', '--allow-empty', '-m', 'ENH-041: work from another machine');
A.putProject({ id: 'n', root: ra });
assert.equal(ba.taskCreate('n', { kind: 'enh', title: 'next' }).key, 'ENH-042');

// The same key made on two machines before they synced: the earlier task keeps it, the other is renamed on both.
A.putProject({ id: 'c', root: ra });
B.putProject({ id: 'c', root: rb });
const ka = ba.taskCreate('c', { kind: 'bug', title: 'made on A' });
for (const t0 = Date.now(); Date.now() - t0 < 5;); // B's is made later
const kb = bb.taskCreate('c', { kind: 'bug', title: 'made on B' });
assert.equal(ka.key, 'BUG-001');
assert.equal(kb.key, 'BUG-001');
bb.taskCreate('c', { kind: 'bug', title: 'blocked on B', blockedBy: ['BUG-001'] }); // BUG-002 on B, an edge to B's task
syncProject(A, 'c', { push: true });
syncProject(B, 'c', { push: true }); // B: A's earlier BUG-001 takes the key, B's own moves on
const onB = bb.board('c', { all: true }).map((t) => `${t.key} ${t.title}`).sort();
assert.deepEqual(onB, ['BUG-001 made on A', 'BUG-002 blocked on B', 'BUG-003 made on B']);
assert.deepEqual(bb.taskGet('c', 'BUG-003').props.alias, ['BUG-001']);
assert.deepEqual(bb.taskGet('c', 'BUG-002').blockedBy, ['BUG-003']); // the edge moved with the task
syncProject(A, 'c', { push: true }); // A: B's tasks arrive, B's first BUG-001 never lands on A's
const onA = ba.board('c', { all: true }).map((t) => `${t.key} ${t.title}`).sort();
assert.deepEqual(onA, ['BUG-001 made on A', 'BUG-002 blocked on B', 'BUG-003 made on B']);
assert.deepEqual(ba.taskGet('c', 'BUG-002').blockedBy, ['BUG-003']);
bb.taskUpdate('c', 'BUG-003', { priority: 'urgent' }); // later edits follow the right task
ba.taskUpdate('c', 'BUG-001', { priority: 'low' });
syncProject(B, 'c', { push: true });
syncProject(A, 'c', { push: true });
syncProject(B, 'c', { push: true });
assert.equal(ba.taskGet('c', 'BUG-003').props.priority, 'urgent');
assert.equal(ba.taskGet('c', 'BUG-001').props.priority, 'low');
assert.equal(bb.taskGet('c', 'BUG-001').props.priority, 'low');
assert.equal(bb.taskGet('c', 'BUG-001').props.title, 'made on A');

// The other order: B pushes before it has seen A's earlier task, so A resolves first; both still agree.
A.putProject({ id: 'd', root: ra });
B.putProject({ id: 'd', root: rb });
ba.taskCreate('d', { kind: 'bug', title: 'made on A' });
for (const t0 = Date.now(); Date.now() - t0 < 5;);
bb.taskCreate('d', { kind: 'bug', title: 'made on B' });
bb.taskCreate('d', { kind: 'bug', title: 'blocked on B', blockedBy: ['BUG-001'] });
syncProject(B, 'd', { push: true }); // nothing of A's for d yet
syncProject(A, 'd', { push: true }); // A keeps BUG-001, B's two land past every key B uses
syncProject(B, 'd', { push: true }); // B gives up BUG-001 and follows
syncProject(A, 'd', { push: true });
const listD = (bs) => bs.board('d', { all: true }).map((t) => `${t.key} ${t.title}`).sort();
assert.deepEqual(listD(ba), listD(bb));
assert.equal(ba.taskGet('d', 'BUG-001').props.title, 'made on A');
const blocked = listD(ba).find((l) => l.endsWith('blocked on B')).split(' ')[0];
const madeB = listD(ba).find((l) => l.endsWith('made on B')).split(' ')[0];
assert.deepEqual(ba.taskGet('d', blocked).blockedBy, [madeB]);
assert.deepEqual(bb.taskGet('d', blocked).blockedBy, [madeB]);
assert.equal(listD(ba).length, 3);

fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
console.log('sync ok');
