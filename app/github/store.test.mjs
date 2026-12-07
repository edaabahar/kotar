// node --experimental-sqlite --no-warnings app/github/store.test.mjs : a Store: github board on the fake GitHub.
import assert from 'assert';
import { openStore, nodeId } from '../store/store.mjs';
import { boardService } from '../board.mjs';
import { mcpHandler } from '../mcp/tools.mjs';
import { wakes, line } from '../serve/wake.mjs';
import { byBoardOrder } from '../rules.mjs';
import { ghClient } from './gh.mjs';
import { fakeGitHub } from './fake.mjs';

const fake = fakeGitHub({ repo: 'o/r' });
let now = Date.parse('2026-12-07T10:00:00Z');
const client = ghClient({ transport: fake.transport, now: () => fake.clock.t, sleep: async (ms) => { fake.clock.t += ms; } });
const s = openStore(':memory:', { host: 'test' });
s.putProject({ id: 'g', config: { store: 'github', github: 'o/r' } });
s.putProject({ id: 'd' }); // a db project next to it
const b = boardService(s, { github: { client, clock: () => now } });
const gh = b.github;
const task = (k) => b.taskGet('g', k);
const issue = (k) => fake.issue(Number(k.slice(1)));
const label = (k) => issue(k).labels.map((l) => l.name);

// a db project never calls GitHub
const d1 = b.taskCreate('d', { kind: 'bug', title: 'local' });
assert.equal(d1.key, 'BUG-001');
assert.equal(gh.on('d'), false);
assert.equal(fake.calls.length, 0);

// create: the issue first, its number is the key
const a = await b.taskCreate('g', { kind: 'bug', title: 'Price wrong', area: 'Shop', priority: 'high', sections: { Symptom: 'shows 0' }, files: ['ui/shop.gd'] });
assert.equal(a.key, '#1');
assert.deepEqual(label('#1'), ['area: Shop', 'bug', 'priority: high', 'status: new']);
assert.match(issue('#1').body, /^<!-- kotar:sec=Symptom -->\n## Symptom\nshows 0/);
assert.ok(fake.labels.get('status: new').color === '0e8a16'); // created with its family's colour
const c = await b.taskCreate('g', { kind: 'enh', title: 'Second', blockedBy: ['#1'] });
assert.equal(c.key, '#2');
assert.deepEqual(fake.blockedBy(2), [1]); // a dependency on GitHub
const sub = await b.taskCreate('g', { parent: '#1', kind: 'question', title: 'Which shop?' });
assert.equal(sub.key, '#3');
assert.deepEqual(fake.subIssues(1), [3]); // a sub-issue
assert.equal(task('#3').props.parent, '#1');
assert.deepEqual(gh.dirty('g'), []);
const creates = fake.writes().length;

// writes push: a transition changes the status label; done closes, leaving done reopens
b.planSet('g', '#1', { plan: 'Fix format()', tests: 'Run: x' });
b.planApprove('g', '#1');
assert.deepEqual(gh.dirty('g'), ['#1']);
let r = await gh.push('g');
assert.deepEqual([r.pushed, r.failed, r.conflicts], [['#1'], [], []]);
assert.ok(label('#1').includes('plan: approved'));
assert.match(issue('#1').body, /## Plan\nFix format\(\)/);
b.transition('g', '#3', 'planning');
b.transition('g', '#3', 'queued');
assert.throws(() => b.transition('g', '#3', 'running'), /approved/);
assert.ok(!fake.writes().slice(creates).some((w) => w.path.endsWith('/issues/3'))); // nothing pushed until push runs
await gh.push('g');
assert.ok(label('#3').includes('status: queued'));
for (const to of ['planning', 'queued', 'hold']) b.transition('g', '#2', to);
assert.throws(() => b.transition('g', '#1', 'done'), /subtasks not done/); // the rules stay in board.mjs
b.transition('g', '#2', 'done');
await gh.push('g');
assert.equal(issue('#2').state, 'closed');
assert.equal(issue('#2').state_reason, 'completed');
b.transition('g', '#2', 'queued');
await gh.push('g');
assert.equal(issue('#2').state, 'open');
assert.ok(label('#2').includes('status: queued'));
assert.deepEqual(gh.dirty('g'), []);
assert.equal((await gh.push('g')).pushed.length, 0); // nothing dirty: no call
const quiet = fake.calls.length;

// pull: our own pushes come back unchanged and apply nothing
now += 61_000;
r = await gh.pull('g');
assert.deepEqual([r.applied, r.created], [[], []]);

// a title, label and body edit on GitHub apply locally (actor github, which wakes)
const seq = s.lastSeq();
fake.userEdit(1, { title: 'Price shows 0', labels: [...label('#1').filter((l) => l !== 'priority: high'), 'priority: urgent', 'needs design'] });
fake.userEdit(3, { body: issue('#3').body.replace('<!-- kotar', '## Guidance\nask the shop owner\n\n<!-- kotar') });
r = await gh.pull('g');
assert.deepEqual(r.applied.sort(), ['#1', '#3']);
assert.equal(task('#1').props.title, 'Price shows 0');
assert.equal(task('#1').props.priority, 'urgent');
assert.deepEqual(task('#1').props.labels, ['needs design']);
assert.equal(task('#1').props.sections.Plan, 'Fix format()');
assert.equal(task('#3').props.sections.Guidance, 'ask the shop owner');
assert.deepEqual(task('#1').files, ['ui/shop.gd']);
const ev = s.eventsSince(seq).filter((e) => e.project === 'g' && wakes(e));
assert.ok(ev.length >= 2 && ev.every((e) => e.actor === 'github'), JSON.stringify(ev));
assert.deepEqual(gh.dirty('g'), ['#3']); // #1 is in kotar's form; #3's hand-written section is rewritten in it
await gh.push('g');
assert.match(issue('#3').body, /<!-- kotar:sec=Guidance -->\n## Guidance\nask the shop owner/);
assert.deepEqual(label('#1').filter((l) => l === 'needs design'), ['needs design']); // the user's label is kept

// a comment lands in Guidance (and goes up in the body on the next push)
fake.comment(1, 'Use the new price table.', 'eda');
r = await gh.pull('g');
assert.equal(r.comments, 1);
assert.match(task('#1').props.sections.Guidance, /^eda 2026-12-07: Use the new price table\.$/);
assert.ok(s.eventsSince(seq).some((e) => e.actor === 'github' && wakes(e) && /#1 changed by github: sections/.test(line(e))));
await gh.push('g');
assert.match(issue('#1').body, /## Guidance\neda 2026-12-07: Use the new price table\./);
assert.equal((await gh.pull('g')).comments, 0); // seen once
// nit: comments are found by id: one deleted and one added (the count unchanged) still brings the new one
const gone = fake.comment(1, 'to be deleted', 'eda');
await gh.pull('g');
fake.userDeleteComment(gone.id);
fake.comment(1, 'Replaced note', 'eda');
assert.equal((issue('#1').comments), 2);
assert.equal((await gh.pull('g')).comments, 1);
assert.match(task('#1').props.sections.Guidance, /eda 2026-12-07: Replaced note/);
await gh.push('g');

// an issue made on GitHub becomes a task; a pull request is skipped
fake.userCreate({ title: 'Dogs bark at night', body: 'Every night.', labels: ['bug'] });
fake.pullRequest({ title: 'a PR' });
r = await gh.pull('g');
assert.deepEqual(r.created, ['#4']);
assert.deepEqual([task('#4').props.kind, task('#4').props.status, task('#4').props.sections.Request], ['bug', 'new', 'Every night.']);
assert.ok(!s.getNode(nodeId('g', 'task', '#5')));
assert.equal(b.board('g').find((t) => t.key === '#4').title, 'Dogs bark at night');
await gh.push('g'); // kotar's form: a status label and the hidden block
assert.deepEqual(label('#4'), ['bug', 'status: new']);

// conflict: changed on both sides. GitHub's fields win; the local status comes back when the flow allows it
b.transition('g', '#4', 'planning'); // here, not pushed
fake.userEdit(4, { title: 'Dogs bark (edited)' });
r = await gh.pull('g');
assert.deepEqual(r.conflicts, ['#4']);
assert.deepEqual([task('#4').props.title, task('#4').props.status], ['Dogs bark (edited)', 'planning']);
await gh.push('g');
assert.ok(label('#4').includes('status: planning'));
// ...and goes stuck: user with both versions in Guidance when it does not
b.transition('g', '#4', 'hold'); // here (done -> hold is not a step of the flow)
fake.userEdit(4, { labels: ['bug', 'status: done'], state: 'closed' }); // GitHub: done
r = await gh.pull('g');
assert.deepEqual(r.conflicts, ['#4']);
assert.deepEqual([task('#4').props.status, task('#4').props.stuck], ['stuck', 'user']);
assert.match(task('#4').props.sections.Guidance, /GitHub: done.*Here: hold/);
await gh.push('g');
assert.equal(issue('#4').state, 'open');
assert.ok(label('#4').includes('stuck: user'));

// reads pull when the last pull is stale (60 s), through the MCP tools too
const mcp = mcpHandler(s, { board: b });
fake.userEdit(2, { title: 'Second, renamed on GitHub' });
const call = async (name, args) => JSON.parse((await mcp({ id: 1, method: 'tools/call', params: { name, arguments: args } })).result.content[0].text);
await call('board', { project: 'g' });
assert.equal(task('#2').props.title, 'Second', 'a fresh pull is not repeated');
now += 61_000;
await call('task_get', { project: 'g', key: '#2' });
assert.equal(task('#2').props.title, 'Second, renamed on GitHub');
// and writes push right after
await call('task_update', { project: 'g', key: '#2', patch: { sections: { Guidance: 'from the MCP' } } });
assert.match(issue('#2').body, /## Guidance\nfrom the MCP/);
const created = await call('task_create', { project: 'g', kind: 'exp', title: 'Try a cat hotel' });
assert.equal(created.key, '#6');
assert.ok(fake.labels.has('experiment'));
// nit: task_create pushes after it too: a link the create's own push lost goes up in the tool call
let once = true;
fake.failWhen = (m, p) => m === 'POST' && p.endsWith('/dependencies/blocked_by') && once && !(once = false);
const linked = await call('task_create', { project: 'g', kind: 'exp', title: 'Linked', priority: 'low', blockedBy: ['#2'] });
fake.failWhen = null;
assert.equal(linked.key, '#7');
assert.deepEqual(fake.blockedBy(7), [2]);

// a failed push is kept for the retry and shown in status
fake.refuse(1, { status: 500, message: 'boom' });
b.taskUpdate('g', '#2', { sections: { Guidance: 'again' } });
r = await gh.push('g');
assert.equal(r.failed[0].key, '#2');
assert.equal(gh.status('g').failed[0].key, '#2');
assert.deepEqual(gh.status('g').dirty, ['#2']);
r = await gh.push('g');
assert.deepEqual([r.pushed, gh.status('g').failed], [['#2'], []]);

// third review nit: a 404 from the dependency endpoint for an issue deleted on GitHub leaves dependencies on
const lost = await b.taskCreate('g', { kind: 'bug', title: 'Lost', priority: 'low' });
fake.failWhen = (m, p) => { if (m === 'POST' && p.endsWith(`/issues/${lost.key.slice(1)}/dependencies/blocked_by`)) fake.issues.delete(Number(lost.key.slice(1))); return false; };
b.setBlockedBy('g', lost.key, ['#2']);
r = await gh.push('g');
fake.failWhen = null;
assert.deepEqual([r.failed, gh.status('g').dependencies], [[], undefined]);

// a repo without the dependency endpoints: the link stays in the hidden block
fake.noDeps();
b.setBlockedBy('g', '#6', ['#2']);
r = await gh.push('g');
assert.deepEqual(r.failed, []);
assert.match(issue('#6').body, /"blocked_by":\["#2"\]/);
assert.equal(gh.status('g').dependencies, 'hidden block only');

// review 9: a push reads the issue first: a change made on GitHub since the last pull goes through the conflict
// path (GitHub's title stays, the local status comes back), not under a blind PATCH
b.transition('g', '#6', 'planning'); // here
fake.userEdit(6, { title: 'Cat hotel (renamed on GitHub)' }); // there, no pull in between
r = await gh.push('g');
assert.deepEqual(r.conflicts, ['#6']);
assert.equal(issue('#6').title, 'Cat hotel (renamed on GitHub)');
assert.ok(label('#6').includes('status: planning'));
assert.equal(task('#6').props.title, 'Cat hotel (renamed on GitHub)');
// nit: an issue's key is its number
assert.throws(() => b.renameTask('g', '#6', '#99'), /cannot change/);

// board order sorts #N keys by number
assert.deepEqual(b.board('g', { all: true }).filter((t) => t.priority === 'medium').map((t) => t.key), ['#2', '#6']);
assert.deepEqual(['#10', '#9', '#100'].map((key) => ({ key, props: { priority: 'medium', kind: 'bug' } })).sort(byBoardOrder).map((t) => t.key), ['#9', '#10', '#100']);
// the db project is still untouched
assert.equal(b.board('d')[0].key, 'BUG-001');
assert.ok(!fake.calls.some((c) => c.path.includes('/d/')));
assert.ok(quiet > 0);
// second review 2: the first pull of the machine that made the task (no gh:since yet) still takes a comment
{
  const f = fakeGitHub({ repo: 'o/q' });
  const c = ghClient({ transport: f.transport, now: () => f.clock.t, sleep: async (ms) => { f.clock.t += ms; } });
  const s2 = openStore(':memory:', { host: 'test' });
  s2.putProject({ id: 'q', config: { store: 'github', github: 'o/q' } });
  const b2 = boardService(s2, { github: { client: c } });
  const t1 = await b2.taskCreate('q', { kind: 'bug', title: 'Q' });
  f.comment(1, 'first words', 'eda');
  const r1 = await b2.github.pull('q');
  assert.equal(r1.comments, 1);
  assert.equal(b2.taskGet('q', t1.key).props.sections.Guidance, 'eda 2026-12-07: first words');
  assert.equal((await b2.github.pull('q')).comments, 0);
}
console.log('github store ok');
