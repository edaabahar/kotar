import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Counts } from '../types'
import {
  boardDir, isWorktree, LEASE_EVERY_MS, leaseWarning, PLAN_TOOL, planReminder, projectFor, statusOf, tally, usesDb,
  WAKE_DEBOUNCE_MS, wakeText, withLocalMain,
} from './count'

const counts = atom({ plugin: 'kotar', key: 'counts' } as const, null)
const PANE = 'kotar'

let isOpened = false // the pane opens once per load, so a person's close stays closed
let isSideSession: boolean | undefined // a worktree session of a board; decided on the first tool call
let callsSinceUpdate = 0 // tool calls since the task list last changed; resets on reload, which only delays a reminder
let isPlaced = false // a surface draws the pane (desktop widget); where none does, the band below stands in

// The bridge to `kotar serve` for a `Store: db` board's main checkout: a lease (one orchestrator per board), a
// long-poll for wake-worthy events, debounced into one prompt; held while a turn runs, delivered after it.
type Bridge = { base: string; auth: Record<string, string>; project: string; session: string }
let bridge: Bridge | null = null
let since = 0
let polling = false
let isBusy = false
let held: { seq: number; line: string }[] = []
let flushAt = 0
let warned = false

const api = async ($: any, b: Bridge, path: string, body?: unknown): Promise<any> => {
  const r = await $.http.fetch(`${b.base}${path}`, body === undefined
    ? { headers: b.auth }
    : { method: 'POST', headers: { ...b.auth, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return r.ok ? JSON.parse(r.text) : null
}

async function connect($: any): Promise<Bridge | null> {
  const cwd: string = await $.session.cwd()
  if (isWorktree(cwd) || !(await $.fs.exists(`${cwd}/.claude/kotar.md`))) return null
  if (!usesDb(await $.fs.read(`${cwd}/.claude/kotar.md`))) return null
  const base = ((await $.env.get('KOTAR_SERVER')) || 'http://127.0.0.1:4747').replace(/\/+$/, '')
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  let token = (await $.env.get('KOTAR_TOKEN')) || ''
  if (!token && home && (await $.fs.exists(`${home}/.kotar/token`))) token = (await $.fs.read(`${home}/.kotar/token`)).trim()
  const b0 = { base, auth: token ? { authorization: `Bearer ${token}` } : {}, project: '', session: await $.session.id() }
  const project = projectFor((await api($, b0, '/api/projects')) ?? [], cwd)
  return project ? { ...b0, project } : null
}

async function lease($: any): Promise<void> {
  try {
    bridge ??= await connect($)
    if (!bridge) return
    const r = await api($, bridge, '/api/lease', { project: bridge.project, session: bridge.session })
    if (r && !r.ok && !warned) {
      warned = true
      $.ui.toast(leaseWarning(r.holder))
      held.push({ seq: since, line: leaseWarning(r.holder) })
      flushAt = Date.now()
    }
    if (r?.ok) warned = false
  } catch {
    bridge = null // daemon down: try again at the next lease tick
  }
}

async function poll($: any): Promise<void> {
  if (!bridge || polling || warned) return
  polling = true
  try {
    const r = await api($, bridge, `/api/wait?project=${encodeURIComponent(bridge.project)}&since=${since}&timeout=25000`)
    if (r) {
      if (since === 0) since = r.seq // first answer: start from now, not from history
      else if (r.events.length) {
        since = r.seq
        held.push(...r.events)
        flushAt = Date.now() + WAKE_DEBOUNCE_MS
      } else since = r.seq
    }
  } catch {
    bridge = null
  } finally {
    polling = false
  }
}

async function flush($: any): Promise<void> {
  if (!held.length || isBusy || Date.now() < flushAt) return
  const batch = held
  held = []
  await $.prompt.submit({ text: wakeText(batch) })
}

// Reads the board named in <project>/.claude/kotar.md; no kotar.md, no band.
async function refresh($: any): Promise<void> {
  let next: Counts | null = null
  try {
    if (bridge) {
      const p = ((await api($, bridge, '/api/projects')) ?? []).find((x: any) => x.id === bridge?.project)
      if (p) {
        const statuses = Object.entries(p.counts as Record<string, number>).flatMap(([s, n]) => Array(n).fill(s))
        return void (await update($, counts, () => tally(statuses)))
      }
    }
    const root: string = await $.session.cwd() // shortcut: in a worktree this is the worktree's copy of the board, upgrade by resolving the main checkout
    const dir = boardDir(await $.fs.read(`${root}/.claude/kotar.md`))
    if (dir !== undefined) {
      const statuses: string[] = []
      for (const sub of ['Bugs', 'Enhancements', 'Experiments']) {
        const path = `${root}/${dir}/${sub}`.replace(/\/+/g, '/')
        if (!(await $.fs.exists(path))) continue
        for (const f of await $.fs.list(path)) {
          if (!f.name.endsWith('.md')) continue
          const d = statusOf(await $.fs.read(`${path}/${f.name}`, { length: 600 }))
          if (d !== undefined) statuses.push(d)
        }
      }
      next = tally(statuses)
    }
  } catch {
    next = null
  }
  await update($, counts, () => next)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await lease($)
    await refresh($)
    $.clock.every(15000, () => refresh($))
    $.clock.every(LEASE_EVERY_MS, () => lease($))
    $.clock.every(1000, () => { void poll($); void flush($) })
    return next(e)
  })

  // Wakes wait for the turn to end: one summary after it, not interruptions inside it.
  on('turn.start', async ($, e, next) => {
    isBusy = true
    return next(e)
  })

  // Worktree sessions start from local main, not origin/main: the board merges into local main.
  on('tool.call', { tool: 'mcp__ccd_session__start_session' }, async ($, e, next) => {
    let isBoard = false
    try {
      isBoard = await $.fs.exists(`${await $.session.cwd()}/.claude/kotar.md`)
    } catch {}
    return next(isBoard ? withLocalMain(e) : e)
  }).catch(($, e, next) => next(e)) // a failed guard never blocks a start

  // Keeps a side session's task list moving: a lagging plan gets a reminder on each further tool result.
  on('tool.call', async ($, e, next) => {
    if (e.tool === PLAN_TOOL) {
      callsSinceUpdate = 0
      return next(e)
    }
    if (isSideSession === undefined) {
      const cwd: string = await $.session.cwd()
      isSideSession = isWorktree(cwd) && (await $.fs.exists(`${cwd}/.claude/kotar.md`))
    }
    const r = await next(e)
    if (!isSideSession || r.deny !== undefined) return r
    const note = planReminder(++callsSinceUpdate)
    return note === undefined ? r : { ...r, context: [...(r.context ?? []), note] }
  }).catch(($, e, next) => next(e)) // a failed reminder never blocks a tool

  on('turn.complete', async ($, e, next) => {
    isBusy = false
    await refresh($)
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const c = await read($, counts)
    if (e.props.hasSurvey || c === null || isPlaced) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box>
        <Text dimColor>
          kotar · {c.waiting} waiting · {c.active} active · {c.done} done
          {c.stuck > 0 ? ` · ${c.stuck} stuck` : ''}
        </Text>
      </Box>
    )
  })
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const c = await read($, counts)
    const { Box, Text } = $.ui.resolve(e)
    if (c === null) return <Text dimColor>no board</Text>
    if (e.props.placement === 'widget') {
      return (
        <Text>
          {c.waiting} waiting · {c.active} active · {c.done} done{c.stuck > 0 ? ` · ${c.stuck} stuck` : ''}
        </Text>
      )
    }
    return (
      <Box flexDirection="column">
        <Text>{c.waiting} waiting</Text>
        <Text>{c.active} active</Text>
        <Text>{c.done} done</Text>
        {c.stuck > 0 && <Text color="red">{c.stuck} stuck</Text>}
      </Box>
    )
  })
}
