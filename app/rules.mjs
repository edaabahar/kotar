// kotar's board rules as code (SKILL.md steps 3 and the status flow), pure functions over plain task records:
// { key, props: { kind, status, priority, area, approved, needs, exclusive, waiting }, blockedBy: [key], files: [path] }

// docs/roles-spec.md: planning (the planner writes the plan), landed (on main, untested), testing (the manager runs
// the tests). merge-pending ("not on main yet") stays valid until R6, which migrates it to landed.
export const STATUSES = ['new', 'planning', 'queued', 'hold', 'running', 'merge-pending', 'landed', 'testing', 'done', 'stuck'];
// Why a task is stuck (props.stuck): a replan is needed, the fix budget ran out, a question waits, or the user's call.
export const STUCK_REASONS = ['replan', 'retries', 'question', 'user'];
// A subtask's kind (props.sub); props.kind stays the parent's bug/enh/exp.
export const SUB_KINDS = ['replan', 'fix', 'report', 'question'];

const FLOW = {
  new: ['queued', 'running', 'hold', 'stuck', 'done', 'planning'],
  planning: ['queued', 'new', 'hold', 'stuck', 'done'],
  queued: ['running', 'hold', 'new', 'stuck', 'done', 'planning'],
  hold: ['queued', 'new', 'done', 'planning'],
  running: ['merge-pending', 'queued', 'hold', 'stuck', 'done', 'landed'],
  'merge-pending': ['done', 'running', 'queued', 'stuck', 'landed'],
  landed: ['testing', 'done', 'stuck', 'queued'],
  testing: ['done', 'landed', 'stuck'],
  stuck: ['queued', 'new', 'running', 'hold', 'done', 'planning', 'testing'],
  done: ['queued', 'testing'], // a checkpoint revert sends a merged note back; a later test run reopens it
};

// Why a status change is refused, or null when it is allowed. `stuck` is the reason when going to stuck.
export function transitionError(task, to, { stuck } = {}) {
  const from = task.props.status;
  if (!STATUSES.includes(to)) return `unknown status "${to}"`;
  if (to === 'stuck' && stuck !== undefined && stuck !== null && !STUCK_REASONS.includes(stuck))
    return `unknown stuck reason "${stuck}" (${STUCK_REASONS.join(', ')})`;
  if (from === to) return null;
  if (!(FLOW[from] ?? []).includes(to)) return `${task.key}: ${from} → ${to} is not a step of the flow`;
  if (to === 'running' && !task.props.approved) return `${task.key}: no approved plan (step 2c)`;
  const open = (task.subtasks ?? []).filter((s) => s.status !== 'done');
  if (to === 'done' && open.length) return `${task.key}: subtasks not done: ${open.map((s) => s.key).join(', ')}`;
  return null;
}

// The fix budget: a parent may have `limit` fix subtasks; asking for one more sends the parent stuck (retries).
export const retryBudget = (fixCount, limit = 2) => ({ ok: fixCount < limit, retries: Math.min(fixCount, limit) });

const PRIO = { urgent: 0, high: 1, medium: 2, low: 3 };
const KIND = { bug: 0, enh: 1, exp: 2 };
const num = (key) => Number(key.startsWith('#') ? key.slice(1) : key.split('-')[1]) || 0; // BUG-012, or #12 on a Store: github board

// Board order: priority, then bugs before enhancements before experiments, then the lowest number.
export const byBoardOrder = (a, b) =>
  (PRIO[a.props.priority] ?? 2) - (PRIO[b.props.priority] ?? 2) ||
  (KIND[a.props.kind] ?? 1) - (KIND[b.props.kind] ?? 1) ||
  num(a.key) - num(b.key);

const overlaps = (a, b) => a === b || a.startsWith(b.replace(/\/?$/, '/')) || b.startsWith(a.replace(/\/?$/, '/'));
const sharedFile = (fa, fb) => fa.find((x) => fb.some((y) => overlaps(x, y)));
const isWork = (t) => t.props.kind !== 'exp'; // running experiments never block real work
// Subtasks the developer does not build: replan goes to the planner, report and question to the manager.
const notDeveloperWork = (t) => ['replan', 'report', 'question'].includes(t.props.sub);

// Step 3: which new/queued tasks can start now, in order, and why the others wait. Picks are simulated as running,
// so two ready notes in one area do not both come back startable. `sessions` caps how many side sessions run at once.
export function startable(tasks, { sessions } = {}) {
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const running = tasks.filter((t) => t.props.status === 'running');
  const candidates = tasks.filter((t) => (t.props.status === 'new' || t.props.status === 'queued') && !notDeveloperWork(t)).sort(byBoardOrder);
  const waitAge = (t) => t.props.waiting || '9999';
  const out = [];
  for (const t of candidates) {
    const why = blockReason(t, byKey, running, candidates, waitAge, sessions);
    out.push({ key: t.key, ok: !why, why: why ?? undefined });
    if (!why) running.push(t);
  }
  return out;
}

const blockersDone = (t, byKey) => (t.blockedBy ?? []).every((k) => byKey.get(k)?.props.status === 'done');

function blockReason(t, byKey, running, candidates, waitAge, sessions) {
  if (!t.props.approved) return 'plan not approved';
  const open = (t.blockedBy ?? []).filter((k) => byKey.get(k)?.props.status !== 'done');
  if (!blockersDone(t, byKey)) return `blocked by ${open.join(', ')}`;
  // the cap is machine load, so experiments count too; a group's notes share one session; a note done here takes none
  const live = new Set(running.filter((r) => r.props.session !== 'here').map((r) => r.props.session || r.key)).size;
  if (sessions && live >= sessions) return `${live} sessions run (Sessions: ${sessions})`;
  if (!isWork(t)) return null; // an experiment needs only its plan and blockers
  const work = running.filter(isWork);
  const sameArea = work.find((r) => t.props.area && r.props.area === t.props.area);
  if (sameArea) return `${sameArea.key} runs in area ${t.props.area}`;
  for (const r of work) {
    const f = sharedFile(t.files ?? [], r.files ?? []);
    if (f) return `${r.key} changes ${f}`;
  }
  if (running.some((r) => r.props.exclusive)) return `${running.find((r) => r.props.exclusive).key} runs alone`;
  if (t.props.exclusive && running.length) return `runs alone; ${running.length} running`;
  for (const need of [].concat(t.props.needs ?? [])) {
    const holder = running.find((r) => [].concat(r.props.needs ?? []).includes(need));
    if (holder) return `${holder.key} holds ${need}`;
    // the oldest waiting note that is otherwise ready goes first, whatever the priority
    const older = candidates.find((c) => c !== t && waitAge(c) < waitAge(t) && c.props.approved && blockersDone(c, byKey) &&
      [].concat(c.props.needs ?? []).includes(need));
    if (older) return `${older.key} waits longer for ${need}`;
  }
  return null;
}

// Step 5's checkpoint (the full suite before a push): due when merges wait and the board went idle, six of them
// piled up, or a high-risk note is about to merge (it lands alone on a verified main).
export const CHECKPOINT_AFTER = 6;
export function checkpointDue({ waiting, tasks }) {
  if (!waiting) return { due: false, waiting };
  const busy = tasks.filter((t) => ['running', 'merge-pending'].includes(t.props.status));
  const high = tasks.find((t) => t.props.status === 'merge-pending' && t.props.risk === 'high');
  const why = high ? `${high.key} (risk high) merges next` : waiting >= CHECKPOINT_AFTER ? `${waiting} merges wait` : !busy.length ? 'board idle' : null;
  return { due: !!why, waiting, ...(why && { why }) };
}

// What a note's merge runs, by risk (step 5): low and normal merge now with fast checks; high waits for a
// checkpoint over what is already waiting, then merges alone under the full suite.
export function mergePlan(task, waiting = 0) {
  const risk = task.props.risk || 'normal';
  if (risk === 'low') return { risk, before: null, after: 'light', suite: 'not needed' };
  if (risk === 'high') return { risk, before: waiting ? 'checkpoint' : null, after: 'full suite', suite: 'now, alone' };
  return { risk, before: null, after: 'light', suite: 'next checkpoint' };
}

// Claims (docs/roles-spec.md): a task's props.claim {session, role, since}; one planner per project at a time.
export const CLAIM_ROLES = ['planner', 'developer', 'triage'];
const msOf = (t) => (t === null || t === undefined ? -Infinity : typeof t === 'number' ? t : Date.parse(t));
// A holder is silent when more than `limitMin` minutes passed since the later of its claim (`since`) and its last
// heartbeat (`lastBeat`); times are ISO strings or ms. Exactly at the limit it is still live.
export const silent = (since, lastBeat, nowMs, limitMin = 10) =>
  msOf(nowMs) - Math.max(msOf(since), msOf(lastBeat)) > limitMin * 60000;
