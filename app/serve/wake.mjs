// Which events wake the orchestrator session, and the one line each becomes in its wake message. Pure.
// Wake: a UI request, the user's answer or edit, a side session reporting, waiting or ending its turn (idle), a daemon alert, a claim or
// the land lock released because its holder went silent, a task changed on GitHub (Store: github; actor `github`).
// Not: heartbeats while working, time marks, the orchestrator's own writes.
const keyOf = (id) => String(id ?? '').split(':').slice(2).join(':');
const kindOf = (id) => String(id ?? '').split(':')[1];

export function wakes(e) {
  if (e.op === 'alert') return true;
  if (e.op === 'session.heartbeat') return ['reporting', 'waiting', 'idle'].includes(e.patch.state);
  if (e.op === 'claim.release' || e.op === 'lock.release') return e.patch.why === 'silent';
  if (e.op === 'node.put') return kindOf(e.node) === 'intent' || (kindOf(e.node) === 'task' && e.actor === 'github');
  if (e.op === 'node.patch') {
    if (kindOf(e.node) === 'question') return e.patch.state === 'answered';
    if (kindOf(e.node) === 'task') return e.actor === 'user' || e.actor === 'github';
  }
  return false;
}

export function line(e) {
  const key = keyOf(e.node);
  if (e.op === 'alert') return e.patch.text;
  if (e.op === 'claim.release') return `${key} claim of ${e.patch.session} (${e.patch.role}) released: ${e.patch.why === 'silent' ? `silent ${e.patch.min} min` : e.patch.why}`;
  if (e.op === 'lock.release') return `land lock of ${e.patch.session}${e.patch.task ? ` (${e.patch.task})` : ''} released: ${e.patch.why === 'silent' ? `silent ${e.patch.min} min` : e.patch.why}`;
  if (e.op === 'session.heartbeat') return `${key || e.patch.session} session ${e.patch.state}${e.patch.note ? `: ${e.patch.note}` : ''}`;
  if (e.op === 'node.put' && kindOf(e.node) === 'intent' && e.patch.op === 'report') return `UI reports (${key}): "${String(e.patch.args?.text ?? '').replace(/\s+/g, ' ').slice(0, 300)}"`;
  if (e.op === 'node.put' && kindOf(e.node) === 'intent') return `UI asks ${e.patch.op}${e.patch.task ? ` ${e.patch.task}` : ''} (${key})`;
  if (e.op === 'node.put' && kindOf(e.node) === 'task') return `${key} new on GitHub: "${String(e.patch.title ?? '').slice(0, 120)}"`;
  if (kindOf(e.node) === 'question') return `${key} answered: ${e.patch.answer}`;
  if (e.patch.status) return `${key} → ${e.patch.status} (${e.actor})`;
  return `${key} changed by ${e.actor}: ${Object.keys(e.patch).join(', ')}`;
}

// The wake message: short; details come from the board MCP.
export const summary = (events) =>
  `kotar: ${events.length} event${events.length === 1 ? '' : 's'} (#${events[0].seq}${events.length > 1 ? `–#${events.at(-1).seq}` : ''}): ${events.map(line).join('; ')}`;
