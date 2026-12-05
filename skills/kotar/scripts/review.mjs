// Facts for a task's post-merge review: how long it took, whether it stayed inside its plan.
// Usage: node review.mjs <note.md> <branch> [repo dir]   (run from the main checkout, before merging)
// Prints JSON: { minutes, budget, commits, planned, touched, outside, untouched, flags }
// The board MCP's `review_facts` calls facts() with the task from the db instead of a note.
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const BUDGET = { S: 20, M: 60, L: 120 }; // shortcut: fixed minutes per size, tune from the board's own history once there is some

export function facts({ planned, size, started, nudges, retries, branch, repo = '.' }) {
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  size = String(size || 'M').toUpperCase();
  const ref = `refs/heads/${branch}`;
  const finished = Date.parse(git('log', '-1', '--format=%cI', ref));
  const start = Date.parse(started);
  const minutes = Number.isNaN(start) ? null : Math.max(0, Math.round((finished - start) / 60000));
  const touched = git('diff', '--name-only', `main...${ref}`).split('\n').filter(Boolean);
  const under = (f, p) => f === p || f.startsWith(p.replace(/\/?$/, '/'));
  const outside = touched.filter((f) => !planned.some((p) => under(f, p)) && !f.startsWith('docs/'));
  const untouched = planned.filter((p) => !touched.some((f) => under(f, p)));

  const flags = [];
  if (minutes !== null && minutes > (BUDGET[size] ?? BUDGET.M)) flags.push('slow');
  if (outside.length) flags.push('scope-drift');
  if (planned.length && untouched.length === planned.length) flags.push('plan-missed');
  if (Number(nudges) >= 2) flags.push('stalled');
  if (Number(retries) >= 1) flags.push('merge-retried');
  return { minutes, budget: BUDGET[size] ?? BUDGET.M, commits: Number(git('rev-list', '--count', `main..${ref}`)), planned, touched, outside, untouched, flags };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [notePath, branch, repo = '.'] = process.argv.slice(2);
  if (!notePath || !branch) throw new Error('usage: node review.mjs <note.md> <branch> [repo dir]');
  const note = fs.readFileSync(notePath, 'utf8');
  const field = (k) => note.match(new RegExp(`^${k}:[ \\t]*(.*)$`, 'm'))?.[1].trim() ?? '';
  const section = (name) => note.split(/^## /m).find((s) => s.startsWith(name))?.slice(name.length) ?? '';
  // Dosyalar: boards that keep their notes in Turkish (pixy-dixy).
  const planned = [...(section('Files') || section('Dosyalar')).matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  console.log(JSON.stringify(facts({ planned, size: field('size'), started: field('started'), nudges: field('nudges'), retries: field('retries'), branch, repo }), null, 2));
}
