// The board service: what the MCP server (and later the daemon and UI) call. Every write goes through the store,
// so it is an event; every rule comes from rules.mjs.
import fs from 'fs';
import path from 'path';
import { nodeId } from './store/store.mjs';
import { transitionError, startable as startableRule, byBoardOrder, checkpointDue, mergePlan } from './rules.mjs';
import { mergeState, branchOf } from './git.mjs';
import { spans, show, now as timeNow, report, summary } from '../skills/kotar/scripts/timelog.mjs';
import { verdict } from '../skills/kotar/scripts/principles.mjs';
import { facts } from '../skills/kotar/scripts/review.mjs';

const PREFIX = { bug: 'BUG', enh: 'ENH', exp: 'EXP' };
const now = () => new Date().toISOString();

export function boardService(store) {
  const tid = (project, key) => nodeId(project, 'task', key);
  const keyOf = (id) => id.split(':').slice(2).join(':');

  const task = (project, key) => {
    const n = store.getNode(tid(project, key));
    if (!n) throw new Error(`no task ${key} in ${project}`);
    return n;
  };
  // The record rules.mjs reads: props plus blockers and files from the graph.
  const record = (n) => ({
    key: n.key,
    ver: n.ver,
    props: n.props,
    blockedBy: store.edgesFrom(n.id, 'blocked_by').map((e) => keyOf(e.dst)),
    files: store.edgesFrom(n.id, 'touches').map((e) => keyOf(e.dst)),
  });
  const brief = (n) => {
    const p = n.props;
    return { key: n.key, ver: n.ver, kind: p.kind, status: p.status, priority: p.priority, area: p.area, title: p.title,
      ...(p.size && { size: p.size }), ...(p.risk && { risk: p.risk }), ...(p.session && { session: p.session }) };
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
        .map(record).sort(byBoardOrder).map((r) => brief({ key: r.key, ver: r.ver, props: r.props }));
    },

    taskGet(project, key) {
      const n = task(project, key);
      const out = (k) => store.edgesFrom(n.id, k).map((e) => keyOf(e.dst));
      return { ...record(n), group: out('grouped_with'), relates: out('relates'),
        blocks: store.edgesTo(n.id, 'blocked_by').map((e) => keyOf(e.src)) };
    },

    taskCreate(project, { kind, title, area = '', priority = 'medium', sections = {}, files = [], blockedBy = [] }, actor = 'kotar') {
      if (!PREFIX[kind]) throw new Error(`kind must be bug, enh or exp`);
      return store.tx(() => {
        const nums = store.nodes(project, 'task').filter((n) => n.props.kind === kind).map((n) => Number(n.key.split('-')[1]) || 0);
        const key = `${PREFIX[kind]}-${String(Math.max(0, ...nums) + 1).padStart(3, '0')}`;
        const n = store.putNode({ project, kind: 'task', key, props: { kind, title, status: 'new', priority, area, sections, created: now() } }, { actor });
        if (area) store.link(n.id, nodeId(project, 'area', area), 'in_area', { actor });
        svc.setFiles(project, key, files, actor);
        store.setLinks(n.id, 'blocked_by', blockedBy.map((k) => tid(project, k)), { actor });
        return brief(store.getNode(n.id));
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

    transition(project, key, to, { reason = '', ver, actor = 'kotar', fields = {} } = {}) {
      const n = task(project, key);
      const err = transitionError(record(n), to);
      if (err) throw new Error(err);
      const patch = { ...fields, status: to };
      if (to === 'running') Object.assign(patch, { started: fields.started ?? now(), waiting: null });
      if (reason) patch.lastReason = reason;
      const out = brief(store.patchNode(n.id, patch, { ver, actor }));
      store.record(project, n.id, 'time.mark', { phase: { running: 'develop', 'merge-pending': 'review', done: 'done', queued: 'queued', hold: 'hold', stuck: 'stuck' }[to] ?? to, at: now() }, { actor });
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
        stuck: tasks.filter((n) => n.props.status === 'stuck').map((n) => ({ key: n.key, title: n.props.title, reason: n.props.lastReason ?? '' })),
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
    // Time: the time.mark events in timelog.mjs's shape, so its now / show / report work unchanged.
    marks: (project) => store.eventsOf(project, 'time.mark').filter((e) => e.node)
      .map((e) => ({ at: e.patch.at ?? e.at, id: keyOf(e.node), phase: e.patch.phase })),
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
  return svc;
}
