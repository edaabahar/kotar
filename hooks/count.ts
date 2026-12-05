import type { Counts } from '../types'

// status values come from skills/kotar/SKILL.md: new|queued wait, running|merge-pending run.
export const tally = (statuses: string[]): Counts => {
  const c: Counts = { waiting: 0, active: 0, done: 0, stuck: 0 }
  for (const d of statuses) {
    if (d === 'new' || d === 'queued') c.waiting++
    else if (d === 'running' || d === 'merge-pending') c.active++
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
