# kotar

Claude Code plugin: Obsidian task boards for any project. You say what is wrong or what you want; kotar records it as notes, hands the work to side sessions (parallel worktrees) and merges the results into local `main`. It never pushes. The board can live in the kotar app instead of Obsidian (`Store: db`, the default for new projects; see **The app** below).

| Command | What it does |
|---|---|
| `/kotar <what to do>` | splits your text into items, decides for each whether it is a bug or an enhancement (asks when unsure), records notes, dispatches side sessions, merges finished branches |
| `/kotar:setup` | audits the project for missing kotar files, creates them, fills placeholders; asks before any worktree, commit or push |
| `/kotar` | re-reads the board and moves it forward ("check the board") |
| `/kotar:lessons` | shows the lessons for files, backfills them from done bug notes, proposes checks for traps that keep coming back |
| `/kotar:index` | rebuilds the code graph notes (one Obsidian note per file; hand-written **Notlar** kept) |
| `/kotar:sync` | moves a project's board to its GitHub repo's issues (`Store: github`: dry run, a first few, the full move; resumable) and shows sync status or pulls / pushes now |
| `/kotar:cleanup` | removes the worktrees, merged branches and sessions of finished work; lists the rest (unmerged, uncommitted, holding logs) for you to pick; never forces, never deletes an unmerged branch |

Bug: something that exists does not work as it should. Enhancement: something new, or a change to something that works as built; judged on five checks. Experiment: a trial whose outcome is unknown; it never blocks bugs or enhancements, runs alongside them even in the same files, resolves its own conflicts with main (accepted up front), and its code reaches main only if you adopt it. A note can also carry flags: `needs` (machine resources only one session can use at a time, e.g. an editor, a device, a port) and `exclusive` (runs alone); the note that has waited longest for a resource goes first, and the board lists show the flags. Each note also carries a test plan that kotar decides when planning: which existing tests run and why that scope, and which new tests are written (or why none); plus a test time budget (S 2 min, M 5 min, L 10 min): sessions run only those tests, in the foreground, never full or folder-wide runs (the merge runs those once on main), and the 5-minute watch stops a session that goes over it instead of waiting; the results go back into the note, and new test files are listed in the area note. Every note also gets an intent (the outcome the user wants, the way this repo wants it built, and the shortcuts ruled out). A smart model plans and reviews, a cheaper one builds (`## Models` in `.claude/kotar.md`; defaults: Opus plans and reviews the diff and builds M and L notes, Sonnet builds S notes; Fable plans or reviews only when really needed (an unsplittable large note, an architecture or schema change, a replan, a retried merge, a big diff)). Each plan has a short version (Intent / Will do / Will change / Not touching / Tests / Follows): in auto mode kotar approves it and starts the next tasks itself; otherwise you approve it. The merge sends back any shortcut. Anything waiting on your decision (a product question, a plan to approve, an experiment to adopt, a rule to add or retire) is always asked as a question with options, never only listed in a report. Side sessions always start from local main (a hook adds `source_branch: main` when the call leaves it out). Finished branches are reviewed and merged into local main right away, with only fast checks (their own tests, or the `Light:` line). The full merge suite runs once at a checkpoint over all merges collected since the last one: when the board goes idle, after 6 merges, before a high-risk merge or a push; a merge that breaks it is reverted and its note goes back to the queue, and nothing is pushed until a checkpoint passes. Notes that belong together (same area or files, a blockedBy chain) can run as one session, up to 3, one commit and one report per note. Each note also gets a risk level: low (text, an image swapped in place, docs, a data value no code branches on, in files nothing else references) never needs the suite; normal waits for the next checkpoint; high merges alone with the full suite. Side sessions keep their task list current: a hook reminds them when several tool calls pass without a step change. Pushing main after each passing checkpoint is asked once and saved in `.claude/kotar.md` (`Push: yes` / `no`). Time per phase (plan, approval, develop, test, review, merge) is logged for each note, written into its Time section, and summed up in the vault's `Time Report.md` with a timeline chart.

How a task goes:
1. **Record**: each item becomes a note (bug or enhancement) on the board.
2. **Plan**: before anything starts, kotar looks for similar finished work (done notes, git history of the files, your code graph if configured) and writes a scoped plan: files in and out of scope, approach, "done when", risks, size. Big items are split.
3. **Do**: a side session executes the plan in its own worktree; a check every 5 minutes nudges or re-dispatches stuck sessions.
4. **Review**: at merge, `review.mjs` measures time against the size budget and files changed outside the plan; the note gets a **Review** with warnings and suggestions, and repeated problems become proposed rules.

On screen: a live counter, `kotar · 3 waiting · 2 active · 14 done` (plus `· 1 stuck` when needed), and on a `Store: db` board a Dashboard link that opens the board in `kotar serve`. On the desktop app it is a small widget you can drag; elsewhere it is a row above the prompt. Hidden in projects without a board.

## Using it in a project
The first `/kotar` in a project sets up the board:
1. It proposes a default location: `vault/` at the project root (`vault/Board/` if `vault/` is used for something else; the existing folder if the project already has a `Bug Board.md`).
2. Claude asks for your approval; you can name another folder. Nothing is created before you answer.
3. `templates/vault/` is copied to the board folder and `templates/kotar.md` to the project's `.claude/kotar.md` (existing files are never overwritten), then both are committed.
4. You fill the `<...>` placeholders in `.claude/kotar.md` (test command, shared files, checks).

## Code graph (optional)
Set `- Languages: gdscript` under `## Code graph` in `.claude/kotar.md` and the plugin's `code-graph` MCP server answers
who calls what, what a change touches and why a file changed (`graph_find`, `graph_class`, `graph_callers`, `graph_callees`,
`graph_impact`, `graph_history`, `graph_note_add`). Each file gets a note in the notes folder (default `<board>/Kod`);
everything above its `<!-- graph: -->` line is generated, the **Notlar** below it is the repo's own lessons and is kept.
`graph_note_add` writes into the calling session's own checkout (its worktree in a side session), so the line lands on
that branch and main stays clean; reads use the main checkout's graph.
Languages live in `graph/lang/` (one adapter per language): `gdscript` (.gd, .tscn), `python` (.py), `js` (.js .jsx .mjs .ts .tsx); list several, comma separated.

Lessons: at merge, a bug's non-obvious root cause becomes one line in the Notlar of the class that holds it; each
side session's brief gets `graph.mjs lessons <planned files>` (those lines and who uses the files), not whole rules docs.

Rules also retire: every merge looks for lessons whose code is gone (`graph.mjs stale`) or that the change made
untrue, and for check rows that are broken or keep being skipped (`checks.mjs --history`); `/kotar:lessons` prunes
all of them on request. Nothing is removed without your yes, and the commit message keeps the reason.

## Principles (optional)
An area note can hold the subject's laws, theories and hypotheses under `## Principles`, one line each (`law:`,
`theory:`, `hypothesis:`). Planning names which bind a note and follows them; the brief carries them; the report and
the merge check the result against them (a broken law goes back like a failed test, an unexplained deviation from a
theory is a warning); each task adds evidence for or against the hypotheses it tests, and `principles.mjs --status`
proposes promoting or dropping them. A domain law the work rests on but the area lacks is proposed for adding.

## Checks (optional)
Rows under `## Checks` in `.claude/kotar.md` (name, `block` or `warn`, file globs, budget in seconds, command with
`{files}`) run with `skills/kotar/scripts/checks.mjs` on the changed files plus the files that use them (code graph,
one level) — by the side session before it reports and by kotar before merging. Past its budget a check is stopped
and reported `SLOW`. Skipped, timed-out and let-through checks go to `.git/kotar/audit.jsonl`, read only on request.

## The app (`Store: db`)

A local app replaces the Obsidian board (design: `docs/app-plan.md`). Node 22.12+; everything runs with `node --experimental-sqlite --no-warnings`.

- **Store:** one SQLite file, `~/.kotar/kotar.db` (`KOTAR_DB` to move it; keep it out of OneDrive). Every change is an event, so history, the live view and sync all read the same log.
- **`board` MCP** (started by the plugin): tasks, status changes (the flow and "running needs an approved plan" are enforced), plans, step 3 (`startable`), checkpoint and merge rules, questions, UI requests, time, principles, lessons, review facts, and a steered graph search (`kg_open` / `kg_steer` / `kg_close`: the agent keeps, drops and expands; its feedback reweights the graph).
- **Dashboard:** `node --experimental-sqlite --no-warnings app/serve/server.mjs`, then http://localhost:4747: a left sidebar (projects, views, New task, live status), the board (drag to queue / hold, Start; the rest in each card's ⋯ menu), inbox (answer questions, approve plans), task detail in a right-hand panel over the list (edit Guidance; Esc or × closes it), sessions (heartbeats), time (charts: where the time goes, slowest tasks, done per week; tables and the report text below), graph search (a stable layout with a legend), settings. Light and dark follow the system. Live over a WebSocket; the server checks heartbeats, git (waiting merges, checkpoint due) and waiting times on its own.
- **The kotar session follows it:** a new session in a `Store: db` project's main checkout becomes the active kotar session when no other one is live (it starts the daemon first if it is not running and the CLI allows it), and is told so once. kotar's hook then holds the board's lease, long-polls the daemon and wakes the session with one short message per batch of UI requests, answers, session reports and alerts (held while a turn runs). A side session that ends a turn wakes it too, with no step from the model: the hook in the worktree posts `turn_end` and the daemon records an `idle` heartbeat on the task whose `branch` is checked out there (skipped when that turn already reported). A second session on the same board only gets a warning.
- **Move a project over:** `app/store/import.mjs <repo>` (notes, areas, principles, time marks), `app/store/import_graph.mjs <repo>` (files, dependencies, tests, lessons), then `- Store: db` under **Board** in `.claude/kotar.md`. The vault stays as a read-only archive.
- **GitHub Issues as the board (`Store: github`):** the repo's issues are the board, so every machine reads the same one: keys are issue numbers (`#123`), labels carry kind, status, priority, size, risk, area and plan approval, the body has the sections plus a hidden block with every other field; subtasks are sub-issues, blockers are issue dependencies. Writes go through the board MCP and are pushed with the user's own `gh` login (no token kept); the daemon pulls every 60 s, and edits or comments on GitHub wake the session. `/kotar:sync` moves a db board there (`app/github/migrate.mjs`) and adds issue templates (Bug, Enhancement, Experiment) to the repo, so an issue opened on github.com comes in as a task of that kind. Spec: `docs/github-store.md`.
- **Other machines:** `app/sync.mjs <project> --push` (or the dashboard's Sync, or `hourly`) shares the board through `refs/kotar/state` only: no branch, index or worktree sees it. Or serve it: `server.mjs --lan` listens on the network (ngrok in front for remote), and other machines add `http://<host>:4747/mcp` with the token from `~/.kotar/token`; set `KOTAR_SERVER` / `KOTAR_TOKEN` for their kotar hook.

## Install (once, global)
```powershell
claude plugin marketplace add edaabahar/kotar
claude plugin install kotar@kotar
```

## Develop
- Change the code, then run `claude plugin marketplace update kotar` and `claude plugin update kotar@kotar`, and open a new session.
- To try it without installing: `claude --plugin-dir <path-to-your-clone>`.
- List script test: `node skills/kotar/scripts/board_lists.test.mjs`.
- Review script test: `node skills/kotar/scripts/review.test.mjs`.
- Graph tests: `node graph/graph.test.mjs`, `node graph/lang.test.mjs`.
- Cleanup script test: `node skills/cleanup/scripts/worktrees.test.mjs`.
- Checks test: `node skills/kotar/scripts/checks.test.mjs`.
- Principles test: `node skills/kotar/scripts/principles.test.mjs`.
- Counter test: `node --experimental-strip-types hooks/count.test.mjs`.
- App tests: `node --experimental-sqlite --no-warnings <file>` for each `app/**/*.test.mjs`.
- Bump `version` in `.claude-plugin/plugin.json` for every release.
