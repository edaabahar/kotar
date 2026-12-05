// node app/rules.test.mjs
import assert from 'assert';
import { transitionError, startable, byBoardOrder } from './rules.mjs';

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
console.log('rules ok');
