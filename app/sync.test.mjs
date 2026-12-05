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

fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
console.log('sync ok');
