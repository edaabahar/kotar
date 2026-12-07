// kotar serve: the daemon. REST + WebSocket + the dashboard, a rules engine over the event log, periodic checks,
// the orchestrator's lease and wake long-poll, and the board MCP over HTTP (/mcp) for other machines.
// Usage: node --experimental-sqlite --no-warnings app/serve/server.mjs [--port 4747] [--lan]
//   --lan listens on every interface; requests not from this machine need the token in ~/.kotar/token
//   (header "Authorization: Bearer <token>" or ?token=).
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { openStore, defaultDbPath } from '../store/store.mjs';
import { boardService } from '../board.mjs';
import { kgService } from '../kg.mjs';
import { mcpHandler } from '../mcp/tools.mjs';
import { syncProject } from '../sync.mjs';
import { accept } from './ws.mjs';
import { wakes, line } from './wake.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI = path.join(HERE, '..', 'ui');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const LEASE_MS = 60_000;
const SILENT_MS = 15 * 60_000; // a running task with no heartbeat or event this long gets an alert
const MERGE_WAIT_MS = 30 * 60_000; // step 5: the oldest branch waiting this long gets an alert

export const tokenFile = () => path.join(path.dirname(defaultDbPath()), 'token');
export function readToken() {
  const f = tokenFile();
  if (!fs.existsSync(f)) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, crypto.randomBytes(24).toString('hex'));
  }
  return fs.readFileSync(f, 'utf8').trim();
}

// `github`: options for Store: github projects (app/github/store.mjs; tests pass a client on a fake transport).
export function startServer({ store = openStore(), port = 4747, host = '127.0.0.1', token = readToken(), tick = { tail: 250, beats: 5000, git: 10000, time: 30000, sync: 3600_000 }, github } = {}) {
  tick = { github: 60_000, ...tick };
  const board = boardService(store, { github });
  const kg = kgService(store);
  const mcp = mcpHandler(store, { actor: 'remote', board, kg });
  const clients = new Set();
  const waiters = new Set(); // long-polls: { project, since, resolve }
  const leases = new Map(); // project → { session, host, at }
  const derived = new Map(); // project → last derived JSON
  const raised = new Set(); // alerts already raised: "<project> <task> <kind>"
  const gitState = new Map(); // project → checkpointDue result
  let seen = store.lastSeq();

  const broadcast = (msg) => { for (const c of clients) c.send(msg); };
  const alert = (project, task, kind, text) => {
    const k = `${project} ${task} ${kind}`;
    if (raised.has(k)) return;
    raised.add(k);
    store.record(project, task ? `${project}:task:${task}` : null, 'alert', { kind, text }, { actor: 'kotar-serve' });
  };

  // The rules engine's view of a project; broadcast only when it changed. A newly startable task is an alert.
  function derive(project) {
    const start = board.startable(project);
    const inbox = board.inbox(project);
    const lease = leases.get(project);
    const d = {
      project,
      counts: board.projects().find((p) => p.id === project)?.counts ?? {},
      startable: start.filter((s) => s.ok).map((s) => s.key),
      waiting: start.filter((s) => !s.ok).map((s) => ({ key: s.key, why: s.why })),
      inbox: { questions: inbox.questions.length, plans: inbox.plans.length, stuck: inbox.stuck.length },
      checkpoint: gitState.get(project) ?? null,
      lease: lease ? { session: lease.session, host: lease.host, age: Date.now() - lease.at, live: Date.now() - lease.at < LEASE_MS } : null,
    };
    const before = derived.get(project);
    const json = JSON.stringify({ ...d, lease: d.lease && { ...d.lease, age: 0 } });
    if (before?.json === json) return before.d;
    for (const k of d.startable) if (!before?.d.startable.includes(k)) alert(project, k, `startable@${store.getNode(`${project}:task:${k}`)?.ver}`, `${k} can start`);
    derived.set(project, { json, d });
    broadcast({ type: 'derived', ...d });
    return d;
  }

  // Events tail: broadcast, re-derive the projects they touch, answer long-polls.
  function tail() {
    const events = store.eventsSince(seen, 500);
    if (!events.length) return;
    seen = events.at(-1).seq;
    const touched = new Set(events.map((e) => e.project).filter(Boolean));
    for (const e of events) broadcast({ type: 'event', ...e });
    for (const p of touched) if (store.project(p)) derive(p);
    for (const w of [...waiters]) {
      const hit = events.filter((e) => e.seq > w.since && e.project === w.project && wakes(e));
      if (hit.length) w.resolve(hit);
    }
  }

  function beats() {
    const now = Date.now();
    for (const p of store.projects()) {
      derive(p.id); // a lease that stopped renewing turns from live to gone here
      board.releaseSilent(p.id, { now }, 'kotar-serve'); // claims and the land lock of silent sessions (their events wake)
      for (const t of store.nodes(p.id, 'task').filter((n) => ['running', 'merge-pending'].includes(n.props.status))) {
        const last = store.eventsFor(t.id).at(-1);
        const age = now - Date.parse(last?.at ?? t.updated_at);
        if (t.props.status === 'running' && age > SILENT_MS) alert(p.id, t.key, `silent@${last?.seq}`, `${t.key} silent for ${Math.round(age / 60000)} min`);
      }
    }
  }
  function timeRules() {
    const now = Date.now();
    for (const p of store.projects()) {
      for (const t of store.nodes(p.id, 'task').filter((n) => n.props.status === 'merge-pending')) {
        const since = store.eventsFor(t.id, 'node.patch').filter((e) => e.patch.status === 'merge-pending').at(-1);
        const age = now - Date.parse(since?.at ?? t.updated_at);
        if (age > MERGE_WAIT_MS) alert(p.id, t.key, `merge-wait@${since?.seq}`, `${t.key} waits ${Math.round(age / 60000)} min to merge`);
      }
    }
  }
  // shortcut: git is polled every 10 s, not watched; fs.watch on .git/refs if the delay ever matters.
  function gitCheck() {
    for (const p of store.projects()) {
      if (!p.root || !fs.existsSync(p.root)) continue;
      try {
        const c = board.checkpointDue(p.id);
        const before = JSON.stringify(gitState.get(p.id));
        gitState.set(p.id, c);
        if (before !== JSON.stringify(c)) {
          derive(p.id);
          if (c.due) alert(p.id, null, `checkpoint@${c.merges.length}@${c.verified}`, `checkpoint due: ${c.why}`);
        }
      } catch { /* not a git repo or no main */ }
    }
  }
  function hourlySync() {
    for (const p of store.projects()) if (p.config?.sync === 'hourly' && p.root) {
      try { syncProject(store, p.id, { push: true }); } catch (e) { alert(p.id, null, `sync@${Date.now()}`, `sync failed: ${e.message}`); }
    }
  }

  // Store: github: every 60 s pull what changed on GitHub (its events wake like a UI edit), then push what is dirty
  // here, failed pushes included. One run at a time; a failure is one alert per message.
  let ghBusy = false;
  async function githubSync() {
    if (ghBusy) return;
    ghBusy = true;
    try {
      for (const p of store.projects()) {
        if (!board.github.on(p.id)) continue;
        try {
          await board.github.pull(p.id);
          const r = await board.github.push(p.id);
          if (r.failed.length) alert(p.id, null, `github-push@${r.failed[0].error}`, `GitHub push failed for ${r.failed.map((f) => f.key).join(', ')}: ${r.failed[0].error}`);
        } catch (e) { alert(p.id, null, `github@${e.message}`, `GitHub sync failed: ${e.message}`); }
      }
    } finally { ghBusy = false; }
  }
  // A UI write on a Store: github board goes up at once (the timer retries a failure).
  const pushAfter = (p) => { if (p && board.github.on(p)) board.github.push(p).catch(() => {}); };

  // UI commands: validate through the board service (the rules refuse what the flow forbids), then ack or reject.
  function command({ op, args = {} }) {
    const p = args.project;
    switch (op) {
      case 'transition':
        if (args.to === 'running') throw new Error('starting needs a session: send intent start');
        return board.transition(p, args.key, args.to, { reason: args.reason, ver: args.ver, actor: 'user' });
      case 'update': return board.taskUpdate(p, args.key, args.patch, { ver: args.ver, actor: 'user' });
      case 'approve': return board.planApprove(p, args.key, { actor: 'user' });
      case 'answer': return board.questionAnswer(p, args.id, args.answer, 'user');
      case 'create': return board.taskCreate(p, args, 'user');
      case 'intent': return board.intentAdd(p, { op: args.op, task: args.task, args: args.args }, 'user');
      case 'sync': return syncProject(store, p, { push: !!args.push });
      case 'turn_end': return board.turnEnd(args.cwd, args); // kotar's hook in a side session, at each turn's end
      case 'settings': {
        const pr = store.project(p);
        store.putProject({ ...pr, config: { ...pr.config, ...args.config } }, { actor: 'user' });
        return store.project(p).config;
      }
      case 'kg_open': return kg.open(p, args.query, args);
      case 'kg_steer': return kg.steer(args.search, args);
      case 'kg_get': return kg.get(args.search, args.h);
      case 'kg_close': return kg.close(args.search, args);
      default: throw new Error(`unknown command ${op}`);
    }
  }

  const local = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  const authorized = (req, url) => local(req) || req.headers.authorization === `Bearer ${token}` || url.searchParams.get('token') === token;
  const body = (req) => new Promise((res, rej) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => { try { res(b ? JSON.parse(b) : {}); } catch (e) { rej(e); } });
  });
  const json = (res, code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  async function api(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); // ['api', ...]
    const q = (k) => url.searchParams.get(k);
    const [, a, p, b, c] = parts;
    if (a === 'projects') return board.projects();
    if (a === 'events') return store.eventsSince(Number(q('since') ?? 0), Number(q('limit') ?? 500));
    if (a === 'cmd' && req.method === 'POST') {
      const msg = await body(req);
      const out = await command(msg);
      pushAfter(msg.args?.project);
      return out;
    }
    if (a === 'lease' && req.method === 'POST') {
      const { project, session, host: h = os.hostname() } = await body(req);
      const cur = leases.get(project);
      if (cur && cur.session !== session && Date.now() - cur.at < LEASE_MS) return { ok: false, holder: { ...cur, age: Date.now() - cur.at } };
      leases.set(project, { session, host: h, at: Date.now() });
      if (!cur || cur.session !== session) derive(project);
      return { ok: true };
    }
    if (a === 'wait') {
      // Long-poll for the orchestrator: wake-worthy events after `since`, or none at the timeout.
      const project = q('project');
      // No `since`: the first call of a session learns where the log is now, at once (never replays history).
      if (q('since') === null) return { seq: seen, events: [] };
      const since = Number(q('since'));
      const ready = store.eventsSince(since, 5000).filter((e) => e.project === project && wakes(e));
      const events = ready.length ? ready : await new Promise((resolve) => {
        const w = { project, since, resolve };
        waiters.add(w);
        const t = setTimeout(() => resolve([]), Math.min(Number(q('timeout') ?? 25000), 55000));
        const done = () => { clearTimeout(t); waiters.delete(w); };
        w.resolve = (x) => { done(); resolve(x); };
        req.on('close', () => w.resolve([]));
      });
      return { seq: events.length ? events.at(-1).seq : Math.max(since, seen), events: events.map((e) => ({ seq: e.seq, line: line(e) })) };
    }
    if (a === 'p' && p) {
      if (!store.project(p)) throw Object.assign(new Error(`no project ${p}`), { code: 404 });
      if (b === 'board') return board.board(p, { all: q('all') === '1' });
      if (b === 'task') return { ...board.taskGet(p, c), history: store.eventsFor(`${p}:task:${c}`).slice(-50), time: board.timeShow(p, c) };
      if (b === 'inbox') return board.inbox(p);
      if (b === 'startable') return board.startable(p);
      if (b === 'derived') return derive(p);
      if (b === 'time') return { report: board.timeReport(p), now: board.timeNow(p), data: board.timeData(p) };
      if (b === 'principles') return board.principles(p);
      if (b === 'sessions') return sessions(p);
      if (b === 'settings') return store.project(p);
    }
    throw Object.assign(new Error('not found'), { code: 404 });
  }

  // Side sessions as their heartbeats tell them: the last one per session.
  function sessions(p) {
    const last = new Map();
    for (const e of store.eventsOf(p, 'session.heartbeat')) last.set(e.patch.session, { session: e.patch.session, task: e.node?.split(':')[2] ?? null, state: e.patch.state, note: e.patch.note, at: e.at });
    return [...last.values()].sort((x, y) => y.at.localeCompare(x.at));
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (!authorized(req, url)) return json(res, 401, { error: 'token required' });
    try {
      if (url.pathname === '/mcp' && req.method === 'POST') {
        const msg = await body(req);
        const out = Array.isArray(msg) ? (await Promise.all(msg.map(mcp))).filter(Boolean) : await mcp(msg);
        if (!out || (Array.isArray(out) && !out.length)) { res.writeHead(202); return res.end(); }
        return json(res, 200, out);
      }
      if (url.pathname.startsWith('/api/')) return json(res, 200, (await api(req, res, url)) ?? null);
      const file = path.join(UI, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname).replace(/^([\\/]\.\.)+/, ''));
      if (!file.startsWith(UI) || !fs.existsSync(file)) return json(res, 404, { error: 'not found' });
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    } catch (e) {
      json(res, e.code === 404 ? 404 : e.name === 'Conflict' || e instanceof Error && /stale/.test(e.message) ? 409 : 400, { error: e.message });
    }
  });

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/ws' || !authorized(req, url)) return socket.destroy();
    const ws = accept(req, socket, {
      onMessage(msg, ws) {
        if (msg.type === 'hello') {
          // A reconnect names the last event it saw and gets only what it missed.
          ws.send({ type: 'snapshot', seq: seen, projects: board.projects(), derived: store.projects().map((p) => derived.get(p.id)?.d ?? derive(p.id)) });
          for (const e of msg.since ? store.eventsSince(msg.since, 1000) : []) ws.send({ type: 'event', ...e });
        } else if (msg.type === 'cmd') {
          // a create on a Store: github board waits for its issue number; anything that throws is a reject
          const reject = (e) => ws.send({ type: 'reject', id: msg.id, why: e?.message ?? String(e) });
          // after the ack nothing may reject it: the follow-ups' errors are the server's, not the command's
          const ack = (result) => {
            ws.send({ type: 'ack', id: msg.id, result });
            try {
              tail(); // the change shows at once, not at the next tick
              pushAfter(msg.args?.project);
            } catch (e) { console.error(`kotar serve: after ${msg.op}: ${e.message}`); }
          };
          let result;
          try { result = command(msg); } catch (e) { reject(e); return; }
          if (result && typeof result.then === 'function') result.then(ack, reject);
          else ack(result);
        }
      },
      onClose: (ws) => clients.delete(ws),
    });
    clients.add(ws);
  });

  const timers = [
    setInterval(tail, tick.tail), setInterval(beats, tick.beats), setInterval(gitCheck, tick.git),
    setInterval(timeRules, tick.time), setInterval(hourlySync, tick.sync), setInterval(githubSync, tick.github),
  ];
  gitCheck();
  return new Promise((resolve) => server.listen(port, host, () => resolve({
    url: `http://${host === '0.0.0.0' ? 'localhost' : host}:${server.address().port}`,
    port: server.address().port,
    tail, beats, timeRules, gitCheck, command, githubSync,
    close: () => new Promise((r) => {
      timers.forEach(clearInterval);
      for (const w of [...waiters]) w.resolve([]);
      for (const c of clients) c.close();
      server.closeAllConnections?.();
      server.close(() => r());
    }),
  })));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
  const s = await startServer({ port: Number(opt('--port', process.env.KOTAR_PORT ?? 4747)), host: args.includes('--lan') ? '0.0.0.0' : '127.0.0.1' });
  console.log(`kotar serve: ${s.url}  (db ${defaultDbPath()}${args.includes('--lan') ? `; LAN on, token in ${tokenFile()}` : ''})`);
}
