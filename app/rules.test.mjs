// node app/rules.test.mjs
import assert from 'assert';
import { transitionError, startable, byBoardOrder } from './rules.mjs';
import { checkpointDue, mergePlan, retryBudget, silent } from './rules.mjs';

const T = (key, props = {}, extra = {}) => ({ key, props: { kind: key.startsWith('BUG') ? 'bug' : key.startsWith('EXP') ? 'exp' : 'enh', status: 'queued', priority: 'medium', approved: 'x', ...props }, blockedBy: [], files: [], ...extra });

assert.equal(transitionError(T('BUG-1'), 'running'), null);
assert.match(transitionError(T('BUG-1', { approved: '' }), 'running'), /approved/);
assert.match(transitionError(T('BUG-1', { status: 'done' }), 'running'), /not a step/);
assert.match(transitionError(T('BUG-1'), 'later'), /unknown/);
assert.equal(transitionError(T('BUG-1', { status: 'done' }), 'queued'), null);

assert.deepEqual([T('ENH-1'), T('BUG-9'), T('BUG-2', { priority: 'high' })].sort(byBoardOrder).map((t) => t.key), ['BUG-2', 'BUG-9', 'ENH-1']);

const ok = (tasks) => Object.fromEntries(startable(tasks).map((r) => [r.key, r.ok || r.why]));
assert.deepEqual(ok([T('BUG-1', { area: 'UI' }), T('BUG-2', { area: 'UI' }), T('BUG-3', { area: 'API' })]),
  { 'BUG-1': true, 'BUG-2': 'BUG-1 runs in area UI', 'BUG-3': true });
assert.deepEqual(ok([T('BUG-1', { status: 'running' }, { files: ['ui/'] }), T('BUG-2', {}, { files: ['ui/a.gd'] })]),
  { 'BUG-2': 'BUG-1 changes ui/a.gd' });
assert.deepEqual(ok([T('BUG-1', { status: 'done' }), T('BUG-2', {}, { blockedBy: ['BUG-1'] }), T('BUG-3', {}, { blockedBy: ['BUG-2'] })]),
  { 'BUG-2': true, 'BUG-3': 'blocked by BUG-2' });
assert.deepEqual(ok([T('BUG-1', { approved: '' })]), { 'BUG-1': 'plan not approved' });
// an experiment ignores area and files; real work ignores running experiments
assert.deepEqual(ok([T('EXP-1', { status: 'running', area: 'UI' }), T('BUG-2', { area: 'UI' }), T('EXP-3', { area: 'UI' })]),
  { 'BUG-2': true, 'EXP-3': true });
// resources: the oldest waiting goes first, whatever the priority
assert.deepEqual(ok([T('BUG-1', { priority: 'high', needs: ['godot'], waiting: '2026-12-05T10' }), T('ENH-2', { priority: 'low', needs: ['godot'], waiting: '2026-12-05T09' })]),
  { 'BUG-1': 'ENH-2 waits longer for godot', 'ENH-2': true });
// exclusive
assert.deepEqual(ok([T('BUG-1', { status: 'running' }), T('BUG-2', { exclusive: true })]), { 'BUG-2': 'runs alone; 1 running' });
assert.deepEqual(ok([T('BUG-1', { status: 'running', exclusive: true }), T('BUG-2')]), { 'BUG-2': 'BUG-1 runs alone' });
assert.deepEqual(ok([T('BUG-1', { status: 'hold' })]), {});
// session cap: experiments count, a group's notes share one session, picks count as they are made
const cap = (tasks, sessions) => Object.fromEntries(startable(tasks, { sessions }).map((r) => [r.key, r.ok || r.why]));
assert.deepEqual(cap([T('EXP-1', { status: 'running' }), T('BUG-2', { status: 'running', session: 's' }), T('BUG-3', { status: 'running', session: 's' }),
  T('BUG-4', { area: 'A' }), T('BUG-5', { area: 'B' })], 3), { 'BUG-4': true, 'BUG-5': '3 sessions run (Sessions: 3)' });
assert.deepEqual(cap([T('BUG-1'), T('BUG-2', { area: 'B' })]), { 'BUG-1': true, 'BUG-2': true });
assert.deepEqual(cap([T('BUG-1', { status: 'running', session: 'here' }), T('BUG-2', { area: 'B' })], 1), { 'BUG-2': true });

// roles R1: the new flow, legacy merge-pending steps, stuck reasons, subtasks, retry budget
const walk = (path, props = {}) => {
  const t = T('ENH-1', { status: path[0], ...props });
  for (const to of path.slice(1)) { assert.equal(transitionError(t, to), null, `${t.props.status} → ${to}`); t.props.status = to; }
};
walk(['new', 'planning', 'queued', 'running', 'landed', 'testing', 'done']);
walk(['running', 'merge-pending', 'done']);
walk(['merge-pending', 'landed']);
walk(['testing', 'stuck', 'testing', 'landed']);
assert.match(transitionError(T('BUG-1', { status: 'testing' }), 'stuck', { stuck: 'bored' }), /unknown stuck reason/);
assert.equal(transitionError(T('BUG-1', { status: 'testing' }), 'stuck', { stuck: 'retries' }), null);
assert.equal(transitionError(T('BUG-1', { status: 'testing' }), 'stuck'), null); // reason optional (default user)
assert.match(transitionError(T('BUG-1', { status: 'testing' }, { subtasks: [{ key: 'BUG-1.1', status: 'done' }, { key: 'BUG-1.2', status: 'new' }] }), 'done'), /subtasks not done: BUG-1\.2$/);
assert.equal(transitionError(T('BUG-1', { status: 'testing' }, { subtasks: [{ key: 'BUG-1.1', status: 'done' }] }), 'done'), null);
assert.deepEqual(retryBudget(1, 2), { ok: true, retries: 1 });
assert.equal(retryBudget(2, 2).ok, false);
assert.equal(retryBudget(1, 1).ok, false);
assert.deepEqual(ok([T('BUG-1', { status: 'testing' }), T('BUG-1.1', { sub: 'replan', parent: 'BUG-1' }), T('BUG-1.2', { sub: 'fix', parent: 'BUG-1' })]),
  { 'BUG-1.2': true });
console.log('rules ok');

// checkpoint and merge plan (step 5)

const C = (key, status, risk) => ({ key, props: { status, risk } });
assert.deepEqual(checkpointDue({ waiting: 0, tasks: [] }), { due: false, waiting: 0 });
assert.equal(checkpointDue({ waiting: 2, tasks: [C('BUG-1', 'running')] }).due, false);
assert.equal(checkpointDue({ waiting: 2, tasks: [C('BUG-1', 'done')] }).why, 'board idle');
assert.equal(checkpointDue({ waiting: 6, tasks: [C('BUG-1', 'running')] }).why, '6 merges wait');
assert.match(checkpointDue({ waiting: 1, tasks: [C('BUG-1', 'merge-pending', 'high')] }).why, /BUG-1 \(risk high\)/);
assert.equal(mergePlan(C('a', 'x', 'low')).suite, 'not needed');
assert.equal(mergePlan(C('a', 'x')).suite, 'next checkpoint');
assert.deepEqual(mergePlan(C('a', 'x', 'high'), 3), { risk: 'high', before: 'checkpoint', after: 'full suite', suite: 'now, alone' });
console.log('rules checkpoint ok');

// claims: a holder is silent only past the limit, counted from the later of its claim and its last heartbeat
const T0 = Date.parse('2026-12-07T10:00:00.000Z');
const at = (min) => new Date(T0 + min * 60000).toISOString();
assert.equal(silent(at(0), null, T0 + 10 * 60000, 10), false); // exactly at the limit: still live
assert.equal(silent(at(0), null, T0 + 10 * 60000 + 1, 10), true);
assert.equal(silent(at(0), at(5), T0 + 11 * 60000, 10), false); // a later beat keeps it live
assert.equal(silent(at(5), at(0), T0 + 15 * 60000 + 1, 10), true); // an older beat does not
assert.equal(silent(at(0), null, at(0), 0), false);
assert.equal(silent(at(0), null, T0 + 1, 0), true);
console.log('rules silent ok');
