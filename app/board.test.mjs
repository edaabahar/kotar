// node --experimental-sqlite --no-warnings app/board.test.mjs
import assert from 'assert';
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
console.log('board ok');

// lessons, users and tests of a file from the code graph
s.putNode({ project: 'p', kind: 'file', key: 'ui/main.gd' });
s.putNode({ project: 'p', kind: 'lesson', key: 'ui/shop.gd#1', props: { text: 'round down', file: 'ui/shop.gd' } });
s.link('p:lesson:ui/shop.gd#1', 'p:file:ui/shop.gd', 'lesson_of');
s.link('p:file:ui/main.gd', 'p:file:ui/shop.gd', 'depends');
assert.deepEqual(b.lessons('p', ['ui/shop.gd', 'none.gd']), [{ file: 'ui/shop.gd', lessons: ['round down'], usedBy: ['ui/main.gd'], tests: [] }]);
console.log('board lessons ok');

// roles R1: subtasks, stuck reasons, the retry budget
const f1 = b.taskCreate('p', { parent: 'BUG-001', kind: 'fix', title: 'first fix' });
const f2 = b.taskCreate('p', { parent: 'BUG-001', kind: 'fix', title: 'second fix' });
assert.deepEqual([f1.key, f2.key], ['BUG-001.1', 'BUG-001.2']);
assert.deepEqual([f1.kind, f1.sub, f1.parent, f1.area], ['bug', 'fix', 'BUG-001', 'Shop']);
assert.deepEqual(s.edgesFrom('p:task:BUG-001.1', 'subtask_of').map((e) => e.dst), ['p:task:BUG-001']);
assert.deepEqual(b.taskGet('p', 'BUG-001').subtasks, [{ key: 'BUG-001.1', status: 'new' }, { key: 'BUG-001.2', status: 'new' }]);
assert.equal(b.taskGet('p', 'BUG-001').props.retries, 2);
assert.equal(b.taskCreate('p', { kind: 'bug', title: 'Third' }).key, 'BUG-003'); // subtask keys do not move numbering
assert.throws(() => b.taskCreate('p', { parent: 'BUG-001', kind: 'bug', title: 'x' }), /subtask's kind/);
assert.throws(() => b.taskCreate('p', { parent: 'BUG-001.1', kind: 'fix', title: 'x' }), /no subtasks/);
// parent done only with every subtask done
b.transition('p', 'BUG-001', 'landed');
b.transition('p', 'BUG-001', 'testing');
assert.throws(() => b.transition('p', 'BUG-001', 'done'), /subtasks not done: BUG-001\.1, BUG-001\.2/);
// the 3rd fix (default limit 2) creates nothing and sends the parent stuck: retries
const over = b.taskCreate('p', { parent: 'BUG-001', kind: 'fix', title: 'third fix' });
assert.deepEqual(over, { key: 'BUG-001', status: 'stuck', stuck: 'retries', tried: ['BUG-001.1', 'BUG-001.2'] });
const par = b.taskGet('p', 'BUG-001');
assert.deepEqual([par.props.status, par.props.stuck, par.props.retries, par.subtasks.length], ['stuck', 'retries', 2, 2]);
assert.match(par.props.lastReason, /BUG-001\.1 first fix; BUG-001\.2 second fix/);
assert.deepEqual(b.inbox('p').stuck.map((x) => [x.key, x.stuck]), [['BUG-001', 'retries']]);
b.transition('p', 'BUG-001', 'testing');
assert.equal(b.taskGet('p', 'BUG-001').props.stuck, undefined); // cleared leaving stuck
assert.throws(() => b.transition('p', 'BUG-001', 'stuck', { stuck: 'bored' }), /unknown stuck reason/);
b.transition('p', 'BUG-001', 'stuck');
assert.equal(b.board('p', { status: 'stuck' })[0].stuck, 'user');
// a project limit of 1: the 2nd fix is over budget
s.putProject({ id: 'q', root: 'C:/Repos/q', config: { retries: 1 } });
const e1 = b.taskCreate('q', { kind: 'enh', title: 'E' });
assert.equal(b.taskCreate('q', { parent: e1.key, kind: 'fix', title: 'f' }).key, 'ENH-001.1');
assert.equal(b.taskCreate('q', { parent: e1.key, kind: 'fix', title: 'g' }).stuck, 'retries');
assert.equal(b.taskGet('q', e1.key).props.retries, 1);
// startable offers a fix subtask and skips a replan one
const rp = b.taskCreate('q', { parent: e1.key, kind: 'replan', title: 'replan' });
for (const k of ['ENH-001.1', rp.key]) b.taskUpdate('q', k, { approved: 'x' });
assert.deepEqual(b.startable('q').map((r) => [r.key, r.ok]), [['ENH-001.1', true]]);
console.log('board subtasks ok');
