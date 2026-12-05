import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { log, spans, show, report, now, summary, fmt } from './timelog.mjs';

const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'timelog-')), 'kotar', 'time.jsonl');
const t = (s) => new Date(Date.UTC(2026, 10, 29, 10, 0, s)).toISOString();
log(file, 'BUG-001', 'plan', t(0));
log(file, 'BUG-001', 'develop', t(60));
log(file, 'BUG-001', 'test', t(70));
log(file, 'BUG-001', 'develop', t(370)); // back to develop after a failing test: phases add up
log(file, 'BUG-001', 'done', t(380));
log(file, 'ENH-002', 'plan', t(100)); // still open: runs until "now"
assert.throws(() => log(file, 'X', 'plan', 'not a time'));

const marks = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const sp = spans(marks, Date.parse(t(130)));
assert.deepEqual(sp['BUG-001'].map((x) => [x.phase, x.s]), [['plan', 60], ['develop', 10], ['test', 300], ['develop', 10]]);
assert.equal(sp['ENH-002'][0].s, 30);
assert.equal(show(sp, 'BUG-001'), '- plan: 60 s\n- develop: 20 s\n- test: 5 min\n- total: 6 min');
assert.match(show(sp, 'EXP-9'), /No time marks/);

const r = report(sp, new Date(t(130)));
assert.match(r, /\| test \| 5 min \| 73% \| 1 \| 5 min \|/);
assert.match(r, /\| \[\[BUG-001\]\] \| 60 s \| 20 s \| 5 min \| 6 min \|/);
assert.match(r, /```mermaid\ngantt/);
assert.match(r, /section ENH-002\n  plan 30 s : \d+, \d+/);
// summary(): the same cells as report()'s tables, done notes per UTC week, open notes as now() lists them.
const sum = summary(marks, Date.parse(t(130)));
for (const p of sum.phases) assert.ok(r.includes(`| ${p.phase} | ${fmt(p.s)} | ${p.share}% | ${p.notes} | ${fmt(p.avg)} |`), p.phase);
assert.deepEqual(sum.phases.map((p) => p.phase), ['plan', 'develop', 'test']);
const bug = sum.notes.find((n) => n.id === 'BUG-001');
assert.deepEqual([bug.by, bug.total], [{ plan: 60, develop: 20, test: 300 }, 380]);
assert.deepEqual(sum.weeks, [{ week: '2026-11-23', done: 1 }]); // 2026-11-29 is a Sunday: its week starts Monday the 23rd
assert.deepEqual(sum.open, [{ id: 'ENH-002', phase: 'plan', s: 30, test: 0 }]);
assert.equal(sum.open.map((o) => `${o.id} ${o.phase} ${o.s} test ${o.test}`).join('\n'), now(marks, Date.parse(t(130))));
const late = { at: new Date(Date.UTC(2026, 11, 15)).toISOString(), id: 'BUG-003', phase: 'done' };
assert.deepEqual(summary([...marks, late], Date.parse(t(130))).weeks.map((w) => w.done), [1, 0, 0, 1]); // empty weeks between count 0
assert.deepEqual(summary([...marks, { at: 'not a time', id: 'BUG-004', phase: 'done' }], Date.parse(t(130))).weeks, sum.weeks); // skipped, no throw
log(file, 'ENH-002', 'test', t(110));
const all = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
assert.equal(now(all, Date.parse(t(500))), 'ENH-002 test 390 test 390'); // BUG-001 is done: not listed
console.log('timelog ok');
