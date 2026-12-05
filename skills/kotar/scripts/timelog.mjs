// Where a note's time goes: phase marks in <git common dir>/kotar/time.jsonl (shared by every worktree, never committed).
// A mark starts a phase and ends the note's previous one; `done` ends the last.
// Usage (from anywhere in the repo):
//   node timelog.mjs log <ID> <phase> [--at <ISO time>]   mark a phase start (plan, queued, explore, approval, develop, test, report, review, merge, done)
//   node timelog.mjs now                                  open notes: phase now, its seconds, test seconds so far (the watch, step 0b)
//   node timelog.mjs show <ID>                            the note's `## Time` lines: seconds per phase, total
//   node timelog.mjs report <board folder>                writes "<board>/Time Report.md" (phase totals, per note, gantt)
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

export const logFile = (cwd = '.') =>
  path.join(path.resolve(cwd, execFileSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim()), 'kotar', 'time.jsonl');

export function log(file, id, phase, at = new Date().toISOString()) {
  if (!id || !phase || Number.isNaN(Date.parse(at))) throw new Error('usage: log <ID> <phase> [--at <ISO time>]');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ at, id, phase }) + '\n');
}

const read = (file) =>
  fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];

// { id: [{phase, from, to, s}] } — a phase lasts until the note's next mark; the last open one runs until now.
export function spans(marks, now = Date.now()) {
  const by = {};
  for (const m of [...marks].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) (by[m.id] ??= []).push(m);
  const out = {};
  for (const [id, ms] of Object.entries(by)) {
    out[id] = ms.flatMap((m, i) => {
      if (m.phase === 'done') return [];
      const from = Date.parse(m.at), to = i + 1 < ms.length ? Date.parse(ms[i + 1].at) : now;
      return [{ phase: m.phase, from, to, s: Math.round((to - from) / 1000) }];
    });
  }
  return out;
}

export const fmt = (s) => (s < 120 ? `${s} s` : s < 7200 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);

const totals = (list) => list.reduce((t, x) => ((t[x.phase] = (t[x.phase] ?? 0) + x.s), t), {});

export function show(sp, id) {
  const list = sp[id] ?? [];
  if (!list.length) return `No time marks for ${id}.`;
  const t = totals(list), all = list.reduce((a, x) => a + x.s, 0);
  return [...Object.entries(t).map(([p, s]) => `- ${p}: ${fmt(s)}`), `- total: ${fmt(all)}`].join('\n');
}

// Each note's last mark (the latest `at`; a tie goes to the later line).
const lastMarks = (marks) => {
  const last = {};
  for (const m of marks) if (!last[m.id] || Date.parse(m.at) >= Date.parse(last[m.id].at)) last[m.id] = m;
  return last;
};
// Notes still open: the phase they are in, its seconds, and the seconds of all their test phases.
const openNotes = (marks, sp) => {
  const last = lastMarks(marks);
  return Object.keys(last).filter((id) => last[id].phase !== 'done').sort().map((id) => {
    const cur = sp[id].at(-1);
    return { id, phase: cur.phase, s: cur.s, test: sp[id].filter((x) => x.phase === 'test').reduce((a, x) => a + x.s, 0) };
  });
};

// One line per note still open: "<ID> <phase> <s in it> test <s of all test phases>".
export function now(marks, at = Date.now()) {
  return openNotes(marks, spans(marks, at)).map((o) => `${o.id} ${o.phase} ${o.s} test ${o.test}`).join('\n');
}

// The numbers behind report()'s two tables: phase totals (first-seen order) and each note's seconds per phase.
function tables(sp) {
  const ids = Object.keys(sp).filter((id) => sp[id].length).sort();
  const order = [...new Set(ids.flatMap((id) => sp[id].map((x) => x.phase)))];
  const all = ids.flatMap((id) => sp[id]), t = totals(all), sum = all.reduce((a, x) => a + x.s, 0) || 1;
  const phases = order.map((phase) => {
    const notes = ids.filter((id) => sp[id].some((x) => x.phase === phase)).length;
    return { phase, s: t[phase], share: Math.round((100 * t[phase]) / sum), notes, avg: Math.round(t[phase] / notes) };
  });
  const notes = ids.map((id) => ({ id, by: totals(sp[id]), total: sp[id].reduce((a, x) => a + x.s, 0), end: sp[id].at(-1).to }));
  return { phases, notes };
}

// Monday (UTC) of the week a time falls in, as YYYY-MM-DD.
const monday = (ms) => {
  const d = new Date(ms);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
};

// Structured numbers for charts, from the same helpers as report() and now(): phases, notes, open, and done notes per
// UTC week (a note counts once, in the week of its last mark when that mark is `done`; empty weeks between count 0).
export function summary(marks, at = Date.now()) {
  const sp = spans(marks, at);
  const { phases, notes } = tables(sp);
  const count = {};
  for (const m of Object.values(lastMarks(marks))) {
    if (m.phase !== 'done' || Number.isNaN(Date.parse(m.at))) continue; // a broken time must not sink the whole report
    const w = monday(Date.parse(m.at));
    count[w] = (count[w] ?? 0) + 1;
  }
  const keys = Object.keys(count).sort(), weeks = [];
  for (let w = keys[0]; w && w <= keys.at(-1); w = monday(Date.parse(w) + 7 * 864e5)) weeks.push({ week: w, done: count[w] ?? 0 });
  return { phases, notes, open: openNotes(marks, sp), weeks };
}

export function report(sp, now = new Date()) {
  const { phases, notes } = tables(sp);
  const ids = notes.map((n) => n.id);
  const lines = [
    '# Time Report', '',
    `Rebuilt by kotar (\`timelog.mjs report\`) at ${now.toISOString().slice(0, 16).replace('T', ' ')} UTC; do not edit by hand.`, '',
    '## Where the time goes', '',
    '| Phase | Total | Share | Notes | Average |', '|---|---|---|---|---|',
    ...phases.map((r) => `| ${r.phase} | ${fmt(r.s)} | ${r.share}% | ${r.notes} | ${fmt(r.avg)} |`),
    '', '## Per note', '',
    `| Note | ${phases.map((r) => r.phase).join(' | ')} | Total |`, `|---|${phases.map(() => '---|').join('')}---|`,
    ...notes.map((n) => `| [[${n.id}]] | ${phases.map((r) => (n.by[r.phase] ? fmt(n.by[r.phase]) : '')).join(' | ')} | ${fmt(n.total)} |`),
    '', '## Timeline (last 10 notes)', '', '```mermaid', 'gantt', '  dateFormat x', '  axisFormat %m-%d %H:%M',
  ];
  const recent = ids.sort((a, b) => sp[b].at(-1).to - sp[a].at(-1).to).slice(0, 10);
  for (const id of recent) {
    lines.push(`  section ${id}`);
    for (const x of sp[id]) lines.push(`  ${x.phase} ${fmt(x.s)} : ${x.from}, ${Math.max(x.to, x.from + 1000)}`);
  }
  lines.push('```', '');
  return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, a, b, flag, at] = process.argv.slice(2);
  const file = logFile();
  if (cmd === 'log') log(file, a, b, flag === '--at' ? at : undefined);
  else if (cmd === 'now') console.log(now(read(file)) || 'No open notes.');
  else if (cmd === 'show') console.log(show(spans(read(file)), a));
  else if (cmd === 'report') {
    if (!a) throw new Error('usage: report <board folder>');
    fs.writeFileSync(path.join(a, 'Time Report.md'), report(spans(read(file))));
    console.log(path.join(a, 'Time Report.md'));
  } else throw new Error('usage: node timelog.mjs log <ID> <phase> [--at <ISO>] | now | show <ID> | report <board folder>');
}
