import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Counts } from '../types'
import {
  boardDir, isWorktree, LEASE_EVERY_MS, leaseWarning, PLAN_TOOL, planReminder, projectFor, statusOf, tally, usesDb,
  WAKE_DEBOUNCE_MS, wakeText, withLocalMain, activeText, seenSeq,
} from './count'

const BOARD_TOOL = 'mcp__plugin_kotar_board__'

const counts = atom({ plugin: 'kotar', key: 'counts' } as const, null)
// This session is the board's kotar session; kept in session state so a plugin reload keeps it (and only it).
const active = atom({ plugin: 'kotar', key: 'active' } as const, false)
const PANE = 'kotar'

let isOpened = false // the pane opens once per load, so a person's close stays closed
let isSideSession: boolean | undefined // a worktree session of a board; decided on the first tool call
let callsSinceUpdate = 0 // tool calls since the task list last changed; resets on reload, which only delays a reminder
let isPlaced = false // a surface draws the pane (desktop widget); where none does, the band below stands in

// The bridge to `kotar serve` for a `Store: db` board's main checkout: a lease (one orchestrator per board), a
// long-poll for wake-worthy events, debounced into one prompt; held while a turn runs, delivered after it.
type Bridge = { base: string; auth: Record<string, string>; project: string; session: string }
let bridge: Bridge | null = null
let since: number | null = null // null until the daemon says where its log is now
let polling = false
let isBusy = false
let held: { seq: number; line: string }[] = []
let flushAt = 0
let isOrchestrator = false // set by this session's first board MCP call in the main checkout: the kotar session
let warning: string | undefined // another session holds the board's lease
let activeNote: string | undefined // told to the model once, with the next prompt
let turnStartedAt = new Date().toISOString() // a side session's turn start: a heartbeat after it already woke the board

// A side session of a `Store: db` board ended its turn: the daemon records an `idle` heartbeat on the task its branch
// belongs to (unless the session reported this turn), which wakes the orchestrator's board_wait. Needs no model step.
async function turnEnded($: any): Promise<void> {
  const cwd: string = await $.session.cwd()
  if (!isWorktree(cwd) || !(await $.fs.exists(`${cwd}/.claude/kotar.md`))) return
  if (!usesDb(await $.fs.read(`${cwd}/.claude/kotar.md`))) return
  const b = await daemon($)
  await api($, b, '/api/cmd', { op: 'turn_end', args: { cwd, session: b.session, since: turnStartedAt } })
}

const api = async ($: any, b: Bridge, path: string, body?: unknown): Promise<any> => {
  const r = await $.http.fetch(`${b.base}${path}`, body === undefined
    ? { headers: b.auth }
    : { method: 'POST', headers: { ...b.auth, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return r.ok ? JSON.parse(r.text) : null
}

// The main checkout of a `Store: db` board, or undefined.
async function dbMain($: any): Promise<string | undefined> {
  const cwd: string = await $.session.cwd()
  if (isWorktree(cwd) || !(await $.fs.exists(`${cwd}/.claude/kotar.md`))) return undefined
  return usesDb(await $.fs.read(`${cwd}/.claude/kotar.md`)) ? cwd : undefined
}

// Where `kotar serve` listens and how to sign requests to it; project left empty.
async function daemon($: any): Promise<Bridge> {
  const base = ((await $.env.get('KOTAR_SERVER')) || 'http://127.0.0.1:4747').replace(/\/+$/, '')
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  let token = (await $.env.get('KOTAR_TOKEN')) || ''
  if (!token && home && (await $.fs.exists(`${home}/.kotar/token`))) token = (await $.fs.read(`${home}/.kotar/token`)).trim()
  return { base, auth: token ? { authorization: `Bearer ${token}` } : {}, project: '', session: await $.session.id() }
}

// Null when this is no db board or the daemon does not know the project; rejects when the daemon is not reachable.
async function connect($: any): Promise<Bridge | null> {
  const cwd = await dbMain($)
  if (!cwd) return null
  const b0 = await daemon($)
  const project = projectFor((await api($, b0, '/api/projects')) ?? [], cwd)
  return project ? { ...b0, project } : null
}

// shortcut: $.process is CLI only; in the desktop app `kotar serve` is started by hand (or by a CLI session).
async function startDaemon($: any): Promise<void> {
  const child = $.process.spawn({ argv: ['node', '--experimental-sqlite', '--no-warnings', `${$.plugin.root}/app/serve/server.mjs`] })
  void (async () => { try { for await (const _ of child) { /* the daemon lives as long as this session */ } } catch {} })()
  await $.clock.sleep(1500)
}

// A new main-checkout session of a `Store: db` board becomes the kotar session when no live session holds the lease;
// the daemon is started first when it is not running.
async function claim($: any): Promise<void> {
  if (!(await dbMain($))) return
  try {
    bridge = await connect($)
  } catch {
    await startDaemon($).catch(() => {})
    bridge = await connect($).catch(() => null)
  }
  if (!bridge) return
  const wasActive = await read($, active)
  // Only a new session claims; a reload of an older one (it has turns) stays as it was.
  if (!wasActive && (await $.session.turns()) > 0) return
  const r = await api($, bridge, '/api/lease', { project: bridge.project, session: bridge.session }).catch(() => null)
  if (!r?.ok) return // another kotar session is active: this one stays a normal session
  isOrchestrator = true
  await update($, active, () => true)
  if (!wasActive) activeNote = activeText(bridge.project)
}

// Renews the lease while this is the kotar session; a lease held elsewhere becomes `warning` (no wake for it).
async function lease($: any): Promise<void> {
  try {
    bridge ??= await connect($)
    if (!bridge || !isOrchestrator) return
    const r = await api($, bridge, '/api/lease', { project: bridge.project, session: bridge.session })
    warning = r && !r.ok ? leaseWarning(r.holder) : undefined
  } catch {
    bridge = null // daemon down: try again at the next lease tick
  }
}

async function poll($: any): Promise<void> {
  if (!bridge || !isOrchestrator || warning || polling) return
  polling = true
  try {
    const q = since === null ? '' : `&since=${since}&timeout=25000`
    const r = await api($, bridge, `/api/wait?project=${encodeURIComponent(bridge.project)}${q}`)
    if (r) {
      if (since !== null && r.events.length) {
        held.push(...r.events)
        flushAt = Date.now() + WAKE_DEBOUNCE_MS
      }
      since = r.seq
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

// The dashboard page of this board (db boards only; the daemon serves it).
const dashboardUrl = (): string | undefined =>
  bridge ? `${bridge.base}/#/${encodeURIComponent(bridge.project)}/board` : undefined

// Opens a URL with the host's own opener. A remote surface (the desktop app, VS Code, the phones) draws a Link only
// for an https: URL and the daemon is plain http on loopback, so there the band draws a Button that calls this.
async function openUrl($: any, url: string): Promise<void> {
  const { platform } = await $.session.info()
  const argv = platform === 'macos' ? ['open', url]
    : platform === 'windows' || platform === 'wsl' ? ['cmd.exe', '/c', 'start', '', url]
    : ['xdg-open', url]
  const r = await $.process.run(argv, { timeoutMs: 10_000 }).catch(() => null)
  if (!r || r.exitCode !== 0) await $.ui.toast(`Open ${url} in a browser`)
}

// The Dashboard control: a Link where the surface opens it (the terminal), else a Button that opens it on the host.
function dashboard($: any, e: any, url: string | undefined): any {
  if (!url) return null
  const { Button, Link } = $.ui.resolve(e)
  return e.surface === 'terminal'
    ? <Link href={url} label="Dashboard" />
    : <Button key="kotar-dashboard" label="Dashboard" onPress={() => openUrl($, url)} />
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
    await claim($).catch(() => {})
    await refresh($)
    $.clock.every(15000, () => refresh($))
    $.clock.every(LEASE_EVERY_MS, () => lease($))
    $.clock.every(1000, () => { void poll($); void flush($) })
    return next(e)
  })

  // The session learns once that it is the active kotar session.
  on('prompt.submit', async ($, e, next) => {
    if (activeNote === undefined) return next(e)
    const note = activeNote
    activeNote = undefined
    return next({ ...e, context: [...(e.context ?? []), note] })
  }).catch(($, e, next) => next(e))

  // Wakes wait for the turn to end: one summary after it, not interruptions inside it.
  on('turn.start', async ($, e, next) => {
    isBusy = true
    turnStartedAt = new Date().toISOString()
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

  // The code-graph server runs in the main checkout for every session: a note goes to this session's own checkout
  // (its worktree), so the line lands on the branch and main stays clean.
  on('tool.call', { tool: 'mcp__plugin_kotar_code-graph__graph_note_add' }, async ($, e, next) =>
    next(e.root ? e : { ...e, root: await $.session.cwd() }),
  ).catch(($, e, next) => next(e))

  // Keeps a side session's task list moving: a lagging plan gets a reminder on each further tool result.
  // In the main checkout, the first board MCP call makes this the kotar session: it takes the lease and follows
  // the daemon; when another session holds the lease, the board tool's result says so.
  on('tool.call', async ($, e, next) => {
    if (e.tool === PLAN_TOOL) {
      callsSinceUpdate = 0
      return next(e)
    }
    if (isSideSession === undefined) {
      const cwd: string = await $.session.cwd()
      isSideSession = isWorktree(cwd) && (await $.fs.exists(`${cwd}/.claude/kotar.md`))
    }
    if (!isSideSession && e.tool.startsWith(BOARD_TOOL)) {
      if (!isOrchestrator) {
        bridge ??= await connect($).catch(() => null)
        isOrchestrator = bridge !== null
        if (isOrchestrator) await update($, active, () => true)
        await lease($)
      }
      const r = await next(e)
      // board_wait handed the session these events in its own turn: they are not woken again after it
      if (e.tool === `${BOARD_TOOL}board_wait` && r.deny === undefined) {
        const seq = seenSeq(JSON.stringify(r.result ?? ''))
        if (seq !== undefined) {
          since = Math.max(since ?? 0, seq)
          held = held.filter((x) => x.seq > seq)
        }
      }
      return warning === undefined || r.deny !== undefined ? r : { ...r, context: [...(r.context ?? []), warning] }
    }
    const r = await next(e)
    if (!isSideSession || r.deny !== undefined) return r
    const note = planReminder(++callsSinceUpdate)
    return note === undefined ? r : { ...r, context: [...(r.context ?? []), note] }
  }).catch(($, e, next) => next(e)) // a failed reminder never blocks a tool

  on('turn.complete', async ($, e, next) => {
    isBusy = false
    await turnEnded($).catch(() => {}) // daemon down or no board: nothing to wake
    await refresh($)
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const c = await read($, counts)
    if (e.props.hasSurvey || c === null || isPlaced) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box gap={1}>
        <Text dimColor>
          kotar · {c.waiting} waiting · {c.active} active · {c.done} done
          {c.stuck > 0 ? ` · ${c.stuck} stuck` : ''}
        </Text>
        {dashboard($, e, dashboardUrl())}
      </Box>
    )
  })
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const c = await read($, counts)
    const { Box, Text } = $.ui.resolve(e)
    if (c === null) return <Text dimColor>no board</Text>
    const dash = dashboard($, e, dashboardUrl())
    if (e.props.placement === 'widget') {
      return (
        <Box gap={1}>
          <Text>
            {c.waiting} waiting · {c.active} active · {c.done} done{c.stuck > 0 ? ` · ${c.stuck} stuck` : ''}
          </Text>
          {dash}
        </Box>
      )
    }
    return (
      <Box flexDirection="column">
        {dash}
        <Text>{c.waiting} waiting</Text>
        <Text>{c.active} active</Text>
        <Text>{c.done} done</Text>
        {c.stuck > 0 && <Text color="red">{c.stuck} stuck</Text>}
      </Box>
    )
  })
}
