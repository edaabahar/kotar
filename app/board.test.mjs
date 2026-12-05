// node --experimental-sqlite --no-warnings app/board.test.mjs
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { openStore, Conflict } from './store/store.mjs';
import { boardService } from './board.mjs';

const s = openStore(':memory:', { host: 'test' });
s.putProject({ id: 'p', root: 'C:/Repos/proj' });
const b = boardService(s);

assert.equal(b.resolveProject('p'), 'p');
assert.equal(b.resolveProject('C:\\Repos\\proj\\.claude\\worktrees\\x\\src'), 'p');
assert.throws(() => b.resolveProject('C:/elsewhere'), /no kotar project/);

const a = b.taskCreate('p', { kind: 'bug', title: 'Price wrong', area: 'Shop', files: ['ui/shop.gd'] });
const c = b.taskCreate('p', { kind: 'bug', title: 'Second', area: 'Shop', blockedBy: [a.key] });
assert.equal(a.key, 'BUG-001');
assert.equal(c.key, 'BUG-002');
assert.deepEqual(b.taskGet('p', 'BUG-002').blockedBy, ['BUG-001']);
assert.deepEqual(b.taskGet('p', 'BUG-001').blocks, ['BUG-002']);

// status only through transitions; running needs an approved plan
assert.throws(() => b.taskUpdate('p', a.key, { status: 'done' }), /task_transition/);
assert.throws(() => b.transition('p', a.key, 'running'), /approved/);
assert.throws(() => b.planApprove('p', a.key), /no plan/);
b.planSet('p', a.key, { plan: 'Fix format()', tests: 'Run: x', size: 'S', risk: 'low', short: 'Intent: ...' });
assert.equal(b.inbox('p').plans[0].key, a.key);
b.planApprove('p', a.key, { auto: true });
assert.match(b.taskGet('p', a.key).props.approved, /\(auto\)$/);
assert.equal(b.inbox('p').plans.length, 0);

assert.deepEqual(b.startable('p').map((r) => [r.key, r.ok]), [['BUG-001', true], ['BUG-002', false]]);
b.transition('p', a.key, 'running', { fields: { session: 'local_1' } });
assert.equal(b.board('p', { status: 'running' })[0].session, 'local_1');

// a new plan clears the approval
b.planSet('p', a.key, { plan: 'Fix format() v2' });
assert.equal(b.taskGet('p', a.key).props.approved, undefined);

// stale version is refused
const v = b.taskGet('p', a.key).ver;
b.taskUpdate('p', a.key, { priority: 'high' }, { ver: v });
assert.throws(() => b.taskUpdate('p', a.key, { priority: 'low' }, { ver: v }), Conflict);
b.taskUpdate('p', a.key, { sections: { Guidance: 'use the theme' } });
assert.equal(b.taskGet('p', a.key).props.sections.Plan, 'Fix format() v2'); // sections merge

// questions and intents
const q = b.questionAsk('p', { task: a.key, text: 'Keep old price?', options: [{ label: 'Yes' }, { label: 'No' }] });
assert.equal(b.inbox('p').questions[0].id, q.id);
b.questionAnswer('p', q.id, 'Yes');
assert.equal(b.inbox('p').questions.length, 0);
const i = b.intentAdd('p', { op: 'hold', task: c.key });
assert.deepEqual(b.intentsPull('p').map((x) => x.id), [i.id]);
b.intentAck('p', i.id);
assert.equal(b.intentsPull('p').length, 0);

// time marks are events, not state
b.timeMark('p', a.key, 'test');
const marks = s.eventsFor('p:task:BUG-001', 'time.mark').map((e) => e.patch.phase);
assert.deepEqual(marks, ['plan', 'develop', 'plan', 'test']);
b.heartbeat('p', { session: 'local_1', task: a.key, state: 'testing' });
assert.equal(s.eventsFor('p:task:BUG-001', 'session.heartbeat').length, 1);
assert.deepEqual(b.projects()[0].counts, { running: 1, new: 1 });
assert.match(b.timeShow('p', a.key), /- test: .*\n- total:/);
assert.match(b.timeNow('p'), /^BUG-001 test \d+ test \d+/);
assert.match(b.timeReport('p'), /^# Time Report/);

// principles with evidence from the graph
s.putNode({ project: 'p', kind: 'principle', key: 'Shop#1', props: { kind: 'hypothesis', text: 'Prices round down', area: 'Shop' } });
for (const k of ['BUG-001', 'BUG-002']) s.link(`p:task:${k}`, 'p:principle:Shop#1', 'evidence_for');
assert.deepEqual(b.principles('p', ['shop'], { status: true })[0],
  { area: 'Shop', kind: 'hypothesis', text: 'Prices round down', for: ['BUG-001', 'BUG-002'], against: [], verdict: 'open' });
// `- Sessions: n` in the project's .claude/kotar.md caps how many run at once
const capRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kotar-cap-'));
fs.mkdirSync(path.join(capRoot, '.claude'));
fs.writeFileSync(path.join(capRoot, '.claude', 'kotar.md'), '## Board\n- Sessions: 1\n');
s.putProject({ id: 'cap', root: capRoot });
for (const area of ['A', 'B']) {
  const t = b.taskCreate('cap', { kind: 'bug', title: area, area });
  b.planSet('cap', t.key, { plan: 'p', tests: 't', size: 'S', risk: 'low', short: 's' });
  b.planApprove('cap', t.key, { auto: true });
}
assert.deepEqual(b.startable('cap').map((r) => r.ok || r.why), [true, '1 sessions run (Sessions: 1)']);
fs.rmSync(capRoot, { recursive: true });
console.log('board ok');

// lessons, users and tests of a file from the code graph
s.putNode({ project: 'p', kind: 'file', key: 'ui/main.gd' });
s.putNode({ project: 'p', kind: 'lesson', key: 'ui/shop.gd#1', props: { text: 'round down', file: 'ui/shop.gd' } });
s.link('p:lesson:ui/shop.gd#1', 'p:file:ui/shop.gd', 'lesson_of');
s.link('p:file:ui/main.gd', 'p:file:ui/shop.gd', 'depends');
assert.deepEqual(b.lessons('p', ['ui/shop.gd', 'none.gd']), [{ file: 'ui/shop.gd', lessons: ['round down'], usedBy: ['ui/main.gd'], tests: [] }]);
console.log('board lessons ok');
