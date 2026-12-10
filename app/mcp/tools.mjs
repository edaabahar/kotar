// The board MCP's tools and its JSON-RPC handler, shared by the stdio server (server.mjs) and the daemon's /mcp.
import { boardService } from '../board.mjs';
import { STATUSES, STUCK_REASONS, CLAIM_ROLES } from '../rules.mjs';
import { kgService } from '../kg.mjs';
import { wakes, line } from '../serve/wake.mjs';

export function mcpHandler(store, { actor = 'claude', cwd = process.cwd(), board = boardService(store), kg = kgService(store) } = {}) {
  const str = (description) => ({ type: 'string', description });
  const arr = (description, items = { type: 'string' }) => ({ type: 'array', items, description });
  const obj = (description) => ({ type: 'object', description });
  const PROJECT = { project: str("Project id; omit to use the one this session's folder belongs to.") };
  const KEY = { key: str('Task key, e.g. BUG-142.') };
  const tool = (name, description, properties, required, run) =>
    ({ name, description, inputSchema: { type: 'object', properties, required }, run });
  const proj = (a) => board.resolveProject(a.project ?? cwd);
  // Store: github: these reads pull first when the last pull is stale; these writes push right after.
  const PULL_FIRST = new Set(['board', 'task_get', 'startable']);
  const PUSH_AFTER = new Set(['task_create', 'task_rename', 'task_update', 'task_transition', 'plan_set', 'plan_approve', 'kg_close']);
  const gh = board.github;
  // The orchestrator's watch inside its own turn: wake-worthy events after `since` (now when omitted), or none at
  // the timeout. Reads the store, so it works with or without the daemon (alerts only come from the daemon).
  const WAIT_MAX = 300; // seconds: the watch returns at least every 5 minutes, so the turn never looks hung
  const WATCHED = ['running', 'merge-pending', 'testing'];
  // What the watch waits on: each task in work, its session and that session's last sign of life.
  const waitingOn = (p, now = Date.now()) => board.board(p, { status: WATCHED }).map((t) => {
    const b = t.session ? store.lastBeat(p, t.session) : null;
    const min = b ? Math.round((now - Date.parse(b.at)) / 60000) : null;
    return `${t.key} ${t.status}${b ? `: ${b.state ?? 'beat'} ${min} min ago${b.note ? ` (${String(b.note).slice(0, 80)})` : ''}` : t.session ? ': no heartbeat yet' : ': no session'}`;
  });
  // A GitHub pull never holds the watch past its end: offline or slow, the local copy answers.
  const bounded = (promise, ms) => Promise.race([promise.catch(() => {}), new Promise((r) => setTimeout(r, Math.max(0, ms)).unref?.())]);
  const waitFor = async (a) => {
    const p = proj(a);
    const since = a.since ?? store.lastSeq();
    const end = Date.now() + Math.min(Math.max(a.timeout ?? WAIT_MAX, 1), WAIT_MAX) * 1000;
    const result = (seq, events) => ({ seq, events: events.map((e) => ({ seq: e.seq, line: line(e) })), waiting: waitingOn(p) });
    if (gh?.on(p)) await bounded(gh.pull(p), end - Date.now()); // GitHub edits since the last pull wake it too
    for (;;) {
      if (gh?.on(p)) await bounded(gh.pullIfStale(p), end - Date.now());
      const all = store.eventsSince(since, 5000);
      const events = all.filter((e) => e.project === p && wakes(e));
      if (events.length || Date.now() >= end) return result(all.length ? all.at(-1).seq : since, events);
      await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(0, end - Date.now()))));
    }
  };

  const TOOLS = [
    tool('project_list', 'Projects in the store with task counts per status.', {}, [], () => board.projects()),
    tool('board', 'Tasks of a project, board order (priority, bugs first, number). Open ones unless status/all is given.',
      { ...PROJECT, status: arr('Statuses to list.'), area: str('Only this area.'), kind: str('bug, enh or exp.'), all: { type: 'boolean', description: 'Include done.' } }, [],
      (a) => board.board(proj(a), a)),
    tool('task_get', 'One task: props (sections, plan, flags), ver, blockedBy, blocks, files, group, related.', { ...PROJECT, ...KEY }, ['key'],
      (a) => board.taskGet(proj(a), a.key)),
    tool('task_create', 'Record a new task (status new); returns its key. With parent: a subtask <PARENT>.<n>; a fix past the retry budget (config.retries, default 2) creates nothing and returns the parent stuck (retries).',
      { ...PROJECT, kind: str('bug, enh or exp; with parent the subtask kind: replan, fix, report or question.'), parent: str('Parent task key: makes a subtask.'), title: str('Short title.'), area: str('Area name.'), priority: str('urgent, high, medium or low.'),
        sections: obj('Sections by name: Symptom / Request / Question, Guidance ...'), files: arr('Paths it likely touches.'), blockedBy: arr('Task keys.') },
      ['kind', 'title'], (a) => board.taskCreate(proj(a), a, actor)),
    tool('task_rename', 'Give a task (and its subtasks) a new key; the old key stays as an alias. For a key two machines both used.',
      { ...PROJECT, ...KEY, to: str('New key, e.g. ENH-003.'), reason: str('Why.') }, ['key', 'to'],
      (a) => board.renameTask(proj(a), a.key, a.to, { actor, reason: a.reason })),
    tool('task_update', 'Change fields (not status); `sections` merges per section. Pass `ver` from task_get to refuse a stale write.',
      { ...PROJECT, ...KEY, patch: obj('Fields to set; null removes one.'), ver: { type: 'integer' }, files: arr('Replace the touched files.'), blockedBy: arr('Replace the blockers.') },
      ['key'], (a) => {
        const p = proj(a);
        if (a.files) board.setFiles(p, a.key, a.files, actor);
        if (a.blockedBy) board.setBlockedBy(p, a.key, a.blockedBy, actor);
        return a.patch ? board.taskUpdate(p, a.key, a.patch, { ver: a.ver, actor }) : board.taskGet(p, a.key);
      }),
    tool('task_transition', `Move a task along the flow (${STATUSES.join(', ')}). Refused when the flow or a rule forbids it (running needs an approved plan; done needs every subtask done).`,
      { ...PROJECT, ...KEY, to: str('Target status.'), reason: str('Why (kept as lastReason).'),
        stuck: { type: 'string', enum: STUCK_REASONS, description: 'Why it is stuck, going to stuck (default user); cleared when it leaves stuck.' },
        ver: { type: 'integer' }, fields: obj('Fields set with it, e.g. {session, branch}.') },
      ['key', 'to'], (a) => board.transition(proj(a), a.key, a.to, { reason: a.reason, ver: a.ver, fields: a.fields, stuck: a.stuck, actor })),
    tool('plan_set', 'Write the plan (step 2b) and its short version (step 2c); clears an earlier approval.',
      { ...PROJECT, ...KEY, plan: str('Plan text (Intent, Right way, Shortcuts ruled out, Scope, Approach, Done when, Risks).'), tests: str('Tests text (Run, New, Budget).'),
        short: str('The 15-line short plan.'), files: arr('Files in scope.'), size: str('S, M or L.'), risk: str('low, normal or high.'), needs: arr('Resources.'),
        exclusive: { type: 'boolean' }, model: str('Build model override.') }, ['key'], (a) => board.planSet(proj(a), a.key, a, actor)),
    tool('plan_approve', 'Approve the plan (auto: true when auto mode approved it).', { ...PROJECT, ...KEY, auto: { type: 'boolean' } }, ['key'],
      (a) => board.planApprove(proj(a), a.key, { auto: a.auto, actor })),
    tool('startable', 'Step 3 in code: each new/queued task with ok, or why it waits (plan, blockers, area, files, resources, exclusive).', PROJECT, [],
      (a) => board.startable(proj(a))),
    tool('checkpoint_due', 'Step 5 from git: merges since refs/kotar/verified and whether the full suite is due (idle board, 6 merges, a high note next).', PROJECT, [],
      (a) => board.checkpointDue(proj(a))),
    tool('merge_plan', "What a note's merge runs by its risk: fast checks now, the next checkpoint, or a checkpoint first and the suite alone.", { ...PROJECT, ...KEY }, ['key'],
      (a) => board.mergePlan(proj(a), a.key)),
    tool('question_ask', "Put a decision to the user (shows in the UI Inbox). Options: [{label, description}], recommended first.",
      { ...PROJECT, task: str('Task key, if about one.'), text: str('The question, standing on its own.'), options: arr('Choices.', { type: 'object' }) }, ['text'],
      (a) => board.questionAsk(proj(a), a, actor)),
    tool('question_answer', "Record the user's answer to a question.", { ...PROJECT, id: str('Question id, Q-n.'), answer: str('The answer.') }, ['id', 'answer'],
      (a) => board.questionAnswer(proj(a), a.id, a.answer, actor)),
    tool('inbox', 'What waits on the user: open questions, plans to approve, stuck tasks.', PROJECT, [], (a) => board.inbox(proj(a))),
    tool('intents_pull', 'Pending requests from the UI (start, hold, queue, answer, checkpoint, push) for the orchestrator.', PROJECT, [],
      (a) => board.intentsPull(proj(a))),
    tool('board_wait', "Block until something on the board needs the orchestrator (a UI request, the user's answer or edit, a side session reporting, waiting or ending its turn, a daemon alert), then return those events, plus `waiting`: each task in work with its session's last heartbeat. Pass the returned seq as since next time; events: [] means the timeout passed. Returns within 5 minutes at most.",
      { ...PROJECT, since: { type: 'integer', description: 'Last seq handled; omit for now.' }, timeout: { type: 'integer', description: 'Seconds (default and max 300).' } }, [], waitFor),
    tool('intent_ack', 'Mark a UI request done or refused (with a note the UI shows).', { ...PROJECT, id: str('Intent id, I-n.'), done: { type: 'boolean' }, note: str('Why, when refused.') }, ['id'],
      (a) => board.intentAck(proj(a), a.id, { done: a.done !== false, note: a.note }, actor)),
    tool('time_mark', "Mark the start of a task's phase (plan, approval, develop, test, review, merge, report, done).", { ...PROJECT, ...KEY, phase: str('Phase name.') }, ['key', 'phase'],
      (a) => board.timeMark(proj(a), a.key, a.phase, actor)),
    tool('time_now', 'Open tasks: the phase each is in, its seconds, and test seconds so far (the watch, step 0b).', PROJECT, [],
      (a) => board.timeNow(proj(a))),
    tool('time_show', "A task's seconds per phase and total (its Time section).", { ...PROJECT, ...KEY }, ['key'], (a) => board.timeShow(proj(a), a.key)),
    tool('time_report', 'The time report as markdown (phase totals, per task, gantt).', PROJECT, [], (a) => board.timeReport(proj(a))),
    tool('principles', "Areas' laws, theories and hypotheses with evidence; status: only hypotheses, with promote?/drop?.",
      { ...PROJECT, areas: arr('Area names; none for all.'), status: { type: 'boolean' } }, [], (a) => board.principles(proj(a), a.areas ?? [], a)),
    tool('lessons', "Files' lessons, the files that depend on them and the tests that cover them (for a brief, from the db's code graph).",
      { ...PROJECT, files: arr('Repo paths.') }, ['files'], (a) => board.lessons(proj(a), a.files)),
    tool('review_facts', "Post-merge review facts for a task's branch (minutes vs budget, commits, files outside the plan, flags). Run before merging.",
      { ...PROJECT, ...KEY, branch: str('The side branch.') }, ['key', 'branch'], (a) => board.reviewFacts(proj(a), a.key, a.branch)),
    tool('session_heartbeat', "A side session's sign of life: its state (working, testing, waiting, reporting) and a short note.",
      { ...PROJECT, session: str('local_… id.'), task: str('Task key.'), state: str('State.'), note: str('One line.') }, ['session'],
      (a) => board.heartbeat(proj(a), a, actor)),
    tool('task_claim', `Claim a task for a session in a role (${CLAIM_ROLES.join(', ')}). Refused while another session holds a live claim (one silent past config.claimSilenceMin, default 10 min, is taken over); one planner per project at a time. Liveness comes from session_heartbeat.`,
      { ...PROJECT, ...KEY, session: str('local_… id.'), role: { type: 'string', enum: CLAIM_ROLES, description: 'The role it works in.' } }, ['key', 'session', 'role'],
      (a) => board.claim(proj(a), a.key, { session: a.session, role: a.role }, actor)),
    tool('task_release', "Drop a task's claim (its holder only).", { ...PROJECT, ...KEY, session: str('local_… id of the holder.') }, ['key', 'session'],
      (a) => board.release(proj(a), a.key, { session: a.session }, actor)),
    tool('land_lock', "Take the project's land lock before landing on main: one holder; refused while another session holds it live (a silent one is taken over).",
      { ...PROJECT, session: str('local_… id.'), task: str('Task key being landed.') }, ['session'], (a) => board.landLock(proj(a), { session: a.session, task: a.task }, actor)),
    tool('land_unlock', "Free the project's land lock (its holder only).", { ...PROJECT, session: str('local_… id of the holder.') }, ['session'],
      (a) => board.landUnlock(proj(a), { session: a.session }, actor)),
    tool('kg_open', 'Start a steered search of the project graph (tasks, files, areas, principles). Returns seeds with handles and the edges each can expand.',
      { ...PROJECT, query: str('What you look for: words, a task key, a file path.'), budget: { type: 'integer', description: 'Steps before it says stop (default 8).' }, kinds: arr('Only these node kinds.') },
      ['query'], (a) => kg.open(proj(a), a.query, a)),
    tool('kg_steer', 'Keep, drop and expand by handle; returns only the new frontier. expand: {"n3": ["touches", "blocked_by<"]} ("<" follows incoming edges; [] every kind).',
      { search: str('Search id from kg_open.'), keep: arr('Handles.'), drop: arr('Handles.'), expand: obj('Handle → edge kinds.') }, ['search'],
      (a) => kg.steer(a.search, a)),
    tool('kg_get', 'Full props of one node in a search.', { search: str('Search id.'), h: str('Handle.') }, ['search', 'h'], (a) => kg.get(a.search, a.h)),
    tool('kg_path', 'How two nodes connect (up to 4 edges).', { search: str('Search id.'), from: str('Handle.'), to: str('Handle.') }, ['search', 'from', 'to'],
      (a) => kg.path(a.search, a.from, a.to)),
    tool('kg_close', 'End a search with feedback (useful / irrelevant handles, your conclusion); it reweights the walked edges.',
      { search: str('Search id.'), useful: arr('Handles.'), irrelevant: arr('Handles.'), conclusion: str('One line.'),
        lesson: obj('Write a lesson on a file: {h: file handle, text}.'), link: arr('Add edges: [{from, to, kind: relates|evidence_for|evidence_against|blocked_by}].', { type: 'object' }) }, ['search'],
      (a) => kg.close(a.search, a)),
  ];
  
  
  // One JSON-RPC request → its response (null for a notification).
  const send = (msg) => ({ jsonrpc: '2.0', ...msg });
  return async function handle({ id, method, params }) {
    if (method === 'initialize') {
      return send({ id, result: {
        protocolVersion: params?.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'kotar-board', version: '0.1.0' },
        instructions: 'kotar board store: tasks, plans, questions, intents, time and a steered project graph search. Status changes go through task_transition; startable answers step 3.',
      } });
    }
    if (method === 'ping') return send({ id, result: {} });
    if (method === 'tools/list') return send({ id, result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } });
    if (method === 'tools/call') {
      const t = TOOLS.find((x) => x.name === params?.name);
      if (!t) return send({ id, error: { code: -32602, message: `Unknown tool ${params?.name}` } });
      try {
        const a = params.arguments || {};
        const p = gh && (PULL_FIRST.has(t.name) || PUSH_AFTER.has(t.name)) ? (() => { try { const x = proj(a); return gh.on(x) ? x : null; } catch { return null; } })() : null;
        if (p && PULL_FIRST.has(t.name)) await gh.pullIfStale(p);
        const out = await t.run(a);
        if (p && PUSH_AFTER.has(t.name)) {
          const r = await gh.push(p).catch((e) => ({ failed: [{ error: e.message }] }));
          if (r.failed?.length && out && typeof out === 'object' && !Array.isArray(out)) out.github = `push failed (the daemon retries): ${r.failed.map((f) => f.error).join('; ')}`;
        }
        return send({ id, result: { content: [{ type: 'text', text: JSON.stringify(out) }] } });
      } catch (e) {
        return send({ id, result: { content: [{ type: 'text', text: String(e?.message || e) }], isError: true } });
      }
    }
    return id === undefined ? null : send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  };
}
