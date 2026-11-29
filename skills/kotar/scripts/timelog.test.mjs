import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { log, spans, show, report, now } from './timelog.mjs';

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
log(file, 'ENH-002', 'test', t(110));
const all = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
assert.equal(now(all, Date.parse(t(500))), 'ENH-002 test 390 test 390'); // BUG-001 is done: not listed
console.log('timelog ok');
