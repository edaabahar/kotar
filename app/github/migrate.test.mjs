// node --experimental-sqlite --no-warnings app/github/migrate.test.mjs : moving a db board to the fake GitHub.
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { openStore, nodeId } from '../store/store.mjs';
import { boardService } from '../board.mjs';
import { ghClient } from './gh.mjs';
import { fakeGitHub } from './fake.mjs';
import { migrate, setStoreLines, byKey, parseArgs, ISSUE_TEMPLATES } from './migrate.mjs';

// a project root with a git repo and its kotar.md
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kotar-migrate-'));
const git = (...a) => execFileSync('git', ['-C', root, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' });
git('init', '-q', '-b', 'main');
fs.mkdirSync(path.join(root, '.claude'));
fs.writeFileSync(path.join(root, '.claude', 'kotar.md'), '# Kotar settings\n\n## Board\n- Board folder: `vault/`\n- Store: db  <!-- db: ... -->\n- Push: ask\n');
git('add', '-A');
git('commit', '-qm', 'init');
git('config', 'user.email', 't@t');
git('config', 'user.name', 't');

const s = openStore(':memory:', { host: 'pc1' });
s.putProject({ id: 'dh', root });
const b = boardService(s);
const mk = (kind, title, extra = {}) => b.taskCreate('dh', { kind, title, area: 'Dünya', ...extra }).key;
const k1 = mk('bug', 'Fence wrong', { files: ['game/fence.gd'], sections: { Symptom: 'posts stick out' } });
const k2 = mk('enh', 'Town hall', { blockedBy: [k1], sections: { Request: 'a town' } });
const k3 = mk('bug', 'Lamp too big');
const k4 = mk('exp', 'Dense town');
b.subtaskCreate('dh', { parent: k2, sub: 'question', title: 'How big?' });
for (const to of ['planning', 'queued', 'done']) b.transition('dh', k3, to); // a done task
b.renameTask('dh', k4, 'EXP-010', { reason: 'clash' }); // an earlier alias
s.putNode({ project: 'dh', kind: 'task', key: 'BUG-010', props: { kind: 'bug', title: 'Big plan', status: 'done', priority: 'low', area: '', sections: { Plan: 'x'.repeat(130_000) } } });
const keys = s.nodes('dh', 'task').map((n) => n.key).sort(byKey);
assert.deepEqual(keys, ['BUG-001', 'BUG-002', 'BUG-010', 'ENH-001', 'ENH-001.1', 'EXP-010']);

const fake = fakeGitHub({ repo: 'eda/dh' });
const client = ghClient({ transport: fake.transport, now: () => fake.clock.t, sleep: async (ms) => { fake.clock.t += ms; } });
const lines = [];
const out = (l) => lines.push(l);

// --dry-run: the plan, nothing sent (no request at all)
const dry = await migrate(s, 'dh', { repo: 'eda/dh', dryRun: true, client, out });
assert.equal(fake.calls.length, 0);
assert.match(lines[0], /dry run: nothing is sent/);
assert.match(lines[2], /^issue templates \(added if missing, committed\): \.github\/ISSUE_TEMPLATE\/bug\.md, \.github\/ISSUE_TEMPLATE\/enhancement\.md, \.github\/ISSUE_TEMPLATE\/experiment\.md$/);
assert.match(lines[1], /^labels \(created if missing\): area: Dünya, bug, enhancement, experiment, priority: low, priority: medium, status: done, status: new$/);
assert.match(lines.find((l) => l.startsWith('BUG-002')), /closed Lamp too big {2}\[area: Dünya, bug, priority: medium, status: done\]/);
assert.match(lines.find((l) => l.startsWith('BUG-010')), /\(\+1 overflow section\)/);
assert.match(lines.at(-1), /^total: 6 tasks \(4 open, 2 closed\), 8 labels, 0 already moved/);
assert.deepEqual([dry.open, dry.closed], [4, 2]);

// --limit 2: exactly two issues, in key order, the done one closed
lines.length = 0;
let r = await migrate(s, 'dh', { repo: 'eda/dh', limit: 2, client, out });
assert.deepEqual([r.created, r.done, r.left], [2, false, 4]);
assert.equal(fake.issues.size, 2);
assert.deepEqual([fake.issue(1).title, fake.issue(2).title], ['Fence wrong', 'Lamp too big']);
assert.equal(fake.issue(2).state, 'closed');
assert.match(fake.issue(1).body, /<!-- kotar:key=BUG-001 -->/);
assert.equal(s.meta.get('gh:map:dh:BUG-001'), '1');
assert.ok(s.getNode(nodeId('dh', 'task', 'BUG-001')), 'keys stay until every task has its issue');

// a stop after an issue was made but before meta recorded it: the rerun finds the marker, no duplicate
const made = await client.send('POST', 'repos/eda/dh/issues', { title: 'Big plan', body: 'x\n\n<!-- kotar:key=BUG-010 -->\n<!-- kotar {} -->' });
assert.equal(made.number, 3);
r = await migrate(s, 'dh', { repo: 'eda/dh', limit: 1, client, out });
assert.deepEqual([r.resumed, r.created], [1, 1]);
assert.equal(s.meta.get('gh:map:dh:BUG-010'), '3');
assert.equal(fake.issue(4).title, 'Town hall');
assert.equal(fake.issues.size, 4);

// the full run: the rest, then new keys, links, kotar.md
r = await migrate(s, 'dh', { repo: 'eda/dh', client, out });
assert.equal(r.done, true);
assert.equal(fake.issues.size, 6);
assert.deepEqual([...fake.issues.values()].map((i) => i.title), ['Fence wrong', 'Lamp too big', 'Big plan', 'Town hall', 'How big?', 'Dense town']);
assert.deepEqual(s.nodes('dh', 'task').map((n) => n.key).sort(), ['#1', '#2', '#3', '#4', '#5', '#6']);
const t = (k) => b.taskGet('dh', k);
assert.deepEqual(t('#1').props.alias, ['BUG-001']);
assert.deepEqual(t('#6').props.alias, ['EXP-001', 'EXP-010']);
assert.match(fake.issue(6).body, /<!-- kotar:key=EXP-010 -->/); // the marker is the key it had when it moved
assert.deepEqual(t('#4').blockedBy, ['#1']);
assert.deepEqual(t('#5').props.parent, '#4');
assert.deepEqual(t('#1').files, ['game/fence.gd']);
assert.deepEqual(fake.subIssues(4), [5]); // sub-issue
assert.deepEqual(fake.blockedBy(4), [1]); // dependency
assert.match(fake.issue(4).body, /"blocked_by":\["#1"\]/); // the body now names #N keys
assert.equal(fake.issue(3).state, 'closed');
assert.equal(fake.comments(3).length, 3); // the Plan past GitHub's limit, in overflow comments
assert.ok(fake.issue(3).body.length < 65536);
const md = fs.readFileSync(path.join(root, '.claude', 'kotar.md'), 'utf8');
assert.match(md, /^- Store: github {2}<!--/m);
assert.match(md, /^- GitHub: eda\/dh$/m);
assert.doesNotMatch(md, /Store: db/);
assert.equal(r.committed, true);
assert.match(git('log', '-1', '--format=%s'), /Store: github, eda\/dh/);
assert.equal(git('status', '--porcelain'), '');
assert.equal(b.github.on('dh'), true);
assert.deepEqual(b.github.dirty('dh'), []);

// a rerun changes nothing and sends no write
const before = fake.writes().length;
r = await migrate(s, 'dh', { repo: 'eda/dh', client, out });
assert.deepEqual([r.created, r.renamed, r.pushed, r.done], [0, 0, 0, true]);
assert.equal(fake.writes().length, before);

// issue templates: one per kind, labelled with its kind, committed with kotar.md
const tpl = (f) => path.join(root, '.github', 'ISSUE_TEMPLATE', f);
assert.deepEqual(ISSUE_TEMPLATES, ['bug.md', 'enhancement.md', 'experiment.md']);
for (const [f, label, sec] of [['bug.md', 'bug', 'Symptom'], ['enhancement.md', 'enhancement', 'Request'], ['experiment.md', 'experiment', 'Measure']])
  assert.match(fs.readFileSync(tpl(f), 'utf8'), new RegExp(`^labels: ${label}$[\\s\\S]*^## ${sec}$`, 'm'));
assert.match(git('show', '--name-only', '--format=', 'HEAD~0'), /\.github\/ISSUE_TEMPLATE\/bug\.md/);
// a repo moved before templates existed, or one whose own template differs: a rerun adds the missing ones only
git('rm', '-q', '.github/ISSUE_TEMPLATE/experiment.md');
fs.writeFileSync(tpl('bug.md'), '---\nname: Ours\n---\n');
git('commit', '-qam', 'own bug template');
r = await migrate(s, 'dh', { repo: 'eda/dh', client, out });
assert.deepEqual([r.done, r.templates, r.committed], [true, ['.github/ISSUE_TEMPLATE/experiment.md'], true]);
assert.equal(fs.readFileSync(tpl('bug.md'), 'utf8'), '---\nname: Ours\n---\n');
assert.equal(git('log', '-1', '--format=%s').trim(), 'kotar: GitHub issue templates for the board');
assert.equal(git('status', '--porcelain'), '');
assert.equal(fake.writes().length, before);

// another machine: an empty db fills from the issues on its first pull (which wakes nobody)
const s2 = openStore(':memory:', { host: 'pc2' });
s2.putProject({ id: 'dh', config: { store: 'github', github: 'eda/dh' } });
const b2 = boardService(s2, { github: { client } });
const fill = await b2.github.pull('dh');
assert.equal(fill.created.length, 6);
assert.deepEqual(b2.taskGet('dh', '#3').props.sections.Plan.length, 130_000);
assert.deepEqual(b2.taskGet('dh', '#4').blockedBy, ['#1']);
assert.deepEqual(b2.taskGet('dh', '#6').props.alias, ['EXP-001', 'EXP-010']);
assert.ok(s2.eventsSince(0).every((e) => e.actor !== 'github'));
assert.deepEqual(b2.github.dirty('dh'), []);

// kotar.md lines on their own
assert.match(setStoreLines('# x\n', 'a/b'), /## Board\n- Store: github .*\n- GitHub: a\/b/);
assert.equal(setStoreLines(setStoreLines('- Store: db\n', 'a/b'), 'a/b'), setStoreLines('- Store: db\n', 'a/b'));
fs.rmSync(root, { recursive: true, force: true });

// review 5: the command line runs nothing on a typo or a bad limit
assert.deepEqual(parseArgs(['dh', '--limit=3']), { project: 'dh', repo: undefined, db: undefined, dryRun: false, limit: 3, now: null });
assert.equal(parseArgs(['dh', '--limit', '0']).limit, 0);
assert.equal(parseArgs(['--dry-run', 'dh', '--repo=o/r']).repo, 'o/r');
assert.throws(() => parseArgs(['dh', '--repo=']), /--repo needs a value/); // third review nit: an empty --repo=
assert.equal(parseArgs(['dh', '--retry-links']).now, 'retry-links');
for (const bad of [['dh', '--repo='], ['dh', '--status', '--repo', 'o/r'], ['dh', '--dryrun'], ['dh', '--limit', 'abc'], ['dh', '--limit=-1'], ['dh', '--limit=2.5'], ['dh', '--limit'], ['dh', 'x'], [], ['dh', '--status', '--limit', '3'], ['dh', '--repo', 'nope']])
  assert.throws(() => parseArgs(bad), Error, bad.join(' '));

// review 1-4, 7: a second board, a failed final push, an old-board machine, comments on two machines
{
  const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'kotar-migrate2-'));
  const g2 = (...a) => execFileSync('git', ['-C', root2, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' });
  g2('init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(root2, '.claude'));
  fs.writeFileSync(path.join(root2, '.claude', 'kotar.md'), '## Board\n- Store: db\n');
  g2('add', '-A');
  g2('commit', '-qm', 'init');
  const s5 = openStore(':memory:', { host: 'pc1' });
  s5.putProject({ id: 'm', root: root2 });
  const b5 = boardService(s5);
  const A = b5.taskCreate('m', { kind: 'bug', title: 'A' }).key;
  const B = b5.taskCreate('m', { kind: 'enh', title: 'B', blockedBy: [A] }).key;
  const C = b5.subtaskCreate('m', { parent: B, sub: 'question', title: 'C' }).key;
  b5.transition('m', A, 'planning'); // a time mark under the old key
  const ex = s5.exportProject('m'); // the old board, as another machine still has it
  const f5 = fakeGitHub({ repo: 'eda/m' });
  const c5 = ghClient({ transport: f5.transport, now: () => f5.clock.t, sleep: async (ms) => { f5.clock.t += ms; } });
  const b5g = boardService(s5, { github: { client: c5 } });
  // 1: B's final rewrite (with #N keys) fails: no switch, done: false
  f5.failWhen = (m, p, body) => m === 'PATCH' && p.endsWith('/issues/2') && String(body?.body).includes('"#1"');
  let r5 = await migrate(s5, 'm', { repo: 'eda/m', client: c5, out: () => {}, board: b5g });
  assert.deepEqual([r5.done, r5.failed.map((x) => x.key)], [false, ['#2']]);
  assert.match(fs.readFileSync(path.join(root2, '.claude', 'kotar.md'), 'utf8'), /Store: db/);
  assert.equal(b5g.github.on('m'), false);
  // a pull meanwhile keeps what is here (alias, links); GitHub's pre-move body does not win
  await b5g.github.pull('m');
  assert.deepEqual([b5g.taskGet('m', '#2').props.alias, b5g.taskGet('m', '#2').blockedBy], [[B], ['#1']]);
  f5.failWhen = null;
  r5 = await migrate(s5, 'm', { repo: 'eda/m', client: c5, out: () => {}, board: b5g });
  assert.equal(r5.done, true);
  assert.match(f5.issue(2).body, /<!-- kotar:key=ENH-001 -->/);
  assert.match(f5.issue(2).body, /"blocked_by":\["#1"\]/);
  assert.deepEqual(f5.blockedBy(2), [1]);
  // 7: time marks made under the old key count for #N
  assert.ok(b5g.marks('m').every((x) => x.id.startsWith('#')));
  assert.match(b5g.timeShow('m', '#1'), /plan/);
  // 4: a dependency GitHub already has (422) is skipped alone; dependencies stay on for the project
  s5.meta.del('gh:links:m:#2');
  const r4 = await b5g.github.push('m');
  assert.deepEqual([r4.failed, b5g.github.status('m').dependencies], [[], undefined]);
  assert.ok(f5.calls.some((c) => c.method === 'POST' && c.path.endsWith('/issues/2/dependencies/blocked_by')));
  // 3: a comment: pc1 puts it in Guidance and pushes the body
  f5.comment(1, 'Ship it', 'eda');
  await b5g.github.pull('m');
  await b5g.github.push('m');
  assert.match(f5.issue(1).body, /eda 2026-12-07: Ship it/);
  // 2: a machine with the old board: its tasks take their #N keys, none twice
  const s6 = openStore(':memory:', { host: 'pc2' });
  s6.putProject({ id: 'm', config: { store: 'github', github: 'eda/m' } });
  for (const n of ex.nodes) s6.putNode({ project: 'm', kind: n.kind, key: n.key, props: n.props });
  for (const e of ex.edges) s6.link(e.src, e.dst, e.kind, { props: e.props, weight: e.weight });
  const b6 = boardService(s6, { github: { client: c5 } });
  await b6.github.pull('m');
  assert.deepEqual(s6.nodes('m', 'task').map((n) => n.key).sort(), ['#1', '#2', '#3']);
  assert.deepEqual([b6.taskGet('m', '#3').props.parent, b6.taskGet('m', '#3').props.alias.includes(C)], ['#2', true]);
  assert.deepEqual(b6.taskGet('m', '#2').subtasks.map((x) => x.key), ['#3']);
  assert.deepEqual([b6.taskGet('m', '#2').props.alias, b6.taskGet('m', '#2').blockedBy], [[B], ['#1']]);
  assert.ok(!b6.startable('m').some((x) => !x.key.startsWith('#')));
  // 3: its first pull takes the comment from the body only (once)
  const guid = () => b6.taskGet('m', '#1').props.sections.Guidance.split('\n').filter((l) => l.includes('Ship it')).length;
  assert.equal(guid(), 1);
  // 4: and its first push sends no link again
  const w = f5.writes().length;
  await b6.github.push('m');
  assert.equal(f5.writes().length, w);
  // 3: a later comment, put in the body by pc1, comes to pc2 once (body and comment)
  f5.comment(1, 'Second note', 'eda');
  await b5g.github.pull('m');
  await b5g.github.push('m');
  await b6.github.pull('m');
  assert.equal(b6.taskGet('m', '#1').props.sections.Guidance.split('\n').filter((l) => l.includes('Second note')).length, 1);
  assert.equal(guid(), 1);
  // second review 1: a comment of several lines, once on each machine
  f5.comment(1, 'line one\nline two', 'eda');
  await b5g.github.pull('m');
  await b5g.github.push('m');
  await b6.github.pull('m');
  for (const b of [b5g, b6]) assert.equal(b.taskGet('m', '#1').props.sections.Guidance.split('line one').length, 2);
  // nit: a dependency pc2 removes is not removed again by pc1 after its pull
  b6.setBlockedBy('m', '#2', []);
  await b6.github.push('m');
  await b5g.github.pull('m');
  await b5g.github.push('m');
  assert.equal(f5.calls.filter((c) => c.method === 'DELETE' && c.path.includes('/dependencies/blocked_by/')).length, 1);
  assert.deepEqual(f5.blockedBy(2), []);
  // second review 4: a link to an issue that does not exist is that link's problem; dependencies stay on
  b5g.setBlockedBy('m', '#2', ['#99', '#1']);
  const r9 = await b5g.github.push('m');
  assert.deepEqual([r9.failed, b5g.github.status('m').dependencies], [[], undefined]);
  assert.deepEqual(f5.blockedBy(2), [1]);
  assert.match(f5.issue(2).body, /"blocked_by":\["#1","#99"\]/); // kept in the hidden block
  // ...and --retry-links turns a family back on and sends the links again (422 for the ones GitHub has)
  s5.meta.set('gh:nodeps:m', 'was missing');
  assert.equal(b5g.github.status('m').dependencies, 'hidden block only');
  const rr = await b5g.github.retryLinks('m');
  assert.deepEqual([rr.failed, b5g.github.status('m').dependencies], [[], undefined]);
  // third review 1: a short comment that is part of an earlier one still comes, once on each machine (by id)
  f5.comment(1, 'ok then, ship it', 'eda');
  await b5g.github.pull('m');
  await b5g.github.push('m');
  f5.comment(1, 'ok', 'eda');
  assert.equal((await b5g.github.pull('m')).comments, 1);
  await b5g.github.push('m');
  await b6.github.pull('m');
  for (const b of [b5g, b6]) assert.equal(b.taskGet('m', '#1').props.sections.Guidance.split('\n').filter((l) => l === 'eda 2026-12-07: ok').length, 1);
  // third review 2: a CRLF comment is the same text on both machines, once
  f5.comment(1, 'one\r\ntwo', 'eda');
  await b5g.github.pull('m');
  await b5g.github.push('m');
  await b6.github.pull('m');
  for (const b of [b5g, b6]) {
    const g = b.taskGet('m', '#1').props.sections.Guidance;
    assert.deepEqual([g.split('eda 2026-12-07: one\ntwo').length, g.includes('\r')], [2, false]);
  }
  assert.deepEqual([b5g.github.dirty('m'), (await b6.github.pull('m')).comments], [[], 0]);
  // third review 3: a dependency whose POST failed is sent again after a pull (gh:links is what GitHub has)
  b5g.setBlockedBy('m', '#2', []);
  await b5g.github.push('m');
  f5.failWhen = (m, p) => m === 'POST' && p.endsWith('/issues/2/dependencies/blocked_by');
  b5g.setBlockedBy('m', '#2', ['#1']);
  assert.deepEqual((await b5g.github.push('m')).failed.map((x) => x.key), ['#2']);
  f5.failWhen = null;
  f5.userEdit(2, { title: 'B, renamed on GitHub' });
  await b5g.github.pull('m');
  assert.deepEqual((await b5g.github.push('m')).failed, []);
  assert.deepEqual(f5.blockedBy(2), [1]);
  fs.rmSync(root2, { recursive: true, force: true });
}
console.log('migrate ok');
