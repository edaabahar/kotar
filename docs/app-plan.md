# kotar app: plan

A local app that replaces the Obsidian board as kotar's store: one database for every project, an MCP server that
Claude sessions read and write through, a live dashboard, and a project knowledge graph that agents steer.
Free-form docs (architecture notes, palettes, attachments) stay as markdown in each repo; only the structured board
state, time, tests, lessons, principles and the code graph move.

Status: F0-F7.5 built (0.31.0); `Store: github` (GitHub Issues as the board, `docs/github-store.md`) in 0.32.0. Open: the wake (`$.prompt.submit` from the hook) and the lease need a live run in a `Store: db` project; Pixy and DogHotel still run on `Store: vault` until their `.claude/kotar.md` is switched. Migration rule: a note past `new` with a Plan counts as approved (`approved: imported`); a `new` one with a Plan waits in the Inbox.

## Why

| Today (Obsidian vault) | With the app |
|---|---|
| A status change is a file edit + `board_lists.mjs` + a git commit | One transaction, live everywhere |
| Step 3 (what can start) is prose the model re-derives from many files | `startable()` in code: same answer every time |
| What waits on the user is spread over reports, Guidance and AskUserQuestion | One Inbox in the UI |
| Start, hold, queue need a message to Claude | Buttons in the UI |
| Side sessions cannot write the board | They write their state, time and heartbeat through MCP |
| Every turn reads many markdown files (tokens) | `board()` / `startable()` return short JSON |
| TR/EN headings, regex parsing of frontmatter | One schema |

Kept: board history (the `events` table, plus an export to a git ref), hand-editable text (Guidance and sections are
editable in the UI), a graph view (in the UI), attachments (stay in the repo).

## Architecture

```
Claude (orchestrator + side sessions)          other machine (LAN / ngrok)
        │ MCP stdio (plugin starts it)                │ MCP over HTTP + token
        ▼                                             ▼
   kotar-mcp ──────────┐                    kotar serve (daemon, :4747)
                       ├──► ~/.kotar/kotar.db  ◄──┤  REST + WebSocket + UI
                       │    nodes/edges/events     │  rules engine, periodic checks
   kotar mod hook ─────┘ (orchestrator: lease, wake on events)
```

- **Runtime:** Node 22.12 with `--experimental-sqlite` (built-in `node:sqlite`, SQLite 3.47, JSON functions work).
  No native dependency. Node 22.13+ / 24 drops the flag; the code does not depend on which.
- **Database:** `%USERPROFILE%\.kotar\kotar.db` (override: `KOTAR_DB`), WAL mode. Never inside OneDrive: sync
  corrupts SQLite files.
- **One writer path:** every change goes through `store.mjs` and appends a row to `events`. The daemon broadcasts by
  tailing `events` (and `PRAGMA data_version`), so writes from the MCP process show up live even when the MCP
  does not go through the daemon.

## Data model

Tables (`app/store/schema.sql`):

- `projects(id, name, root, board_dir, config JSON)`
- `nodes(id, project, kind, key, ver, props JSON, updated_at)`, unique `(project, kind, key)`.
  Node id: `<project>:<kind>:<key>`, e.g. `pixy:task:BUG-062`.
- `edges(src, dst, kind, props JSON, weight)`, key `(src, dst, kind)`.
- `events(seq, at, host, actor, project, node, op, patch JSON)`: append-only history.
- `meta(k, v)`: schema version, host id, last export.

Node kinds: `task` (bug, enh, exp: status, priority, size, risk, model, needs, exclusive, group, approved, flags,
sections), `area`, `plan` (versions), `test`, `session`, `question`, `timespan`, `merge`, `checkpoint`, `file`,
`class`, `lesson`, `principle`, `check`.

Edge kinds: `in_area`, `blocked_by`, `grouped_with`, `touches` (task → file), `covers` (test → file), `depends`,
`calls` (code graph), `lesson_of` (lesson → class), `evidence_for` / `evidence_against` (task → principle),
`reverted_by`, `produced` (session → merge), `ran_in` (task → session), `subtask_of` (subtask → parent).

Statuses: `new`, `planning`, `queued`, `hold` (new: the user paused it), `running`, `merge-pending`, `landed`,
`testing`, `done`, `stuck` (docs/roles-spec.md R1). `merge-pending` means "not on main yet", `landed` "on main,
untested"; both are valid until R6, which drops `merge-pending` and migrates stored ones to `landed`. A stuck task
carries `stuck`: `replan`, `retries`, `question` or `user` (the default), cleared when it leaves stuck.

Subtasks: `task_create(parent, kind)` with kind `replan`, `fix`, `report` or `question` makes `<PARENT>.<n>` with
`props.sub` = that kind (`props.kind` stays the parent's) and a `subtask_of` edge. A parent goes done only when every
subtask is done. Fix budget: a parent may have `config.retries` (default 2) fix subtasks; one more creates nothing and
sends the parent stuck (`retries`). `startable` skips replan, report and question subtasks (not developer work).

Optimistic concurrency: every node has `ver`; a write names the `ver` it read and is refused when it moved.

## MCP tools

| Group | Tools |
|---|---|
| Board | `project_list`, `board(project, filter)`, `task_get`, `task_create`, `task_update`, `task_rename(key, to)`, `task_transition(status, reason, stuck)` |
| Rules (in code) | `startable(project)` (step 3 + waiting order), `checkpoint_due`, `merge_plan` (risk rules) |
| Plan | `plan_set`, `plan_approve` |
| User | `question_ask`, `inbox`, `intents_pull`, `intents_ack` |
| Session | `session_heartbeat`, `time_mark`, `test_result` |
| Roles | `task_claim(session, role)`, `task_release`, `land_lock(session, task)`, `land_unlock`: a claim `{session, role, since}` in task props, the land lock as node `lock:land`, one planner per project; a holder silent past `config.claimSilenceMin` (default 10 min, read from its `session.heartbeat` events) is taken over, and the daemon's sweep frees it (planning → new, running → queued) and wakes the orchestrator |
| Graph | today's `graph_*`, `kg_open`, `kg_steer`, `kg_path`, `kg_get`, `kg_close`, `report(time)` |

The server refuses invalid transitions (a task without an approved plan cannot go `running`), so about half of
SKILL.md's rules move from prose into code.

### Steered knowledge graph search (two-way)

```
kg_open("wrong price on the storage screen")  → seeds + scored neighbours, each with a handle
kg_steer(s, keep:[n3,n7], drop:[n9], expand:{n3:["touches","lesson_of"]})  → only the new frontier
kg_steer(s, ask:"any reverted merge on this file?")  → answer + path
kg_close(s, useful:[n3,n12], irrelevant:[n9], conclusion:"...", write?)  → feedback stored
```

- Answers at most ~40 lines; each search has a step and token budget, then "stop, best 5 are".
- Feedback raises or lowers edge `weight` per project; searches are logged; a conclusion can be written back as a
  lesson, an evidence edge or a link on a task.
- Used in planning (prior art, lessons, tests), review (what the diff touches), suite failures (test → file →
  waiting merge) and the dashboard search box (keep/drop by click).
- MCP sampling / elicitation are not relied on; the agent does the thinking.

## Live updates

- WebSocket between daemon and UI, both ways.
- UI → server: `cmd{id, op, args, ver}` → validate → transaction → event → rules engine → `ack` + broadcast
  `event` + `derived` (only what changed: "ENH-180 startable", "checkpoint due"). Optimistic UI, rolled back on
  `reject{why}`.
- Server → UI: `snapshot`, `event`, `derived`, `alert`. Reconnect with `hello{since}` gets only missed events.
- Periodic checks on the server:

| Check | Every | Triggers |
|---|---|---|
| events tail | 250 ms | broadcast |
| session heartbeats | 5 s | silence / stuck / test budget over → alert + Inbox |
| git refs, worktrees | `fs.watch` + 10 s fallback | main moved, merge landed, waiting merges, worktree gone |
| rules engine | each event | startable, checkpoint due, waiting order, inbox |
| time rules | 30 s | oldest branch waited 30 min, nudges without progress |

## The kotar session follows the server

- The kotar mod hook in the orchestrator session takes a **lease** for the project (one orchestrator per project;
  a second one is read-only and the UI shows it) and sends a heartbeat (UI: live / busy / gone).
- Mods have no WebSocket: the hook long-polls the daemon with `$.http.fetch`.
- Wakes on: UI commands, a side session's report, a newly startable task, stuck / over budget, checkpoint due.
  Not on: heartbeats, time marks, task list progress (UI only).
- Debounce ~3 s into one wake; while a turn runs, events queue and arrive as one summary after it. The message is
  short (`kotar: 3 events (#9312–#9315): BUG-142 queued (UI), ENH-180 startable, ENH-186 reported`); details come
  from MCP.
- Wake candidate: `$.session.send({ to: { sessionId: <own id> } })` (a message wakes an idle session);
  `$.session.append` only reaches the next turn. Needs a live test (F5).
- Questions go to the UI Inbox; the answer wakes the session. The 5-minute watch stays as the fallback
  (`intents_pull`).

## Sync and other machines

- **`Store: github` (0.32.0):** for a project used from several machines, the repo's GitHub issues are the board
  (keys `#123`, fields on labels, body sections and a hidden block; sub-issues and dependencies); the db is the cache
  and the log, the daemon pulls and pushes every 60 s, and `/kotar:sync` moves a db board there. No ref sync is needed
  for its tasks. Spec and built details: `docs/github-store.md`.
- **Repo export without touching the work:** state goes to `refs/kotar/state` (per project `board.json` +
  `events.jsonl` since the last export), written with git plumbing (`hash-object`, `mktree`, `commit-tree`,
  `update-ref`): no working tree, index, `main` history or worktree sees it.
- `Sync: manual | hourly | off` in `.claude/kotar.md`, or the UI's Sync button. Push only that ref
  (`git push origin refs/kotar/state`); independent of `Push:` for main.
- Other machine: `git fetch origin refs/kotar/state:refs/kotar/state`, then import. Events carry host + seq, so
  ones already in are skipped; a field changed on both sides: last writer wins.
- **Task keys on two machines:** each machine numbers its own tasks, so keys can clash. New keys start past every
  key in the db, every alias and every `BUG-/ENH-/EXP-` number git history names (`gitKeyMax`: another machine's
  work reaches the commits before its board does). On import a task is known by its identity (`created` + `origin`
  host, never changed): a put of a task already here lands on it; a task made on the sending host goes under the key
  that host settled on; a key held by another task stays with the one created first (tie: the smaller host name)
  and the other moves to the next free key (past this db, git history and the sender's keys) with the old key in
  `alias`. A local loser is renamed with exported events (`task_rename`), so both machines end with the same keys;
  other events of that host are mapped to the local ids (meta `map:`), and the delete that ends a rename there is
  not replayed.
- **Network first:** one machine's daemon is the hub and also serves MCP over HTTP (`/mcp`); others add that URL.
  LAN: listen on `0.0.0.0:4747` (opt-in). Remote: ngrok in front, with ngrok's own auth on top.
- Security: localhost only by default; LAN and ngrok are explicit settings; a token on every request.
- Two hosts at once: the lease shows the other host; the kotar session only warns ("managed on `<host>`, last seen
  20 s ago"). No takeover, no merge logic.
- Known limit: claims and the land lock judge liveness from heartbeats in this db. A session on another host
  beats into its own db, which arrives here only with sync, so its claim can look silent here and be taken over.

## Dashboard

1. Projects: counts per status, running sessions, waiting on you, merges waiting for the checkpoint, last push.
2. Inbox: questions (option buttons), plans to approve (Approve / Change), stuck tasks.
3. Board: kanban by status; drag to queue / hold, priority, cancel.
4. Task: plan, tests, Guidance, timeline, session link, diff stats, event history.
5. Sessions: live heartbeat, test budget used, stall alerts.
6. Time: phase charts (replaces `Time Report.md`).
7. Knowledge graph: task ↔ file ↔ lesson ↔ principle, steered search.
8. Settings: the `kotar.md` equivalents (Models, Push, Merge / Light, Resources, Sync).

Stack: served by the daemon, no build step (ES modules + Preact from a vendored file), WebSocket client.

## Phases

| Phase | Scope | Est. | State |
|---|---|---|---|
| F0 | Decisions + desk checks: `node:sqlite` on 22.12 (flag), mod network (`$.http.fetch` yes, WebSocket no), wake via `$.session.send` (live test in F5) | 0.5 d | done |
| F1 | Store: schema, `store.mjs` (tx, ver, events), vault importer (TR/EN), round trip on Pixy and DogHotel, JSON export | 2-3 d | done |
| F2 | MCP: board tools, rules (`startable`, transitions, risk, checkpoint), `kg_open/steer/close` skeleton, tests | 3 d | done |
| F3 | Skill migration: SKILL.md uses MCP; `board_lists`, `timelog`, `review`, `principles` read the db; `Store: vault \| db` for the transition | 2-3 d | done |
| F3.5 | Live core: daemon, WebSocket, events tail, rules engine, periodic checks, versions, reconnect | 2 d | done |
| F4 | Dashboard v1: Projects, Inbox, Board actions, Task detail | 3-4 d | done (plus sessions, time, graph search, settings) |
| F5 | Orchestrator bridge: lease, heartbeat, wake filter + debounce, replay, command ack, questions in Inbox | 2 d | built; wake via `$.prompt.submit`, live run pending |
| F6 | Knowledge graph: code graph into the db, lessons/principles as nodes, ranking + feedback, write-back, graph view | 4-5 d | done |
| F7 | Leave Obsidian: `db` default, setup and cleanup skills, docs; vault read-only archive | 1 d | done (existing projects switch per project) |
| F7.5 | Sync + network: ref export/import, `Sync` + hourly timer, MCP over HTTP + token, ngrok note, two-host warning | 2 d | done |

MVP: F0-F3 + F3.5 + a minimal F4 (~11-13 days). All: ~22-27 days. Pilot on Pixy first, then DogHotel.

## Risks

- Big SKILL.md rewrite: dual mode `Store: vault | db`, one pilot project.
- Board git history: `events` + ref export.
- One db file: WAL, export, kept out of OneDrive.
- `node:sqlite` is experimental on 22.12: the flag is set in the plugin's commands; upgrade Node when convenient.
- UI scope: eight screens in v1, editing limited to Guidance and fields.
- Claude reacts as fast as the wake works (F5 live test); the dashboard is live regardless.

## Layout

```
app/
  store/schema.sql      tables
  store/store.mjs       open, tx, nodes, edges, events, export
  store/vault.mjs       parse a vault note / area (TR + EN)
  store/import.mjs      CLI: import a project's vault into the db (--dry-run)
  store/*.test.mjs      node --experimental-sqlite --no-warnings <file>
  rules.mjs             step 3 and the status flow, pure
  board.mjs             the board service (MCP now, daemon and UI later)
  kg.mjs                steered graph search with feedback weights
  mcp/server.mjs        the `board` MCP server (plugin mcpServers)
  mcp/tools.mjs         the tools and JSON-RPC handler (stdio server and the daemon's /mcp)
  store/import_graph.mjs  code graph → file / depends / covers / lesson nodes
  git.mjs               merges since refs/kotar/verified
  sync.mjs              refs/kotar/state export / import (one events file per host)
  serve/server.mjs      the daemon: REST, WebSocket, checks, lease, wake long-poll, /mcp
  serve/ws.mjs          minimal WebSocket; serve/wake.mjs  what wakes the orchestrator
  ui/                   the dashboard (plain ES module, no build)

Tests: `node --experimental-sqlite --no-warnings <file>` for every `app/**/*.test.mjs`.
```
