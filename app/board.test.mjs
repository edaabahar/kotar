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

// claims (roles R1b): one holder per task, heartbeats from session.heartbeat events, a sweep for silent holders
s.putProject({ id: 'c', root: 'C:/Repos/c' });
const T = Date.now();
const min = (m) => T + m * 60000;
const t1 = b.taskCreate('c', { kind: 'enh', title: 'one' }).key;
const t2 = b.taskCreate('c', { kind: 'enh', title: 'two' }).key;
const t3 = b.taskCreate('c', { kind: 'enh', title: 'three' }).key;
b.planSet('c', t1, { plan: 'p' });
b.planApprove('c', t1);
b.transition('c', t1, 'running');
assert.throws(() => b.claim('c', t1, { session: 'A', role: 'boss' }), /role must be/);
assert.equal(b.claim('c', t1, { session: 'A', role: 'developer' }).claim.session, 'A');
assert.throws(() => b.claim('c', t1, { session: 'B', role: 'developer' }), /claimed by A \(developer\)/);
assert.equal(b.claim('c', t1, { session: 'A', role: 'developer' }).claim.session, 'A'); // the same session re-claims
assert.throws(() => b.release('c', t1, { session: 'B' }), /claimed by A/);
// a heartbeat moves the claim's heartbeat (the claim is backdated so the beat is later)
s.patchNode(`c:task:${t1}`, { claim: { session: 'A', role: 'developer', since: new Date(min(-20)).toISOString() } });
assert.equal(b.taskGet('c', t1).claim.heartbeat, new Date(min(-20)).toISOString());
b.heartbeat('c', { session: 'A', task: t1 });
const beat = b.taskGet('c', t1).claim.heartbeat;
assert.ok(beat > new Date(min(-20)).toISOString() && beat === s.lastHeartbeat('c', 'A'));
assert.equal(b.board('c', { status: 'running' })[0].claim.heartbeat, beat); // the brief shows it too
assert.deepEqual(b.releaseSilent('c', { now: min(5) }), []); // live
// silent past the limit: released back to its queue, one claim.release recorded
const released = b.releaseSilent('c', { now: min(11) });
assert.deepEqual(released.map((r) => [r.key, r.session, r.status]), [[t1, 'A', 'queued']]);
assert.equal(b.taskGet('c', t1).props.status, 'queued');
assert.equal(b.taskGet('c', t1).claim, null);
assert.deepEqual(s.eventsFor(`c:task:${t1}`, 'claim.release').map((e) => [e.patch.session, e.patch.why]), [['A', 'silent']]);
// planning → new
b.transition('c', t2, 'planning');
b.claim('c', t2, { session: 'P', role: 'planner' });
assert.deepEqual(b.releaseSilent('c', { now: min(11) }).map((r) => [r.key, r.status]), [[t2, 'new']]);
// one planner at a time: B is refused while A plans; succeeds once A is silent
b.claim('c', t2, { session: 'PA', role: 'planner' });
assert.throws(() => b.claim('c', t3, { session: 'PB', role: 'planner' }), /PA is the planner \(claims ENH-002\)/);
assert.equal(b.claim('c', t3, { session: 'PB', role: 'developer' }).claim.role, 'developer'); // other roles are free
assert.equal(b.claim('c', t3, { session: 'PB', role: 'planner', now: min(11) }).claim.role, 'planner');
// a silent holder's claim is taken over, its release recorded; the holder (or the user) releases
assert.equal(b.claim('c', t2, { session: 'PB', role: 'developer', now: min(11) }).claim.session, 'PB');
assert.equal(s.eventsFor(`c:task:${t2}`, 'claim.release').at(-1).patch.session, 'PA');
assert.throws(() => b.release('c', t2, { session: 'PA' }), /claimed by PB/);
assert.deepEqual(b.release('c', t2, { session: 'x' }, 'user'), { key: t2, claim: null });
// the land lock: one holder, others refused, a silent holder taken over, unlock holder-only
assert.equal(b.landLock('c', { session: 'A', task: t1 }).lock.session, 'A');
assert.throws(() => b.landLock('c', { session: 'B' }), /held by A \(ENH-001\)/);
assert.equal(b.landLock('c', { session: 'A', task: t1 }).lock.session, 'A');
assert.equal(b.landLock('c', { session: 'B', task: t3, now: min(11) }).lock.session, 'B');
assert.equal(s.eventsFor('c:lock:land', 'lock.release').at(-1).patch.why, 'silent');
assert.throws(() => b.landUnlock('c', { session: 'A' }), /held by B/);
assert.deepEqual(b.landUnlock('c', { session: 'B' }), { lock: null });
assert.equal(b.landHolder('c'), null);
assert.equal(b.landLock('c', { session: 'C' }).lock.session, 'C');
assert.equal(b.releaseSilent('c', { now: min(11) }).find((r) => r.lock).session, 'C');
assert.equal(b.landHolder('c'), null);
// Rename: a key two machines both used moves on; the task keeps its edges, subtasks and the old key as an alias.
{
  const r = b.taskCreate('c', { kind: 'enh', title: 'to move', files: ['a.js'] });
  const sub = b.taskCreate('c', { parent: r.key, kind: 'fix', title: 'its fix' });
  const dep = b.taskCreate('c', { kind: 'enh', title: 'waits on it', blockedBy: [r.key] });
  const moved = b.renameTask('c', r.key, 'ENH-090', { reason: 'test' });
  assert.equal(moved.key, 'ENH-090');
  const t = b.taskGet('c', 'ENH-090');
  assert.deepEqual(t.props.alias, [r.key]);
  assert.deepEqual(t.files, ['a.js']);
  assert.deepEqual(t.subtasks.map((x) => x.key), ['ENH-090.1']);
  assert.equal(b.taskGet('c', 'ENH-090.1').props.parent, 'ENH-090');
  assert.deepEqual(b.taskGet('c', dep.key).blockedBy, ['ENH-090']);
  assert.throws(() => b.taskGet('c', r.key));
  assert.throws(() => b.renameTask('c', dep.key, 'ENH-090'), /already exists/);
  assert.equal(b.taskCreate('c', { kind: 'enh', title: 'after' }).key, 'ENH-091'); // past the moved key
  void sub;
}
console.log('board claims ok');
