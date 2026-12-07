import type { Counts } from '../types'

// status values come from skills/kotar/SKILL.md and docs/roles-spec.md: new|queued wait; planning, running,
// merge-pending, landed and testing are active.
export const tally = (statuses: string[]): Counts => {
  const c: Counts = { waiting: 0, active: 0, done: 0, stuck: 0 }
  for (const d of statuses) {
    if (d === 'new' || d === 'queued') c.waiting++
    else if (['planning', 'running', 'merge-pending', 'landed', 'testing'].includes(d)) c.active++
    else if (d === 'done') c.done++
    else if (d === 'stuck') c.stuck++
  }
  return c
}

export const statusOf = (note: string): string | undefined => note.match(/^status:\s*(\S+)/m)?.[1]

export const boardDir = (config: string): string | undefined => config.match(/Board folder:\s*`([^`$]+)`/)?.[1]

// A new worktree session in a kotar project is cut from local main (never stale origin/main) unless the call names
// its own base or place; forks and cloud starts are left as they are.
export const withLocalMain = <T extends Record<string, unknown>>(input: T): T =>
  input.proposal_id || input.context === 'fork' || input.use_worktree === false || input.target === 'cloud' ||
  input.target === 'ssh' || input.source_branch || input.cwd || input.host || input.preset
    ? input
    : { ...input, source_branch: 'main' }

// Side sessions let their task list lag (step 1 still spinning while step 4 runs). After this many tool calls with
// no plan update, every further result carries a reminder until the plan moves.
export const PLAN_LAG = 4
export const PLAN_TOOL = 'mcp__ccd_turn__update_plan'
export const planReminder = (callsSinceUpdate: number): string | undefined =>
  callsSinceUpdate < PLAN_LAG
    ? undefined
    : `kotar: ${callsSinceUpdate} tool calls since your task list last changed. If a step finished or the next one ` +
      `started, call ${PLAN_TOOL} now with {"advance": true} (or {"done": [...], "start": n}); the user watches that list.`

// A kotar side session: its cwd is a worktree under .claude/worktrees/ of a repo with .claude/kotar.md.
export const isWorktree = (cwd: string): boolean => /[\\/]\.claude[\\/]worktrees[\\/]/.test(cwd)

// The bridge to `kotar serve` (app/serve): the orchestrator session of a `Store: db` board follows the daemon. A
// `Store: github` board is the same db, kept in step with the repo's issues by the daemon.
export const usesDb = (config: string): boolean => /^[\s-]*Store:\s*(db|github)\b/m.test(config)
export const WAKE_DEBOUNCE_MS = 3000
export const LEASE_EVERY_MS = 20000
const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
export const projectFor = (projects: { id: string; root: string | null }[], cwd: string): string | undefined =>
  projects.find(p => p.root && norm(p.root) === norm(cwd))?.id
// One short message per batch; the details come from the board MCP.
export const wakeText = (events: { seq: number; line: string }[]): string =>
  `kotar: ${events.length} event${events.length === 1 ? '' : 's'} (#${events[0].seq}` +
  `${events.length > 1 ? `–#${events[events.length - 1].seq}` : ''}): ${events.map(e => e.line.replace(/\.$/, '')).join('; ')}. ` +
  'Read what you need with the board MCP (inbox, intents_pull, board), act on it by the kotar skill, then stop.'
export const activeText = (project: string): string =>
  `kotar: this session is the active kotar session for ${project} (it holds the board's lease). Requests from the ` +
  'dashboard, answers and side session reports: keep watching them with board_wait inside your turn (only a turn the ' +
  'user started may start sessions); when no turn runs they arrive as "kotar: N events" messages. Use the kotar skill.'
// The highest seq in a board_wait result (its JSON text may be quoted again inside the tool's record).
export function seenSeq(text: string): number | undefined {
  const all = [...text.matchAll(/\\*"seq\\*":(\d+)/g)].map((m) => Number(m[1]))
  return all.length ? Math.max(...all) : undefined
}
export const leaseWarning = (holder: { host: string; age: number }): string =>
  `kotar: this board is managed by another kotar session on ${holder.host} (seen ${Math.round(holder.age / 1000)} s ago). ` +
  'Do not start, merge or change statuses from this session; tell the user once.'
