// The board service: what the MCP server (and later the daemon and UI) call. Every write goes through the store,
// so it is an event; every rule comes from rules.mjs.
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { nodeId } from './store/store.mjs';
import { transitionError, startable as startableRule, byBoardOrder, checkpointDue, mergePlan, SUB_KINDS, retryBudget, CLAIM_ROLES, silent } from './rules.mjs';
import { mergeState, branchOf } from './git.mjs';
import { spans, show, now as timeNow, report, summary } from '../skills/kotar/scripts/timelog.mjs';
import { verdict } from '../skills/kotar/scripts/principles.mjs';
import { facts } from '../skills/kotar/scripts/review.mjs';
import { githubStore } from './github/store.mjs';

const PREFIX = { bug: 'BUG', enh: 'ENH', exp: 'EXP' };
const now = () => new Date().toISOString();
const msOf = (t) => (typeof t === 'number' ? t : t instanceof Date ? t.getTime() : Date.parse(t));
const KEY_RE = /\b(BUG|ENH|EXP)-(\d+)\b/g;

// The highest task number per prefix that the repo's git history names (subjects and bodies on every ref). Another
// machine's board may not be synced here, but its work reaches the commits, so new keys never reuse its numbers.
export function gitKeyMax(root) {
  const out = { BUG: 0, ENH: 0, EXP: 0 };
  if (!root) return out;
  let log = '';
  try {
    log = execFileSync('git', ['-C', root, 'log', '--all', '--format=%s%n%b'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 28 });
  } catch { return out; } // no repo (yet): the db alone numbers
  for (const m of log.matchAll(KEY_RE)) out[m[1]] = Math.max(out[m[1]], Number(m[2]));
  return out;
}

// `github`: options for a `Store: github` project's GitHub side (app/github/store.mjs: client, clock, staleMs);
// projects on vault or db never touch it.
export function boardService(store, { github } = {}) {
  const tid = (project, key) => nodeId(project, 'task', key);
  const keyOf = (id) => id.split(':').slice(2).join(':');

  const task = (project, key) => {
    const n = store.getNode(tid(project, key));
    if (!n) throw new Error(`no task ${key} in ${project}`);
    return n;
  };
  // The record rules.mjs reads: props plus blockers, files and subtasks from the graph.
  const record = (n) => ({
    key: n.key,
    ver: n.ver,
    props: n.props,
    blockedBy: store.edgesFrom(n.id, 'blocked_by').map((e) => keyOf(e.dst)),
    files: store.edgesFrom(n.id, 'touches').map((e) => keyOf(e.dst)),
    subtasks: subtasksOf(n.id),
  });
  const subtasksOf = (id) => store.edgesTo(id, 'subtask_of').map((e) => store.getNode(e.src)).filter(Boolean)
    .map((c) => ({ key: c.key, status: c.props.status }));
  // Claims and the land lock: liveness is the later of `since` and the holder's last session.heartbeat event.
  const silenceMin = (project) => store.project(project)?.config?.claimSilenceMin ?? 10;
  const beatOf = (project, h) => {
    const last = store.lastHeartbeat(project, h.session);
    return last && last > h.since ? last : h.since;
  };
  const claimView = (project, h) => (h?.session ? { ...h, heartbeat: beatOf(project, h) } : null);
  const isSilent = (project, h, nowMs) => silent(h.since, store.lastHeartbeat(project, h.session), nowMs, silenceMin(project));
  const silentMin = (project, h, nowMs) => Math.floor((nowMs - Date.parse(beatOf(project, h))) / 60000);
  const lockId = (project) => nodeId(project, 'lock', 'land');
  const brief = (n, project = n.project) => {
    const p = n.props;
    return { key: n.key, ver: n.ver, kind: p.kind, status: p.status, priority: p.priority, area: p.area, title: p.title,
      ...(p.size && { size: p.size }), ...(p.risk && { risk: p.risk }), ...(p.session && { session: p.session }),
      ...(p.parent && { parent: p.parent }), ...(p.sub && { sub: p.sub }), ...(p.stuck && { stuck: p.stuck }),
      ...(p.claim && { claim: claimView(project, p.claim) }) };
  };
  // A key's number; a subtask key (BUG-001.2) is not a top-level number.
  const topNum = (key) => (/^[A-Z]+-\d+$/.test(key) ? Number(key.split('-')[1]) : 0);
  // The next free top-level key for a prefix: past every key and alias in the db and every key git history names.
  const nextKey = (project, prefix) => {
    const used = store.nodes(project, 'task').flatMap((n) => [n.key, ...(n.props.alias ?? [])])
      .filter((k) => k.startsWith(`${prefix}-`)).map(topNum);
    const max = Math.max(0, ...used, gitKeyMax(store.project(project)?.root)[prefix] ?? 0);
    return `${prefix}-${String(max + 1).padStart(3, '0')}`;
  };

  // Store: github: create the issue, write the node under its #N key (`write(key)` returns the node id), then push
  // its links. A refused push is kept for the daemon's retry; the task exists either way.
  const onGitHub = async (project, props, links, write) => {
    const { key, made } = await gh.create(project, props, links);
    const id = store.tx(() => write(key));
    await gh.created(project, key, made).catch(() => {});
    return brief(store.getNode(id));
  };

  const svc = {
    // A project by id, or the one whose root holds `cwd` (a worktree under <root>/.claude/worktrees counts).
    resolveProject(idOrCwd) {
      const all = store.projects();
      const hit = all.find((p) => p.id === idOrCwd);
      if (hit) return hit.id;
      const norm = (p) => path.resolve(p).toLowerCase().replace(/\\/g, '/');
      const cwd = norm(String(idOrCwd ?? process.cwd()).replace(/[\\/]\.claude[\\/]worktrees[\\/].*$/, ''));
      const byRoot = all.find((p) => p.root && (cwd === norm(p.root) || cwd.startsWith(norm(p.root) + '/')));
      if (byRoot) return byRoot.id;
      throw new Error(`no kotar project for ${idOrCwd}; known: ${all.map((p) => p.id).join(', ') || 'none'}`);
    },

    projects: () => store.projects().map((p) => {
      const counts = {};
      for (const n of store.nodes(p.id, 'task')) counts[n.props.status] = (counts[n.props.status] ?? 0) + 1;
      return { id: p.id, root: p.root, counts };
    }),

    // Open tasks by default; `status` (one or a list), `area`, `kind`, `all` narrow or widen it.
    board(project, { status, area, kind, all = false } = {}) {
      const want = status ? [].concat(status) : null;
      return store.nodes(project, 'task')
        .filter((n) => (want ? want.includes(n.props.status) : all || n.props.status !== 'done'))
        .filter((n) => (!area || n.props.area === area) && (!kind || n.props.kind === kind))
        .map(record).sort(byBoardOrder).map((r) => brief({ key: r.key, ver: r.ver, props: r.props }, project));
    },

    taskGet(project, key) {
      const n = task(project, key);
      const out = (k) => store.edgesFrom(n.id, k).map((e) => keyOf(e.dst));
      return { ...record(n), group: out('grouped_with'), relates: out('relates'),
        blocks: store.edgesTo(n.id, 'blocked_by').map((e) => keyOf(e.src)), claim: claimView(project, n.props.claim) };
    },

    // A task (kind bug, enh or exp), or with `parent` a subtask of it (kind replan, fix, report or question):
    // key <PARENT>.<n>, props.sub = that kind, props.kind the parent's. A fix past the retry budget (project
    // config.retries, default 2) creates nothing and sends the parent stuck (retries).
    taskCreate(project, { kind, title, area, priority, sections = {}, files = [], blockedBy = [], parent }, actor = 'kotar') {
      if (parent) return svc.subtaskCreate(project, { parent, sub: kind, title, area, priority, sections, files, blockedBy }, actor);
      if (!PREFIX[kind]) throw new Error(`kind must be bug, enh or exp`);
      area ??= '';
      priority ??= 'medium';
      if (gh.on(project)) {
        // Store: github: the issue first (its number is the key), then the local node
        const props = { kind, title, status: 'new', priority, area, sections, created: now(), origin: store.host };
        return onGitHub(project, props, { touches: files, blocked_by: blockedBy }, (key) => {
          const n = store.putNode({ project, kind: 'task', key, props }, { actor });
          if (area) store.link(n.id, nodeId(project, 'area', area), 'in_area', { actor });
          svc.setFiles(project, key, files, actor);
          store.setLinks(n.id, 'blocked_by', blockedBy.map((k) => tid(project, k)), { actor });
          return n.id;
        });
      }
      return store.tx(() => {
        const key = nextKey(project, PREFIX[kind]);
        const n = store.putNode({ project, kind: 'task', key, props: { kind, title, status: 'new', priority, area, sections, created: now(), origin: store.host } }, { actor });
        if (area) store.link(n.id, nodeId(project, 'area', area), 'in_area', { actor });
        svc.setFiles(project, key, files, actor);
        store.setLinks(n.id, 'blocked_by', blockedBy.map((k) => tid(project, k)), { actor });
        return brief(store.getNode(n.id));
      });
    },

    subtaskCreate(project, { parent: pkey, sub, title, area, priority, sections = {}, files = [], blockedBy = [] }, actor = 'kotar') {
      if (!SUB_KINDS.includes(sub)) throw new Error(`a subtask's kind must be ${SUB_KINDS.join(', ')}`);
      const p = task(project, pkey);
      if (p.props.parent) throw new Error(`${pkey} is a subtask; subtasks have no subtasks`);
      return store.tx(() => {
        const children = store.edgesTo(p.id, 'subtask_of').map((e) => store.getNode(e.src)).filter(Boolean);
        if (sub === 'fix') {
          const fixes = children.filter((c) => c.props.sub === 'fix');
          const limit = store.project(project)?.config?.retries ?? 2;
          const budget = retryBudget(fixes.length, limit);
          if (!budget.ok) {
            const tried = fixes.map((c) => c.key);
            svc.transition(project, pkey, 'stuck', { stuck: 'retries', actor, fields: { retries: budget.retries },
              reason: `fix budget spent (${limit}): tried ${fixes.map((c) => `${c.key} ${c.props.title ?? ''}`.trim()).join('; ')}` });
            return { key: pkey, status: 'stuck', stuck: 'retries', tried };
          }
        }
        const props = { kind: p.props.kind, sub, parent: pkey, title, status: 'new', priority: priority ?? p.props.priority ?? 'medium',
          area: area ?? p.props.area ?? '', sections, created: now(), origin: store.host };
        const write = (key) => {
          const c = store.putNode({ project, kind: 'task', key, props }, { actor });
          store.link(c.id, p.id, 'subtask_of', { actor });
          if (props.area) store.link(c.id, nodeId(project, 'area', props.area), 'in_area', { actor });
          svc.setFiles(project, key, files, actor);
          store.setLinks(c.id, 'blocked_by', blockedBy.map((k) => tid(project, k)), { actor });
          if (sub === 'fix') store.patchNode(p.id, { retries: children.filter((x) => x.props.sub === 'fix').length + 1 }, { actor });
          return c.id;
        };
        // Store: github: a subtask is its own issue (#N) and a sub-issue of the parent's
        if (gh.on(project)) return onGitHub(project, props, { touches: files, blocked_by: blockedBy }, write);
        const n = Math.max(0, ...children.map((c) => Number(c.key.slice(pkey.length + 1)) || 0)) + 1;
        return brief(store.getNode(write(`${pkey}.${n}`)));
      });
    },

    // Who made a task and when: `created` plus the host it was made on. Two machines that pick the same key for
    // different tasks are told apart by it. Older tasks without `origin` take the host of their first put (a put
    // replayed by sync names the host in its actor).
    identity(n) {
      if (n.props.origin && n.props.created) return `${n.props.created}|${n.props.origin}`;
      const put = store.eventsFor(n.id, 'node.put')[0];
      const host = n.props.origin ?? (put?.actor?.startsWith('sync:') ? put.actor.slice(5) : put?.host ?? store.host);
      return `${n.props.created ?? put?.at ?? ''}|${host}`;
    },
    nextKey,

    // Gives a task (and its subtasks) a new key: the node moves with its props and every edge, the old key is kept
    // in props.alias (commits and notes may still name it), and a task.rename event records the move. Its earlier
    // events stay on the old id.
    renameTask(project, from, to, { actor = 'kotar', reason = '' } = {}) {
      if (from === to) return brief(task(project, from));
      if (/^#\d+$/.test(from) && gh.on(project)) throw new Error(`${from} is GitHub issue ${from}: its key is its number and cannot change`);
      return store.tx(() => {
        const n = task(project, from);
        if (store.getNode(tid(project, to))) throw new Error(`${to} already exists in ${project}`);
        const props = { ...n.props, alias: [...new Set([...(n.props.alias ?? []), from])] };
        const m = store.putNode({ project, kind: 'task', key: to, props }, { actor });
        for (const e of store.edgesFrom(n.id)) if (e.dst !== n.id) store.link(m.id, e.dst, e.kind, { props: e.props, weight: e.weight, actor });
        for (const e of store.edgesTo(n.id)) if (e.src !== n.id) store.link(e.src, m.id, e.kind, { props: e.props, weight: e.weight, actor });
        const kids = store.edgesTo(m.id, 'subtask_of').map((e) => store.getNode(e.src)).filter(Boolean);
        store.delNode(n.id, { actor });
        store.record(project, m.id, 'task.rename', { from, to, reason }, { actor });
        for (const c of kids) {
          store.patchNode(c.id, { parent: to }, { actor });
          if (c.key.startsWith(`${from}.`)) svc.renameTask(project, c.key, `${to}${c.key.slice(from.length)}`, { actor, reason });
        }
        return brief(store.getNode(m.id));
      });
    },

    // Field changes; `sections` merges per section. `ver` (from a read) guards against lost updates.
    taskUpdate(project, key, patch, { ver, actor = 'kotar' } = {}) {
      const n = task(project, key);
      if ('status' in patch) throw new Error('use task_transition to change status');
      const next = { ...patch };
      if (patch.sections) next.sections = { ...(n.props.sections ?? {}), ...patch.sections };
      return brief(store.patchNode(n.id, next, { ver, actor }));
    },

    setFiles(project, key, files, actor = 'kotar') {
      store.tx(() => {
        for (const f of files) if (!store.getNode(nodeId(project, 'file', f))) store.putNode({ project, kind: 'file', key: f }, { actor });
        store.setLinks(tid(project, key), 'touches', files.map((f) => nodeId(project, 'file', f)), { actor });
      });
    },
    setBlockedBy: (project, key, keys, actor = 'kotar') =>
      store.setLinks(tid(project, key), 'blocked_by', keys.map((k) => tid(project, k)), { actor }),

    // `stuck` is the reason going to stuck (replan, retries, question, user; default user); leaving stuck clears it.
    transition(project, key, to, { reason = '', ver, actor = 'kotar', fields = {}, stuck } = {}) {
      const n = task(project, key);
      const err = transitionError(record(n), to, { stuck });
      if (err) throw new Error(err);
      const patch = { ...fields, status: to };
      if (to === 'running') Object.assign(patch, { started: fields.started ?? now(), waiting: null });
      if (to === 'stuck') patch.stuck = stuck ?? n.props.stuck ?? 'user'; // props.stuck lives only while stuck
      else if (n.props.stuck) patch.stuck = null;
      if (reason) patch.lastReason = reason;
      const out = brief(store.patchNode(n.id, patch, { ver, actor }));
      const phase = { planning: 'plan', running: 'develop', 'merge-pending': 'review', landed: 'landed', testing: 'test', done: 'done', queued: 'queued', hold: 'hold', stuck: 'stuck' }[to] ?? to;
      store.record(project, n.id, 'time.mark', { phase, at: now() }, { actor });
      return out;
    },

    // The plan (step 2b) and its short version (step 2c). A new plan clears an old approval.
    planSet(project, key, { plan, files, tests, short, size, risk, needs, exclusive, model }, actor = 'kotar') {
      const n = task(project, key);
      return store.tx(() => {
        const sections = { ...(n.props.sections ?? {}), ...(plan && { Plan: plan }), ...(tests && { Tests: tests }) };
        const fields = Object.fromEntries(Object.entries({ size, risk, needs, exclusive, model, short }).filter(([, v]) => v !== undefined));
        store.patchNode(n.id, { sections, ...fields, approved: null }, { actor });
        if (files) svc.setFiles(project, key, files, actor);
        store.record(project, n.id, 'time.mark', { phase: 'plan', at: now() }, { actor });
        return brief(store.getNode(n.id));
      });
    },
    planApprove(project, key, { auto = false, actor = 'kotar' } = {}) {
      const n = task(project, key);
      if (!n.props.sections?.Plan) throw new Error(`${key}: no plan to approve`);
      return brief(store.patchNode(n.id, { approved: `${now()}${auto ? ' (auto)' : ''}` }, { actor }));
    },

    startable(project) {
      const root = store.project(project)?.root;
      let config = '';
      try { config = fs.readFileSync(path.join(root, '.claude', 'kotar.md'), 'utf8'); } catch { /* no config: no cap */ }
      const sessions = Number(config.match(/^- Sessions:\s*(\d+)/m)?.[1]) || undefined;
      return startableRule(store.nodes(project, 'task').map(record), { sessions });
    },

    // Step 5 from git: merges since the last verified checkpoint, and whether the full suite is due now.
    checkpointDue(project) {
      const st = mergeState(store.project(project).root);
      return { ...checkpointDue({ waiting: st.waiting.length, tasks: store.nodes(project, 'task') }), verified: st.verified, merges: st.waiting.map((m) => m.subject) };
    },
    mergePlan(project, key) {
      return mergePlan(task(project, key), mergeState(store.project(project).root).waiting.length);
    },

    // Questions for the user (the Inbox). `task` is optional; options: [{label, description}], recommended first.
    questionAsk(project, { task: key, text, options = [] }, actor = 'kotar') {
      const nums = store.nodes(project, 'question').map((n) => Number(n.key.slice(2)) || 0);
      const qkey = `Q-${Math.max(0, ...nums) + 1}`;
      const n = store.putNode({ project, kind: 'question', key: qkey, props: { text, options, task: key ?? null, asked: now(), state: 'open' } }, { actor });
      if (key) store.link(n.id, tid(project, key), 'about', { actor });
      return { id: qkey };
    },
    questionAnswer(project, qkey, answer, actor = 'user') {
      const id = nodeId(project, 'question', qkey);
      if (!store.getNode(id)) throw new Error(`no question ${qkey}`);
      store.patchNode(id, { answer, answered: now(), state: 'answered' }, { actor });
      return { id: qkey, answer };
    },

    // What waits on the user: open questions, plans to approve, stuck tasks.
    inbox(project) {
      const tasks = store.nodes(project, 'task');
      return {
        questions: store.nodes(project, 'question').filter((q) => q.props.state === 'open')
          .map((q) => ({ id: q.key, task: q.props.task, text: q.props.text, options: q.props.options })),
        plans: tasks.filter((n) => ['new', 'queued'].includes(n.props.status) && n.props.sections?.Plan && !n.props.approved)
          .map((n) => ({ key: n.key, title: n.props.title, short: n.props.short ?? null })),
        stuck: tasks.filter((n) => n.props.status === 'stuck').map((n) => ({ key: n.key, title: n.props.title, stuck: n.props.stuck ?? 'user', reason: n.props.lastReason ?? '' })),
      };
    },

    // Intents: what the UI asks the orchestrator to do (start, hold, queue, answer, checkpoint, push).
    intentAdd(project, { op, task: key = null, args = {} }, actor = 'user') {
      const nums = store.nodes(project, 'intent').map((n) => Number(n.key.slice(2)) || 0);
      const ikey = `I-${Math.max(0, ...nums) + 1}`;
      store.putNode({ project, kind: 'intent', key: ikey, props: { op, task: key, args, at: now(), state: 'pending' } }, { actor });
      return { id: ikey };
    },
    intentsPull: (project) => store.nodes(project, 'intent').filter((n) => n.props.state === 'pending')
      .map((n) => ({ id: n.key, op: n.props.op, task: n.props.task, args: n.props.args, at: n.props.at })),
    intentAck(project, ikey, { done = true, note = '' } = {}, actor = 'kotar') {
      store.patchNode(nodeId(project, 'intent', ikey), { state: done ? 'done' : 'refused', note, acked: now() }, { actor });
      return { id: ikey, state: done ? 'done' : 'refused' };
    },

    timeMark(project, key, phase, actor = 'kotar') {
      const n = task(project, key);
      store.record(project, n.id, 'time.mark', { phase, at: now() }, { actor });
      return { key, phase };
    },
    // Time: the time.mark events in timelog.mjs's shape, so its now / show / report work unchanged. A mark made
    // under an old key counts for the task's key now (task.rename events, chained: BUG-001 -> BUG-004 -> #12).
    marks: (project) => {
      const moved = new Map(store.eventsOf(project, 'task.rename').map((e) => [e.patch.from, e.patch.to]));
      const now = (k) => { for (let i = 0; i < 20 && moved.has(k); i++) k = moved.get(k); return k; };
      return store.eventsOf(project, 'time.mark').filter((e) => e.node)
        .map((e) => ({ at: e.patch.at ?? e.at, id: now(keyOf(e.node)), phase: e.patch.phase }));
    },
    timeNow: (project) => timeNow(svc.marks(project)) || 'No open notes.',
    timeShow: (project, key) => show(spans(svc.marks(project)), key),
    timeReport: (project) => report(spans(svc.marks(project))),
    timeData: (project) => summary(svc.marks(project)), // the same numbers as the report, for the dashboard charts

    // An area's laws, theories and hypotheses (all areas when none named); evidence comes from the graph.
    principles(project, areas = [], { status = false } = {}) {
      const want = areas.map((a) => a.toLowerCase());
      return store.nodes(project, 'principle')
        .filter((n) => !want.length || want.includes(String(n.props.area).toLowerCase()))
        .filter((n) => !status || n.props.kind === 'hypothesis')
        .map((n) => {
          const ev = (k) => store.edgesTo(n.id, k).map((e) => keyOf(e.src));
          const p = { area: n.props.area, kind: n.props.kind, text: n.props.text, for: ev('evidence_for'), against: ev('evidence_against') };
          return { ...p, verdict: verdict(p) || undefined };
        });
    },

    // A brief's lessons from the code graph in the db (app/store/import_graph.mjs and kg_close write-backs).
    lessons(project, files) {
      return files.map((f) => {
        const id = nodeId(project, 'file', f);
        const from = (k) => store.edgesTo(id, k).map((e) => keyOf(e.src));
        return { file: f, lessons: store.edgesTo(id, 'lesson_of').map((e) => store.getNode(e.src)?.props.text).filter(Boolean),
          usedBy: from('depends'), tests: from('covers') };
      }).filter((x) => x.lessons.length || x.usedBy.length || x.tests.length);
    },

    // review.mjs's facts with the plan's files and fields from the db; git runs in the project root.
    reviewFacts(project, key, branch) {
      const t = svc.taskGet(project, key);
      const p = t.props;
      return facts({ planned: t.files, size: p.size, started: p.started, nudges: p.nudges, retries: p.retries, branch, repo: store.project(project).root });
    },

    // A task's claim {session, role, since}. Refused while another session holds a live claim (a silent one is taken
    // over and its release recorded); the same session may re-claim. A planner claim is refused while another
    // session holds a live planner claim anywhere in the project (one planner at a time).
    claim(project, key, { session, role, now: at = Date.now() } = {}, actor = 'kotar') {
      if (!session) throw new Error('claim needs a session');
      if (!CLAIM_ROLES.includes(role)) throw new Error(`a claim's role must be ${CLAIM_ROLES.join(', ')}`);
      const nowMs = msOf(at);
      return store.tx(() => {
        const n = task(project, key);
        const cur = n.props.claim;
        if (cur?.session && cur.session !== session) {
          if (!isSilent(project, cur, nowMs))
            throw new Error(`${key} is claimed by ${cur.session} (${cur.role}) since ${cur.since}`);
          store.record(project, n.id, 'claim.release', { session: cur.session, role: cur.role, why: 'silent', min: silentMin(project, cur, nowMs), by: session }, { actor });
        }
        if (role === 'planner') {
          const other = store.nodes(project, 'task').find((t) => t.id !== n.id && t.props.claim?.role === 'planner' &&
            t.props.claim.session !== session && !isSilent(project, t.props.claim, nowMs));
          if (other) throw new Error(`${other.props.claim.session} is the planner (claims ${other.key}); one planner at a time`);
        }
        const claim = { session, role, since: new Date(nowMs).toISOString() };
        store.patchNode(n.id, { claim }, { actor });
        return { key, claim: claimView(project, claim) };
      });
    },
    // Drops a claim: only its holder, or the user.
    release(project, key, { session } = {}, actor = 'kotar') {
      return store.tx(() => {
        const n = task(project, key);
        const cur = n.props.claim;
        if (!cur?.session) return { key, claim: null };
        if (cur.session !== session && actor !== 'user') throw new Error(`${key} is claimed by ${cur.session}, not ${session}`);
        store.patchNode(n.id, { claim: null }, { actor });
        store.record(project, n.id, 'claim.release', { session: cur.session, role: cur.role, why: actor === 'user' && cur.session !== session ? 'user' : 'released' }, { actor });
        return { key, claim: null };
      });
    },
    // The project's land lock (node lock:land, props {session, task, since}): one holder; a silent one is taken over.
    landLock(project, { session, task: key = null, now: at = Date.now() } = {}, actor = 'kotar') {
      if (!session) throw new Error('the land lock needs a session');
      const nowMs = msOf(at);
      return store.tx(() => {
        const cur = store.getNode(lockId(project))?.props;
        if (cur?.session && cur.session !== session) {
          if (!isSilent(project, cur, nowMs))
            throw new Error(`the land lock is held by ${cur.session}${cur.task ? ` (${cur.task})` : ''} since ${cur.since}`);
          store.record(project, lockId(project), 'lock.release', { session: cur.session, task: cur.task ?? null, why: 'silent', min: silentMin(project, cur, nowMs), by: session }, { actor });
        }
        const lock = { session, task: key, since: new Date(nowMs).toISOString() };
        store.putNode({ project, kind: 'lock', key: 'land', props: lock }, { actor });
        return { lock: claimView(project, lock) };
      });
    },
    landUnlock(project, { session } = {}, actor = 'kotar') {
      return store.tx(() => {
        const cur = store.getNode(lockId(project))?.props;
        if (!cur?.session) return { lock: null };
        if (cur.session !== session && actor !== 'user') throw new Error(`the land lock is held by ${cur.session}, not ${session}`);
        store.putNode({ project, kind: 'lock', key: 'land', props: {} }, { actor });
        store.record(project, lockId(project), 'lock.release', { session: cur.session, task: cur.task ?? null, why: actor === 'user' && cur.session !== session ? 'user' : 'released' }, { actor });
        return { lock: null };
      });
    },
    landHolder: (project) => claimView(project, store.getNode(lockId(project))?.props),

    // The sweep (the daemon's beats): silent claims are cleared and their task goes back to its queue (planning →
    // new, running → queued; other statuses stay), a silent land lock is freed; each release is a recorded event.
    releaseSilent(project, { now: at = Date.now() } = {}, actor = 'kotar') {
      const nowMs = msOf(at);
      const out = [];
      store.tx(() => {
        for (const n of store.nodes(project, 'task')) {
          const c = n.props.claim;
          if (!c?.session || !isSilent(project, c, nowMs)) continue;
          const min = silentMin(project, c, nowMs);
          store.patchNode(n.id, { claim: null }, { actor });
          const back = { planning: 'new', running: 'queued' }[n.props.status];
          if (back) svc.transition(project, n.key, back, { actor, reason: `claim of ${c.session} (${c.role}) released: silent ${min} min` });
          store.record(project, n.id, 'claim.release', { session: c.session, role: c.role, why: 'silent', min }, { actor });
          out.push({ key: n.key, session: c.session, role: c.role, min, ...(back && { status: back }) });
        }
        const lock = store.getNode(lockId(project))?.props;
        if (lock?.session && isSilent(project, lock, nowMs)) {
          const min = silentMin(project, lock, nowMs);
          store.putNode({ project, kind: 'lock', key: 'land', props: {} }, { actor });
          store.record(project, lockId(project), 'lock.release', { session: lock.session, task: lock.task ?? null, why: 'silent', min }, { actor });
          out.push({ lock: 'land', session: lock.session, min });
        }
      });
      return out;
    },

    heartbeat(project, { session, task: key = null, state = 'working', note = '' }, actor = 'session') {
      store.record(project, key ? tid(project, key) : null, 'session.heartbeat', { session, state, note, at: now() }, { actor });
      return { ok: true };
    },

    // A side session's turn ended (kotar's hook posts it): an `idle` heartbeat on the task whose branch is checked out
    // in `cwd` (or whose `session` is this one), so board_wait wakes even when the model sent no `reporting` beat.
    // Skipped when the session already reported or asked this turn (a heartbeat at or after `since`).
    turnEnd(cwd, { session, since = now() } = {}) {
      const project = svc.resolveProject(cwd);
      const branch = branchOf(cwd);
      const t = store.nodes(project, 'task').find((n) => n.props.status !== 'done' &&
        ((branch && String(n.props.branch ?? '').replace(/^refs\/heads\//, '') === branch) ||
         (session && [session, `local_${session}`].includes(n.props.session))));
      if (!t) return null;
      if (store.eventsFor(t.id, 'session.heartbeat').some((e) => ['reporting', 'waiting'].includes(e.patch.state) && e.patch.at >= since)) return null;
      svc.heartbeat(project, { session, task: t.key, state: 'idle', note: `turn ended${branch ? ` on ${branch}` : ''}` });
      return { task: t.key };
    },
  };
  const gh = githubStore(store, svc, github);
  svc.github = gh;
  return svc;
}
