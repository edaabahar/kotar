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
import { migrate, setStoreLines, byKey } from './migrate.mjs';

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
const made = await client.send('POST', 'repos/eda/dh/issues', { title: 'Big plan', body: 'x\n\n<!-- kotar:key=BUG-010 -->' });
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
console.log('migrate ok');
