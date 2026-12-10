// node --experimental-sqlite --no-warnings app/serve/server.test.mjs : the daemon on a temp db and a temp git repo.
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { openStore } from '../store/store.mjs';
import { boardService } from '../board.mjs';
import { startServer } from './server.mjs';
import { wakes, summary } from './wake.mjs';
import { ghClient } from '../github/gh.mjs';
import { fakeGitHub } from '../github/fake.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kotar-serve-'));
const git = (...a) => execFileSync('git', ['-C', root, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' });
git('init', '-q', '-b', 'main');
git('commit', '-q', '--allow-empty', '-m', 'init');
git('update-ref', 'refs/kotar/verified', 'HEAD');
git('checkout', '-qb', 'w');
git('commit', '-q', '--allow-empty', '-m', 'work');
git('checkout', '-q', 'main');

const store = openStore(':memory:', { host: 'test' });
store.putProject({ id: 'p', root });
const b = boardService(store);
b.taskCreate('p', { kind: 'bug', title: 'Price', area: 'Shop' }); // before its merge names BUG-001 in git history
git('merge', '-q', '--no-ff', '-m', 'Merge BUG-001', 'w');
b.planSet('p', 'BUG-001', { plan: 'x', risk: 'high' });

const fake = fakeGitHub({ repo: 'o/g' }); // Store: github projects talk to this, never to GitHub
const github = { client: ghClient({ transport: fake.transport, now: () => fake.clock.t, sleep: async (ms) => { fake.clock.t += ms; } }) };
const s = await startServer({ store, port: 0, token: 't0k', tick: { tail: 20, beats: 1e6, git: 1e6, time: 1e6, sync: 1e6, github: 1e6 }, github });
const get = async (p, init) => (await fetch(s.url + p, init)).json();
const post = (p, body) => get(p, { method: 'POST', body: JSON.stringify(body) });

assert.deepEqual((await get('/api/projects')).map((p) => p.id), ['p']);
assert.equal((await get('/api/p/p/board'))[0].key, 'BUG-001');
assert.equal((await get('/api/p/p/inbox')).plans.length, 1);
const d = await get('/api/p/p/derived');
assert.deepEqual(d.waiting, [{ key: 'BUG-001', why: 'plan not approved' }]);
assert.equal(d.checkpoint.waiting, 1); // one merge since refs/kotar/verified; the board is idle
assert.equal(d.checkpoint.why, 'board idle');
assert.equal((await get('/api/nope')).error, 'not found');

// WebSocket: hello → snapshot; a command → ack, then the event and the new derived state arrive
const ws = new WebSocket(s.url.replace('http', 'ws') + '/ws');
const inbox = [];
ws.onmessage = (m) => inbox.push(JSON.parse(m.data));
await new Promise((r) => (ws.onopen = r));
const until = async (pred) => { for (let i = 0; i < 200 && !inbox.some(pred); i++) await new Promise((r) => setTimeout(r, 10)); return inbox.find(pred); };
ws.send(JSON.stringify({ type: 'hello' }));
assert.equal((await until((m) => m.type === 'snapshot')).projects[0].id, 'p');
ws.send(JSON.stringify({ type: 'cmd', id: 1, op: 'approve', args: { project: 'p', key: 'BUG-001' } }));
assert.ok(await until((m) => m.type === 'ack' && m.id === 1));
assert.deepEqual((await until((m) => m.type === 'derived' && m.startable?.length)).startable, ['BUG-001']);
ws.send(JSON.stringify({ type: 'cmd', id: 2, op: 'transition', args: { project: 'p', key: 'BUG-001', to: 'running' } }));
assert.match((await until((m) => m.type === 'reject' && m.id === 2)).why, /intent start/);

// the orchestrator's long-poll wakes on a UI request, not on its own writes
const lease = await post('/api/lease', { project: 'p', session: 'A', host: 'h1' });
assert.deepEqual(lease, { ok: true });
assert.equal((await post('/api/lease', { project: 'p', session: 'B', host: 'h2' })).holder.host, 'h1');
assert.equal((await get('/api/p/p/derived')).lease.live, true);
const first = await get('/api/wait?project=p'); // no since: answers at once with where the log is
assert.deepEqual(first, { seq: store.lastSeq(), events: [] });
const since = store.lastSeq();
const waiting = get(`/api/wait?project=p&since=${since}&timeout=5000`);
b.timeMark('p', 'BUG-001', 'test'); // not a wake
ws.send(JSON.stringify({ type: 'cmd', id: 3, op: 'intent', args: { project: 'p', op: 'start', task: 'BUG-001' } }));
const woke = await waiting;
assert.equal(woke.events.length, 1);
assert.match(woke.events[0].line, /UI asks start BUG-001/);
assert.equal((await get(`/api/wait?project=p&since=${woke.seq}&timeout=50`)).events.length, 0);
// /time carries the report's numbers as data for the dashboard charts
const time = await get('/api/p/p/time');
assert.ok(time.data.phases.some((r) => r.phase === 'test'));
assert.equal(time.data.open[0].id, 'BUG-001');

// the New task popup: the user's words ride in the wake line
const reported = get(`/api/wait?project=p&since=${woke.seq}&timeout=5000`);
ws.send(JSON.stringify({ type: 'cmd', id: 4, op: 'intent', args: { project: 'p', op: 'report', args: { text: 'Price\n  rounds up', queue: true } } }));
assert.match((await reported).events[0].line, /^UI reports \(I-\d+\): "Price rounds up"$/);

// a newly startable task became an alert event (it wakes too)
assert.ok(store.eventsOf('p', 'alert').some((e) => e.patch.text === 'BUG-001 can start'));
assert.match(summary(store.eventsSince(since, 100).filter(wakes)), /^kotar: \d+ events? \(#\d+/);

// MCP over HTTP
const m = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'board', arguments: { project: 'p' } } });
assert.equal(JSON.parse(m.result.content[0].text)[0].key, 'BUG-001');
assert.equal((await fetch(s.url + '/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })).status, 202);

// board_wait: the orchestrator's watch inside its own turn blocks until a wake-worthy event, then returns it
const mark = store.lastSeq();
const watched = post('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'board_wait', arguments: { project: 'p', since: mark, timeout: 10 } } });
b.timeMark('p', 'BUG-001', 'review'); // not a wake: it keeps waiting
setTimeout(() => b.intentAdd('p', { op: 'hold', task: 'BUG-001' }, 'user'), 300);
const w = JSON.parse((await watched).result.content[0].text);
assert.deepEqual(w.events.map((e) => e.line.replace(/\(I-\d+\)/, '')), ['UI asks hold BUG-001 ']);
assert.equal(w.seq, store.lastSeq());

// a side session's turn end (kotar's hook posts turn_end) wakes the watch with no heartbeat from the model
const wt = path.join(root, '.claude', 'worktrees', 'side');
git('worktree', 'add', '-q', '-b', 'claude/side', wt);
b.taskUpdate('p', 'BUG-001', { branch: 'claude/side' });
const ended = get(`/api/wait?project=p&since=${store.lastSeq()}&timeout=5000`);
const turnStart = new Date().toISOString();
assert.deepEqual(await post('/api/cmd', { op: 'turn_end', args: { cwd: wt, session: 'S1', since: turnStart } }), { task: 'BUG-001' });
assert.deepEqual((await ended).events.map((e) => e.line), ['BUG-001 session idle: turn ended on claude/side']);
// a session that reported this turn already woke the board: no second wake
b.heartbeat('p', { session: 'S1', task: 'BUG-001', state: 'reporting', note: 'done' });
assert.equal(await post('/api/cmd', { op: 'turn_end', args: { cwd: wt, session: 'S1', since: turnStart } }), null);
// the main checkout's branch belongs to no task
assert.equal(await post('/api/cmd', { op: 'turn_end', args: { cwd: root, session: 'S2' } }), null);

// with claimSilenceMin 0 the daemon's beats() releases a silent claim and the wait line says so
store.putProject({ id: 'r', root, config: { claimSilenceMin: 0 } });
const rk = b.taskCreate('r', { kind: 'enh', title: 'Claimed' }).key;
b.planSet('r', rk, { plan: 'x' });
b.planApprove('r', rk);
b.transition('r', rk, 'running');
b.claim('r', rk, { session: 'local_x', role: 'developer' });
const rFirst = await get('/api/wait?project=r'); // a round trip: the claim is older than now by then
const released = get(`/api/wait?project=r&since=${rFirst.seq}&timeout=5000`);
s.beats();
const rl = (await released).events.map((e) => e.line);
assert.ok(rl.includes(`${rk} claim of local_x (developer) released: silent 0 min`), rl.join('; '));
assert.equal(b.taskGet('r', rk).props.status, 'queued');

// Store: github: the timer pulls GitHub's changes (they wake like a UI edit) and pushes what is dirty here
store.putProject({ id: 'g', config: { store: 'github', github: 'o/g' } });
await s.githubSync();
assert.equal(fake.writes().length, 0);
const gFirst = await get('/api/wait?project=g');
fake.userCreate({ title: 'Made on github.com', labels: ['bug'] });
await s.githubSync(); // first fill: no wake
assert.equal(b.taskGet('g', '#1').props.title, 'Made on github.com');
assert.equal(fake.issue(1).labels.map((l) => l.name).join(), 'bug,status: new'); // and written back in kotar's form
const gWait = get(`/api/wait?project=g&since=${store.lastSeq()}&timeout=5000`);
fake.userEdit(1, { title: 'Renamed on github.com' });
await s.githubSync();
assert.match((await gWait).events.map((e) => e.line).join('; '), /#1 changed by github: title/);
assert.ok(gFirst.events.length === 0);
// a UI create waits for its issue number; a UI edit goes up at once
ws.send(JSON.stringify({ type: 'cmd', id: 5, op: 'create', args: { project: 'g', kind: 'enh', title: 'From the dashboard' } }));
assert.equal((await until((m) => m.type === 'ack' && m.id === 5)).result.key, '#2');
assert.equal(fake.issue(2).title, 'From the dashboard');
await post('/api/cmd', { op: 'update', args: { project: 'g', key: '#2', patch: { sections: { Guidance: 'from the UI' } } } });
for (let i = 0; i < 100 && !/from the UI/.test(fake.issue(2).body); i++) await new Promise((r) => setTimeout(r, 10));
assert.match(fake.issue(2).body, /## Guidance\nfrom the UI/);

// board_wait says what it waits on (each task in work and its session's last beat) and never runs past 5 minutes
store.putProject({ id: 'w', root });
const wk = b.taskCreate('w', { kind: 'enh', title: 'Watched' }).key;
b.planSet('w', wk, { plan: 'x' });
b.planApprove('w', wk);
b.transition('w', wk, 'running', { fields: { session: 'local_w' } });
b.heartbeat('w', { session: 'local_w', task: wk, state: 'working', note: 'unit tests' });
const t0 = Date.now();
const ww = JSON.parse((await post('/mcp', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'board_wait', arguments: { project: 'w', timeout: 1 } } })).result.content[0].text);
assert.deepEqual(ww.events, []);
assert.ok(Date.now() - t0 < 3000);
assert.deepEqual(ww.waiting, [`${wk} running: working 0 min ago (unit tests)`]);
const tools = (await post('/mcp', { jsonrpc: '2.0', id: 4, method: 'tools/list' })).result.tools;
assert.match(tools.find((x) => x.name === 'board_wait').inputSchema.properties.timeout.description, /max 300/);

// the dashboard is served
assert.match(await (await fetch(s.url + '/')).text(), /<title>kotar<\/title>/);

ws.close();
await s.close();
fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
console.log('serve ok');
