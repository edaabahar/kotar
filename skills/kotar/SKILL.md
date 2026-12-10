---
name: kotar
description: Project work board - take what the user reports (bugs, improvements, or a mix), sort each item into a bug, an enhancement or an experiment yourself, record it as an Obsidian note, build it in side sessions (parallel worktrees where they cannot conflict) and merge into local main. Use for "/kotar <what to do>", for "/kotar" alone, and for "check the board" to re-read the board and move it forward.
---

# Kotar board

The user tells you what is wrong or what they want; they steer from Obsidian. They do not sort, manage sessions
or merge; you do. All state lives in the notes, never in your memory or this conversation, so any session can run this.

## Project config (read first)

Everything project-specific lives in the project's `.claude/kotar.md`. Read it before anything else.
Its sections fill in the gaps marked *(config)* below:

- **Board**: board folder, Obsidian vault root, how board changes are committed, whether the list script runs, and
  `Push` (`ask`, `yes` or `no`): whether main is pushed to `origin` after each suite checkpoint (step 5), and
  `Store` (`vault`, the default, `db`, or `github`): where the board lives (**Store: db** and **Store: github**
  below), and `Sessions` (a number, optional): the most side sessions that run at once (step 3). Every session runs
  its own tests on the same machine, so too many make all of them slower; without the line there is no cap.
- **Brief**: extra steps every side session's brief must contain (setup, rules files, tests, lint, screenshots).
- **Merge**: the full suite, run on main at a checkpoint over the merges collected since the last one (step 5),
  and what to do when it fails. An optional `Light:` line names fast checks (a build, lint or parse check) run right
  after each merge; without one, a merge runs only its note's *Run* lines on main.
- **Known stalls**: known stalls (sign → fix), used by step 0b.
- **Enhancement checks**: the five checks and their reference files, plus extra warning-only checks.
- **Code graph** (optional): `Languages` turns on kotar's built-in graph (the `code-graph` MCP tools; per-file notes
  rebuilt with `/kotar:index`); otherwise a tool or command for callers and dependents of files (used only when planning, step 2b).
  The per-file notes' **Notlar** are the repo's own lessons; kotar itself holds none.
- **Resources** (optional): machine resources only one session can use at a time (a tool or editor, a device, a
  port, a GPU, a shared server), with an optional command that tells whether one is free; notes name them in `needs`.
- **Models** (optional): which model plans, builds and reviews. Defaults: `Planner: opus`, `Build: S sonnet, M opus,
  L opus`, `Review: opus`, `Hard: fable`. A note's `model:` overrides the build model for that note.
  **Hard** (the most capable and costly model) plans or reviews a note only when it is really needed, never by default:
  - plan: `size: L` that cannot be split; a change to an architecture, schema, save format or shared code with many
    dependents (graph CLI `impact` lists more than ~15 files); a replan after a `Deviation` report, or after a merge sent
    the work back for a shortcut or a plan miss; or the user asks for it in **Guidance**;
  - review: the plan was made by **Hard**; the note's `retries` is 1 or more; or the diff is over ~400 lines or touches
    the shared files of the conflict rule.
  Name each use in the report with its reason, one line.
- **Checks** (optional): micro checks, one table row each: name, mode (`block` stops the merge, `warn` only
  reports; the user picks), file globs, time budget in seconds, command (`{files}` = the matching files). They run
  only on the changed files and the files that use them (`scripts/checks.mjs`).

The graph CLI is `node <this skill's directory>/../../graph/graph.mjs` (called *graph CLI* below).

If `.claude/kotar.md` is missing, this is the first run in this project: do **First run** below before anything else.

## First run (no `.claude/kotar.md` yet)

The board always lives inside the project, in the main checkout (never a worktree path; use
`git rev-parse --path-format=absolute --git-common-dir` and its parent folder to find the main checkout).

1. Pick the default location: `vault/` at the main checkout's root. If `vault/` already exists and is not a
   board (no `Bug Board.md`), default to `vault/Board/` instead, with `vault/` as the Obsidian vault root.
   If a board already exists somewhere in the project (a `Bug Board.md` anywhere), default to that folder.
2. Ask the user once with `AskUserQuestion`, before writing anything: "Set up the board in `<path>` for this project?" with the default as the first, recommended option and "Another folder" as the
   second (the user types the folder). Nothing is created until they answer; a "no" stops the run.
3. Create the board from this plugin's `templates/` folder (`../../templates/` from this skill's directory).
   Never overwrite a file that already exists:
   - `templates/vault/*` → the chosen board folder (`Bug Board.md`, `Enhancement Board.md`, `Experiment Board.md`, `Areas/Genel.md`,
     empty `Bugs/`, `Enhancements/` and `Experiments/`; skip the `.gitkeep` files);
   - `templates/kotar.md` → `.claude/kotar.md`, with **Board** set to the chosen board folder and vault root.
     Fill **Brief** and **Merge** from what the repo shows (CLAUDE.md / AGENTS.md, package scripts, test and
     lint configs); where unsure, leave the `<...>` placeholder.
4. Commit both: `git add .claude/kotar.md <board folder> && git commit -m "Board: set up" -- .claude/kotar.md <board folder>`.
   With `Store: db` (the template's default) also register the project in the app: `node --experimental-sqlite --no-warnings <this skill's directory>/../../app/store/import.mjs "<main checkout>"`
   (the board folder stays for free-form docs; tasks live in the app), and when the repo has a **Code graph**,
   `node --experimental-sqlite --no-warnings <this skill's directory>/../../app/store/import_graph.mjs "<main checkout>"`.
5. Tell the user, briefly: where the board is (with `Store: db`: the dashboard, `node --experimental-sqlite --no-warnings <this skill's directory>/../../app/serve/server.mjs` then
   http://localhost:4747; otherwise the vault root in Obsidian), which placeholders in
   `.claude/kotar.md` and in `Bug Board.md` ("Shared files") they should fill. Then continue with the
   request as normal.

## Board basics

Notes are written in English. There is no Obsidian MCP: read and write the markdown files directly.
The board's own `Bug Board.md` / `Enhancement Board.md` / `Experiment Board.md` rules win over this file if they differ.
List script *(config: Board)*: when enabled, whenever you create a note or change its `status`, run
`node <this skill's directory>/scripts/board_lists.mjs "<board folder>" "<vault root>"`: it rebuilds the
open/done lists in the board notes and the `Board.canvas` overview. Never edit those lists or the canvas by hand.
Only the main checkout edits the board; side sessions never touch it. After each board change, commit only
the board from the main checkout *(config: Board, message style)*, so unrelated work is never swept in.

## Store: github (the repo's issues)

`Store: github` (with an optional `GitHub: owner/repo`; default: `origin`) keeps the board as the repo's GitHub
issues; everything in **Store: db** below still applies, through the same `board` MCP tools, with these differences:
- **Keys are issue numbers:** `task_create` makes the issue first and returns `#123` (it needs the network); a
  subtask is its own `#N` and a sub-issue of its parent. Old keys stay as aliases. Commits and branches name `#123`.
- Every task write is pushed to GitHub right after it (a failure says so in the tool's result and the daemon
  retries it). Never write issues, labels or comments with a GitHub MCP or `gh` directly: the rules live in kotar.
- Edits, closes and comments on GitHub come back on the next pull (every 60 s, and before `board`, `task_get`,
  `startable`) and wake the session like a dashboard edit; a comment lands in **Guidance**.
- Moving a board there, and its status: `/kotar:sync`.

## Store: db (the kotar app)

`Store: db` in **Board** *(config)* moves the board from the vault into the kotar app's database, read and written
through the `board` MCP tools (`mcp__plugin_kotar_board__*`). Every rule in this file still holds; only where things
are read and written changes:
- **Switching:** `node --experimental-sqlite --no-warnings <this skill's directory>/../../app/store/import.mjs "<repo root>"`
  imports the vault (notes, areas, principles, time marks; a note past `new` with a Plan counts as approved). Then set
  `Store: db`. The vault stays as a read-only archive; re-run the import only while the store is still `vault`.
- **Read:** `board`, `task_get` instead of note files. No list script, no board commit.
- **Record:** `task_create` (the template's sections as `sections`, plus `files`, `blockedBy`); fields and
  **Guidance**: `task_update` with the `ver` you read (a stale write is refused: read again).
- **Status:** only `task_transition`; it refuses a step the flow forbids and `running` without an approved plan, and it
  marks the time phase.
- **Plan (2b):** `plan_set` (plan, tests, short, size, risk, files, needs, exclusive, model); **approve (2c):**
  `plan_approve` (`auto: true` in auto mode).
- **Step 3:** `startable` says which can start and why each other one waits; act on it as it is.
- **Decisions:** ask with `AskUserQuestion` as always, and also `question_ask` so the app's Inbox shows it; an answer
  from either place is recorded with `question_answer` and acted on. `inbox` lists what waits on the user.
- **App requests:** at step 1 and on each watch, `intents_pull`; carry each out (start, hold, queue, answer,
  checkpoint, push) through the steps of this file and close it with `intent_ack` (`done: false` with a note when a
  rule refuses it). `report` carries the user's own words (`args.text`) from the dashboard's New task popup: treat it
  as `/kotar <text>`, sort and title each item yourself and record it with `task_create`; ask only what the text
  leaves open. With `args.queue: true` also plan it, `plan_approve` (`auto: true`) and move it to `queued`; without
  it, leave it `new`.
- **Time, principles, review, lessons:** `time_mark`, `time_now`, `time_show`, `time_report` replace `timelog.mjs`;
  `principles` replaces `principles.mjs`; `review_facts` replaces `review.mjs`; `lessons` (a brief's lessons, users
  and tests of its files) works once the code graph is imported (`app/store/import_graph.mjs`, re-run after
  `/kotar:index`). Step 5's checkpoint: `checkpoint_due`; what a merge runs by risk: `merge_plan`.
- **The dashboard and the wake:** `kotar serve` (`app/serve/server.mjs`, http://localhost:4747) shows the board live
  and takes the user's start, hold, queue, approve and answer clicks. A new main-checkout session becomes the active kotar session by itself when no other one is live (kotar's hook
  tells it so once); while it runs, that session holds the board's lease. If the hook says another session manages
  the board, change nothing and tell the user once.
- **Watch in your own turn (`board_wait`):** the app lets only a turn the user started start sessions; a turn opened by
  kotar's wake or another session's message cannot. So the kotar session does not end its turn while any task is
  new, queued, running or merge-pending: it calls `board_wait` (`since` = the last `seq` it got, `timeout: 300`) and
  handles what comes back in the same turn (`intents_pull`, `inbox`, a ready task started at once through step 3),
  then waits again. An empty result is the 5-minute check of step 0b (no `CronCreate` in db mode). The wait returns
  within 5 minutes at most, and each result's `waiting` lists every task in work with its session's last heartbeat:
  after an empty result, tell the user in one short line what it waits on (e.g. `#439 working 3 min ago, #450
  silent 18 min`), so the watch never looks stuck; a task silent past 15 minutes gets step 0b's nudge. It ends the turn
  when none of those statuses is left, or when the user says stop, and says so.
- **A `kotar: N events ...` wake** comes only when no turn runs. Handle it (`intents_pull`, `inbox`), but it cannot
  start sessions: for each task that could start, propose a card (`start_session`, `own_initiative`) and tell the
  user once that one message from them (e.g. "devam") starts them all and resumes the watch. **Sync:** `Sync: manual | hourly | off` in the app's settings; `app/sync.mjs <project>
  --push` shares the board through `refs/kotar/state` only (never main or a worktree).
- **Side sessions:** the brief gives the task key and tells them to call `session_heartbeat` (working, testing,
  waiting, reporting) and `time_mark` for their own phases; they never change a status.
  Each side-session turn's end also wakes `board_wait` by itself (kotar's hook posts an `idle` heartbeat for the task
  whose `branch` the worktree has checked out, unless that turn already sent `reporting` or `waiting`), so set `branch`
  when dispatching.
- **Prior art (2b, review, a failing suite):** `kg_open` with the symptom or file, `kg_steer` along `touches`,
  `touches<`, `in_area`, `blocked_by<`, `evidence_for`, then `kg_close` naming what was useful (it teaches the graph).

**Principles.** Each area note may hold the subject's laws, theories and hypotheses under `## Principles`
(`## İlkeler`; keys `law`/`yasa`, `theory`/`teori`, `hypothesis`/`hipotez`), one line each. A **law** must hold: work
that breaks one goes back like a failed test. A **theory** explains and predicts: plans follow it, and a deviation needs
a reason. A **hypothesis** is believed but unproven: every task that touches it adds evidence (`for:` / `against:`
note ids). `node <this skill's directory>/scripts/principles.mjs "<areas folder>" <area>` prints an area's principles
(the areas folder is `Areas/` in the board, or the board's own, e.g. `Alanlar/`); `--status` lists every hypothesis
with its evidence and whether to promote or drop it. They belong to the repo, like lessons; kotar holds none.

**Decisions are asked, never only reported.** Everything that waits on the user's decision is put to them with
`AskUserQuestion`, never left as a line in a report, a note or **Guidance** alone. That covers every place below that
says ask, propose, tell the user or "only on the user's yes": a product or design question (from a note or a
session's report), a plan to approve (auto mode off), a `stuck` note that needs their call, an experiment to adopt,
a principle, lesson, rule or **Checks** row to add, change or retire, a sorting doubt, and uncommitted work on main.
- One call, up to 4 questions, each standing on its own: the note id and title, the choice in one line, 2-4 short
  options with the recommended one first ("(Recommended)") and one line on what each does. More than 4: ask the most
  blocking first, the rest in the next call.
- Ask at the end of the turn, after everything else is started, merged and written: a waiting question stops this
  session, so the board must keep moving without it. When board sessions are still running and the turn was woken by
  the watch or a session (not by the user), keep the questions (write each into its note's **Guidance** as
  `Question: ...`) and ask them all on the user's next message or as soon as nothing is running.
- Write the answer into the note's **Guidance** (`Answer: ...`, with the date) and act on it in the same turn.

Argument: free text with one or more items. Empty argument means skip step 2.
Invoking `/kotar` is the user's standing approval to start side sessions for these items, to merge their
branches into local `main` and to commit the board. Pushing follows `Push` in **Board** *(config)*: `yes` pushes main
after each suite checkpoint that passes (step 5), `no` never pushes, and `ask` (or no line) asks the user once, the
first time a checkpoint passes: "Push main to origin after every passing checkpoint from now on?" with "Yes, always" and "No, never". Write the answer into
`.claude/kotar.md` as `Push: yes` or `Push: no`, commit it with the board, and never ask again; the user changes it
there. Side sessions never push.

## The five checks (enhancements)

The five checks are the project's own (**Enhancement checks** *(config)*). Every enhancement is judged on
all five, before building (plan) and after (result). If that section is empty, use these defaults and say so:

1. **UX**: nothing pops in or jumps; house components before new ones; the user never repeats work to get a result.
2. **Method / code**: fits the existing structure; few general functions, no case-by-case patches.
3. **Visual consistency**: colours, type, buttons from the project's theme and the neighbouring screen.
4. **Correctness of output**: what is drawn, played or produced is checked on real data.
5. **Performance and cost**: no per-frame or per-request work that can be event-driven; name any cost.

Extra checks (they do not block the build; they make you warn the user):

- **Rule gap**: did evaluating or building this need a decision no rule covers, or did the same kind of fix
  repeat? Propose the rule text and where it belongs. Add it only after the user says yes. Sessions report rule
  gaps they hit; you collect them at merge.
- Any extra check the config lists.

## 0. Auto mode (ask once per session)

The first time `/kotar` runs in a session, ask the user one question before anything else (after **First run**
if that ran): "Should I run the board automatically?"

- **Yes:** auto mode is on for the rest of the session. You approve every plan yourself (step 2c) and start every
  task that step 3 allows as soon as it is
  unblocked, in parallel whenever the files do not overlap (a shared `area` alone does not block), merge each
  finished branch (step 5) and start what it unblocks, without asking or waiting for the user to click a card.
  When the app refuses a start (a turn woken by another session or a background task), propose the card and
  start it on the user's next message, whatever that message says.
- **No:** the user approves each plan (step 2c); propose each startable task as a card and wait for the user.
- Either way, a task that needs the user's input (a design question in **Guidance**, `stuck` on a
  decision, an MCP or key) is not started or guessed: leave it, keep going with everything else, and list
  what waits on the user at the end of the report.

## 0b. Watch running sessions (every 5 minutes)

While any board session runs, the orchestrating session checks them every 5 minutes (a recurring `CronCreate`
job, started with the first dispatch and deleted when nothing runs), not only when a session reports:

- `list_sessions` (`linked: true`) for each `running` note's `session` (`here`: your own, step 4), plus `git log main..refs/heads/<branch>`
  and `git -C <worktree> status --short` for new work.
- **Stuck** means any of: the session is not running and its last report says it waits on a background run, with no
  new commit or file change for 10 minutes; it is running but its last activity is older than 15 minutes; a test run
  hit its timeout twice; it asks a question nobody answered; or it is **over its test budget**: `timelog.mjs now`
  shows its `test` phase (all its test time so far, `timelog.mjs show <ID>`) past the note's *Budget*, or it says it
  waits on its own background test run for longer than the budget left. A test run is not progress: "the tests are
  still running" is never a reason to wait.
- A session over its test budget gets no question: `SendMessage` it at once to kill its own test processes, commit
  what passes and send its final report with what was not run; its work goes to step 5, where **Merge** runs the
  rest on main. Count it as a nudge.
- Any other stuck session gets one `SendMessage` asking where it stands and telling it to finish the step (rerun the test
  narrower, commit what passes, report). Still stuck at the next check: read its transcript (`list_events`), then
  re-dispatch with the context, or set the note `stuck` with the reason and tell the user.
- Finished but unmerged work found this way goes to step 5 at once. Report changes only; a quiet check says nothing.
- A session that waits long: look at what it does (its processes and how long they run, the worktree's new files)
  and match it to **Known stalls** *(config)* and the general ones below; send that fix in the one
  `SendMessage` instead of a plain "where do you stand". A new cause found this way gets a row in the project's
  `.claude/kotar.md` in the same change.
- Every nudge you send adds 1 to the note's `nudges`; the review (step 5) reads it.

General stalls (any project):

| Sign | Cause | Fix to send |
|---|---|---|
| rebase conflicts at merge | worktree cut from stale `origin/main` | the brief's first step (`git reset --hard refs/heads/main`); a worktree with work already: rebase on `refs/heads/main` |
| session waits on its own long test run (background chunks, reruns, timeouts) | the test scope grew past the plan's *Budget* | kill its test processes, commit what passes, report what was not run; the suite checkpoint runs the rest on main |
| one test fails in a full run, passes alone | a known order-dependent or timing flake | rerun it alone; when it passes, report it as the flake instead of debugging it |
| session idle, last message a question | it waits on an answer or a permission | answer a factual question with `SendMessage`; a product question goes to **Guidance** and the user |
| session waits for a tool, device, port or server to be free | another session holds a machine resource | add it to both notes' `needs` (and to **Resources** *(config)* if new); the note with the older `waiting` (else the earlier `started`) keeps it, tell the other session to commit and stop, and set that note `queued` |

## 1. Sync with the board (always first)

- Read the board notes and the frontmatter and **Guidance** section of every note in `Bugs/`, `Experiments/` and
  `Enhancements/`. Apply what the user wrote there: changed `priority`, added `blockedBy` entries, instructions.
- For each `running` note, look up its `session` with `list_sessions` (`include_archived: true`) and its branch with `git log main..refs/heads/<branch>`:
  - session still running: leave it.
  - session idle with commits reporting finished work: go to step 5 for it (an experiment: step 5a).
  - session idle, nothing to show, or gone: read its last report if there is one; set `stuck` with the reason, or re-dispatch if the cause is clearly transient.
- Finish `merge-pending` notes (step 5), and run the suite checkpoint (step 5) when it is due.
- **Clean up** finished worktrees with `node <this skill's directory>/../cleanup/scripts/worktrees.mjs` from the main
  checkout (`list`, then `remove <paths...>`; the rules are in `/kotar:cleanup`): a worktree whose note is `done` goes
  (`--unmerged --wip`: its branch and any leftover change are kept as commits), and so does one whose branch is merged
  into main while its note is not `running`, `queued` or `merge-pending` and its session is not running (a fresh
  worktree has no commits yet, so it looks merged). Archive each removed worktree's session (`archive_session`). What
  the script skips or leaves behind goes in **Warnings**.

## 2. Sort and record each item

Split the argument into distinct items (one message may hold several). For each, decide its kind yourself:

- **Bug**: something that exists does not work as it should (wrong result, crash, broken layout, regression).
- **Enhancement**: something new, or a change to behaviour that works as built (a feature, a better flow, a new look).
- **Experiment**: a trial whose outcome is unknown ("try X", "would Y work", "compare A and B", testing a
  hypothesis). Its result is a measured answer; its code reaches main only if the user adopts it. It never blocks
  bugs or enhancements, and its session resolves every conflict with main itself (accepted up front).

Do a short locate pass first (a few Grep/Glob or code-graph calls, no deep debugging, no fixing here); it often
settles the kind (the code clearly means to do X and does not → bug). When it is still unclear, or the item
could be either and the choice changes the work (a fix of the current behaviour vs. a redesign), ask the user
in one `AskUserQuestion` for all unclear items together, each with a short reason for both readings.
Record the clear items meanwhile. Never guess on an unclear one.

One note per distinct item. Before creating one, check that no open note (in any folder) already covers it;
if one does, add the new detail to that note instead. Pick the area from `Areas/*.md` (each lists its `Paths`)
and fill **Files** from the locate pass. `blockedBy` holds wikilinks (`"[[BUG-003 short-title]]"`) to other
notes; a bug's or enhancement's `blockedBy` never names an experiment. Link related notes in the body too, so the graph shows them. Run the list script after creating notes.

**Bug** → `Bugs/BUG-NNN short-title.md`, NNN = highest existing BUG number + 1, zero padded:

```markdown
---
status: new
priority: medium
area: General
size:
branch:
session:
started:
nudges: 0
retries: 0
blockedBy: []
needs: []
exclusive: false
waiting:
approved:
model:
risk:
group: []
---
# BUG-NNN Short title

Area: [[General]] · Board: [[Bug Board]]

## Symptom
The user's report, in their words. A screenshot they gave: save it next to the note and embed it (`![[BUG-NNN.png]]`).

## Files

## Plan

## Tests
- Run:
- New:
- Budget:
- Results:

## Guidance

## Result

## Time
```

**Enhancement** → `Enhancements/ENH-NNN short-title.md`, NNN = highest existing ENH number + 1. Evaluate it on
the five checks (read the reference files) and fill **Evaluation**: per check, what it touches, `ok` / what
the build must do; short. If a check needs the user (a design choice, a product decision, assets or keys only
they can give), write the question in **Guidance**, set `status: stuck` with the reason, and tell the user.

```markdown
---
status: new
priority: medium
area: General
size:
branch:
session:
started:
nudges: 0
retries: 0
blockedBy: []
needs: []
exclusive: false
waiting:
approved:
model:
risk:
group: []
---
# ENH-NNN Short title

Area: [[General]] · Board: [[Enhancement Board]]

## Request
The user's request, in their words (screenshots embedded).

## Evaluation
1. <check 1>:
2. <check 2>:
3. <check 3>:
4. <check 4>:
5. <check 5>:
- <extra checks>:
- Rule gap:

## Files

## Plan

## Tests
- Run:
- New:
- Budget:
- Results:

## Guidance

## Result

## Time
```

**Experiment** → `Experiments/EXP-NNN short-title.md`, NNN = highest existing EXP number + 1. Fill **Question**
and **Measure** before it can be planned: what is tried, and what result counts as yes, no or inconclusive (a number,
a screenshot comparison, a test). When it tests an area hypothesis, name it; the result is evidence for or against.

```markdown
---
status: new
priority: low
area: General
size:
branch:
session:
started:
nudges: 0
retries: 0
blockedBy: []
needs: []
exclusive: false
waiting:
approved:
model:
risk:
group: []
---
# EXP-NNN Short title

Area: [[General]] · Board: [[Experiment Board]]

## Question
The user's idea, in their words, and the hypothesis it tests (if any).

## Measure
- Yes when:
- No when:

## Files

## Plan

## Tests
- Run:
- New:
- Budget:
- Results:

## Guidance

## Time

## Result
Outcome: supported / contradicted / inconclusive. Adopt: yes (merged) / as an enhancement / no (branch kept).
```

If you later find a note was sorted wrong (a "bug" turns out to be a missing feature, a trial is really a planned
change, or the other way), move it to the other folder under the next free number of that kind, keep a link from the old name in **Result**, and say so in the report.

## 2b. Plan each note (before it can start)

A note is not startable until it has an approved **Plan**. The plan is made here, once; the side session executes
it and does not re-plan. The **Planner** model *(config: Models)* makes it: start one `Agent` subagent per note with
`model` set to it (default `opus`; **Hard** only on the triggers of **Models**), give it the note's path, the board and areas folders and this step (items 1-4),
and have it return the **Plan**, **Files** and **Tests** text, the flags and the short plan of step 2c; you write
them into the note. Notes plan in parallel (several `Agent` calls in one message). The planner reads, it never
edits. When the Agent tool or that model is not available, plan yourself and say so in the report.
Mark the start: `node <this skill's directory>/scripts/timelog.mjs` log <ID> plan. Spend a few minutes, not an investigation:

1. **Prior art.** Look for similar work already done, cheapest source first:
   - the `done` notes: same `area`, or a **Files** entry in common; read their **Result** and **Review**;
   - git history of the likely files: `git log --oneline -n 8 -- <files>`, and for a keyword
     `git log --oneline -i --grep=<word> -n 8`; open at most the two most relevant commits with `git show --stat`;
   - when **Code graph** *(config)* names a tool, use it here (and only here) for the callers and dependents of the
     likely files. Without one, a few Grep calls will do. The side session is not told to walk the graph.
2. **Write the plan** in **Plan** and **Files**:
   - *Intent*: one line, what the user wants to see or be able to do when this is done (the outcome behind their
     words, not their words again). Then *Right way*: how this repo wants it done, the layer or pattern it belongs to,
     the house component, theme or config it must use, by path. Then *Shortcuts ruled out*: the easy ways out this
     task invites, by name (a special case for one input, a hardcoded value instead of the theme or config, a fix in
     the caller instead of the root cause, a copy instead of reuse, a loosened or skipped test or check, a swallowed
     error, a stub or TODO left behind, a mock where real data is to be checked);
   - *Scope*: the files to change (exact paths, or a folder), and what is explicitly **out** of scope;
   - *Approach*: 3-5 lines; reuse of existing code or earlier commits named by path or hash; no new abstraction
     unless prior art shows one is needed;
   - *Done when*: checks a person or a test can confirm (a bug: the symptom is gone plus a regression test where the
     logic allows; an enhancement: the five checks hold; an experiment: the **Measure** is taken and reported);
   - **Tests** (the test strategy, decided here, not by the session):
     - *Run*: the existing tests that cover the change, with the command for each, narrowest first. Find them from
       the graph CLI `impact <file>` (its `tests` line), the area note's `## Tests`, and test files named after the
       changed ones. Add the scope and why: these tests only (one place) or the area's suite (shared code in the area).
       Never a full or folder-wide run in a session: the suite checkpoint runs **Merge** *(config)* once, on main; say "the checkpoint runs the rest";
     - *New*: each test to write, with its file path and the one thing it asserts (a bug: a test that reproduces the
       symptom and fails before the fix; an enhancement: the new logic and its edge cases; an experiment: the
       **Measure**, when a test can take it). Or `none: <why>` (visual only, config, docs, no logic a test can reach);
       the "Done when" names these tests;
     - *Budget*: the most seconds the session may spend running tests, all runs together: `S` 120, `M` 300, `L` 600.
       Raise it only from measured time (the note's area in `Time Report.md` shows its tests need more: that time plus
       half, said in the plan). Pick *Run* lines that fit it;
   - *Risks*: shared files, data or saves that could break, callers of shared code;
   - flags: `needs` lists the machine resources the work uses that only one session can use at a time (the names in
     **Resources** *(config)*: a tool or editor, a device, a port, a GPU, a shared server or database);
     `exclusive: true` when it must run alone (a heavy build, a full test run or a benchmark other work would slow or
     disturb, or the user says so);
   - `risk`: how much of the project the change can break, which decides how much of the suite the merge runs:
     - `low`: a content-only change that cannot break anything on its own: text, strings or translations, an image,
       sound or other asset swapped in place (same name, format and size class), docs, comments, a value in data or
       config that no code branches on. Its files have no dependents beyond the one place that shows them (graph CLI
       `impact <file>`, or a Grep for the file name or key: at most 2 references) and none is a shared file of the
       conflict rule. No logic, no new file other code must find, no rename, no schema or save-format change;
     - `high`: a schema, save format, build or engine setting, a shared file of the conflict rule, or a file with many
       dependents (more than ~15 in `impact`);
     - `normal`: everything else. When unsure between two, take the higher;
     An `L` is split into several notes chained with `blockedBy`, each `S` or `M`, unless it cannot be split (say why).
3. **Principles.** Run `principles.mjs` for the note's area. The *Approach* must keep every law and follow the
   theories that apply; name them in the plan (one line: which ones bind this work). A deviation from a theory is
   written into the plan with its reason, never left for the session to discover. If the work tests a hypothesis,
   say which and what result would count as evidence for or against. If the work rests on a law or theory of the
   subject that the area does not record yet (a domain rule such as a projection or perspective law, colour theory,
   a UX law, an engine guarantee, a physical or statistical law), name it in the plan and propose adding it to the
   area note; add it only on the user's yes.
4. If prior art shows the item is already done or nearly so, say so in **Plan** and tell the user instead of building it again.

## 2c. Approve the plan

Each plan comes with a short version, at most 15 lines, no prose, no reasons unless a line deviates from the note:

```
Intent: <one line: what the user gets>
Will do:
- <action, one short line each>
Will change:
- `<path>`: <what changes>
Not touching: <paths or behaviour kept as is>
Tests: run <...>; new <...>; budget <s>; risk <low|normal|high>
Follows: <the pattern, house component or principle it reuses>
```

- **Auto mode on:** approve it yourself: check it against the note (the request is met, nothing outside **Files**,
  no ruled-out shortcut, tests and budget set) and send it back to the planner once if not. Write `approved:
  <time> (auto)` and go on; the user is not asked.
- **Auto mode off:** put the short plans to the user with `AskUserQuestion` (up to 4 notes per call, one question
  each: the short plan as the question, options "Approve" and "Change"; their own text arrives as Other). Write
  `approved: <time>` on Approve; on a change, revise the plan with the planner and ask again.

Mark `node <this skill's directory>/scripts/timelog.mjs` log <ID> approval when the short plan is ready.

## 3. Decide what can start

Go through `new` and `queued` notes in all folders, highest `priority` first; at equal `priority` bugs before
enhancements before experiments, then lowest number. A bug or enhancement can start only if all hold:

- it has a **Plan** (step 2b) and `approved` is set (step 2c);
- every note in `blockedBy` is `done`;
- no `running` bug or enhancement has the same `area`;
- it shares no file in **Files** with a `running` bug or enhancement. Treat the shared files listed in `Bug Board.md`
  ("Conflict rule") as shared across areas, and assume them whenever the work likely touches what they hold
  (enhancements usually do: text, styles, settings, an API or a schema). `docs/*` and board overlap never blocks;
- every resource in its `needs` is free: no `running` note needs it, and no note with an older `waiting` that needs
  it is otherwise ready to start (it would jump the queue);
- no `running` note is `exclusive`, and no `exclusive` note with an older `waiting` is otherwise ready;
- fewer side sessions run than **Sessions** *(config)*, counting experiments and the ones started in this pass (a
  group is one session). A note done here (step 4, **Done here**) takes no slot.

Otherwise set `status: queued` (mark `node <this skill's directory>/scripts/timelog.mjs` log <ID> queued) and add the blocking note to `blockedBy` (a resource or an `exclusive` note blocks
without a `blockedBy` entry). Running experiments never count here, except in the **Sessions** cap: nothing else waits for an experiment. An experiment
needs only an approved **Plan**, its `blockedBy` done and a free **Sessions** slot; it starts even in the same area or files as running work, because its
conflicts are its own to resolve.

**Group notes that belong together.** Notes that would otherwise wait on each other only because they share an
`area` or **Files** (or form a `blockedBy` chain), and that are worked on together more easily than apart (the same
screen, the same module, one fix that touches both), run as **one session**: at most 3 notes, bugs and enhancements
only (no experiment), none `exclusive`, sizes together at most `L`, every one planned and approved. Write the other
notes' wikilinks into each note's `group`. The group starts when its first note can start and the others are blocked
only by each other; it is dispatched once (step 4) and merged once (step 5). Do not group just to fill a session:
unrelated notes run in parallel sessions instead.

**Waiting order.** When a note is ready except for a resource or an `exclusive` note, write the current time into its
`waiting` once and keep it until it starts. For a resource, the oldest `waiting` goes first whatever the `priority`
(`priority` orders only notes that wait for nothing); the user can change that in **Guidance**. An `exclusive` note
that is the oldest ready one stops new dispatches: let the running notes finish (drain, experiments included), then
run it alone; start the others again after it merges. An experiment never takes a resource from real work: it
starts with `needs` only when no bug or enhancement needs that resource (running or waiting); when one comes to
need a resource a running experiment holds, tell the experiment's session to commit and release it. An `exclusive`
experiment waits until nothing else is running or waiting.

Before dispatching, check `git status` on main. Worktrees branch from HEAD, so uncommitted work would be missing
from them. Ignore the board (commit it yourself). If main is dirty with anything else other than a merge you are
finishing, leave the notes `queued` and tell the user what is uncommitted; do not commit their work.

## 4. Dispatch

**Done here, no session.** A note whose plan has `risk: low`, one file in **Files**, *New* `none` in **Tests**, no
`group` and no `needs` is not dispatched: a session, a worktree and a merge cost more than the change. When step 3
lets it start, the orchestrating session does it on main (clean, as step 3 checks): set `running` with `session:
here`, mark `log <ID> develop`, make the change, run the note's *Run* lines and the `Light:` line of **Merge**
*(config)*. Then `git diff`: it must touch only that file and hold no logic, rename or new reference. If not, or a
check fails, `git checkout -- <file>`, set the note `normal` and dispatch it as below. Otherwise commit it (the ID
first in the message) and finish it with step 5 item 4 (`suite: not needed`); there is no review subagent and no
merge. Do one at a time, between watches, never while a merge is half done.

Re-read the note's **Guidance** right before starting. Load `mcp__ccd_session__start_session` with ToolSearch if needed, then start one session per note (one per group, step 3): `initiation: "user_asked"`, `context: "fresh"`, `use_worktree: true`,
`source_branch: "main"` (cut from local main, never from `origin/main`; kotar's hook adds it when missing) and `model` from **Models** *(config)*: the note's
`model:`, else the **Build** model for its `size` (default `S` sonnet, `M` and `L` opus). The app accepts only a model
at or below this session's own; when it refuses or ignores one, say so in the report. A group (step 3) gets one
session: the biggest `size`'s model, the notes' **Budget**s added up, and a brief that holds every note's part below,
in `blockedBy` order, with one commit per note (its ID first in the message) and one report line set per note. Set the note (each note of a group) to `status: running`, fill `session` with the `local_…` id and `branch` when known, and `started` with the current time (ISO 8601, `date -u +%FT%TZ`); clear `waiting`.

The brief must stand alone:

- first step: confirm `git rev-parse HEAD` equals `git rev-parse refs/heads/main`; if not, `git reset --hard
  refs/heads/main` (the worktree has no work yet), otherwise the branch starts from an old commit and every merge
  needs a rebase;
- **the plan is approved**: build it as written, without re-planning or asking for approval again. If the code shows
  it cannot hold, stop, commit what is sound and report `Deviation: <what and why>`; never quietly do something else;
- **the right way, not the easy one**: build what the **Intent** asks the way **Right way** names; none of the
  **Shortcuts ruled out** (nor any like them) is taken, even to make a test pass or finish sooner. When the right way
  turns out bigger than the plan, stop, commit what is sound and report it; never swap in a shortcut;
- **time marks**, with `node <this skill's directory>/scripts/timelog.mjs` log <ID> <phase> from the worktree: `log <ID> develop` first; then
  `log <ID> test` before each test run, `log <ID> develop` when going back to fix, and `log <ID> report` before the
  final report. The marks go to the git common dir, never into a commit;
- task list: as its very first tool call, together with the `git rev-parse` check, call `mcp__ccd_turn__update_plan` with the Plan steps
  (`scope: "first_task"`); then keep it current: `{"advance": true}` rides along with the call that starts each next step, and
  before any command that may run longer than a minute, mark the finished steps done. The user watches this list, so it must
  never lag behind the work: one step per kind of work (no step that only says "read" or "reset" when it is done in the
  same few calls as the next), and the step shown as running is always the one being worked on. kotar's hook reminds
  the session after a few tool calls with no plan change;
- the symptom or request, area and any **Guidance** text, and the note's full path (read only);
- the **Plan** and **Files**, copied in full: stay inside the scope, follow the approach, reuse what it names. Do not
  widen the scope and do not go exploring the codebase beyond what the plan needs. If the work cannot be done inside
  the plan, stop, commit what is sound and report why instead of widening it;
- the **Tests** section, copied in full: run every *Run* line and write every *New* test as planned (a bug's new test
  must fail before the fix and pass after; show both). Do not widen the test scope; a planned test that turns out
  impossible or pointless is reported with the reason, not silently dropped. A failure in a *Run* test that also fails
  on `refs/heads/main` is reported as pre-existing, with the output;
- **test budget**: the *Budget* in **Tests** is a hard limit for all test runs together. Run tests in the foreground
  with a timeout of the budget left, never in the background to wait on. Run only the *Run* lines and the new tests:
  no folder-wide or full runs, no merge rehearsal (the suite checkpoint runs those once, on main). A failing test is rerun alone,
  once; a timeout is not rerun bigger or in pieces. When the budget is spent, stop testing: commit what passes and
  report what was not run. Merge catches the rest; an hour of waiting on tests is never worth it;
- bug: find the root cause in this repo's code;
- enhancement: the **Evaluation** and the reference files to read (deviate only with a reason in the report);
- experiment: the **Question** and **Measure**; take the measurement and report it with the evidence (numbers,
  screenshots, test output). Say plainly that conflicts are yours, accepted up front: real work keeps merging into main
  while you run and never waits for you. Before the final report (and whenever told main moved), rebase on
  `refs/heads/main` and resolve every conflict yourself: keep main's behaviour, re-apply the trial on top, rerun the
  measurement if the rebase touched it. Never ask anyone to hold or change main for you;
- grep every caller (or use the code graph) before changing shared code;
- **Lessons** (only with **Code graph** `Languages`): run the graph CLI `lessons <every file in Files>` from the main
  checkout and paste its output into the brief as it is: these traps apply to the files the session will change, and
  "used by" names who must keep working. This replaces reading long rules docs for these files;
- **Principles**: paste `principles.mjs`'s output for the note's area as it is, with the plan's line on which bind
  this work: laws are hard constraints, theories guide the approach (deviate only with a reason in the report), and a
  hypothesis the plan names gets evidence: say whether the result supports or contradicts it;
- **Checks** *(config)*, when there are rows: before the final report, run `node <this skill's directory>/scripts/checks.mjs --note <ID>`
  in the worktree; fix every `FAIL`; list `WARN` and `SLOW` lines in the report (a `SLOW` check was not verified);
- every item in **Brief** *(config)*: project rules files, setup, tests, lint, docs, screenshots;
- the note's `needs`, when set: the session may use those resources; finding any other one busy, it commits and reports
  instead of waiting for it, and for `exclusive` it is told it runs alone;
- commit on the worktree branch; do not merge, push, or edit the board;
- final report, short: the "Done when" items one by one (met / not met), any deviation from the plan and why, root cause (bug) or what changed (enhancement), each **Tests** line (passed / failed / not run and why, counts) and every new test file, build results, the branch name,
  what only a person can verify; for an enhancement also the five checks redone on the result (one line each) and the extra checks;
  the principles that bind it, one line each: law kept / broken, theory followed / deviated (why), hypothesis
  supported / contradicted / not tested (with the measurement).

If a report asks a product question, put it in the note's **Guidance** and tell the user; answer factual ones yourself with `SendMessage`.

## 5a. Close an experiment (when its session reports)

An experiment does not go through step 5 by default. Read the report and the diff, check the **Measure** was really
taken (a report is not proof), then write **Result**: the outcome (`supported`, `contradicted`, `inconclusive`) with
the numbers, and add the evidence id to the area hypothesis it tested (`for:` / `against:`). Ask the user once:
adopt the code as is (then it goes through step 5 like an enhancement, with the experiment's session doing any
rebase), turn it into an enhancement note (linked from **Result**), or keep the branch only. Set `status: done` once
the answer is written; the worktree is then cleaned up in step 1 and its branch is kept.

## 5. Merge (when a session reports, or from step 1)

Re-read **Guidance** first: a new instruction there goes back to the session instead of merging.

**Merge now, test together.** A reviewed branch is merged into local main right away, one at a time, with only
fast checks: the session already ran its own tests, and nobody waits ten minutes for a one-line merge. The full
**Merge** suite runs later, once, over every merge collected since the last checkpoint (below). The ref
`refs/kotar/verified` marks the last main commit the suite passed (create it at the current main the first time);
`git log --merges --oneline refs/kotar/verified..main` lists the merges still waiting for the suite.

**Risk decides what runs when.**
- `low` (confirmed by the review: the diff touches only the planned files and holds no logic, rename or new
  reference; if not, the note becomes `normal`): merged with the fast checks; the suite never has to run for it.
- `normal`: merged with the fast checks; covered by the next checkpoint.
- `high`: run a checkpoint first if merges are waiting (so failures do not mix), then merge it alone and run the full
  suite right away; it is a checkpoint of its own.

1. Set `merge-pending` and mark `node <this skill's directory>/scripts/timelog.mjs` log <ID> review. Run `node <this skill's directory>/scripts/review.mjs "<note>" <branch>` from the main checkout
   (before merging) and keep its output for step 4. With **Checks** rows, also run `node <this skill's directory>/scripts/checks.mjs --note <ID>`
   with the branch's worktree as working directory (`git worktree list`): a `FAIL` goes back to the session like a failed
   test. Skip a check only when the user says so for this note: `--skip <check>=<their reason>` (it is audited). Read the diff (`git diff main...refs/heads/<branch>`) and check it actually does what the
   note asks and stays in scope; a report is not proof. A group branch is reviewed once per note: that note's
   commits and plan, and `review.mjs`'s `outside` and `plan-missed` lines ignore the files of the group's other notes. The **Review** model *(config: Models, default `opus`; **Hard** only on its triggers)*
   does the judgment part: one `Agent` subagent with that `model`, given the note, the diff command and the checks
   below (tests, shortcuts and plan, five checks, principles), returns each failure with file and line; you act on it. Every *New* test of **Tests** must be in the diff and assert
   what the plan says; a missing one goes back like a failed test unless the report's reason holds (then write it in
   **Tests**). Check the diff against the approved plan, the **Intent** and **Right way**: a shortcut (any of
   **Shortcuts ruled out**, or one like them) or a change the approved plan did not name goes back like a failed test. For an enhancement, re-check the five rules yourself; a
   failed check goes back to the session like a failed test. Check the diff against the area's **Principles**
   yourself too (not only the report's lines): a broken law goes back like a failed test; a theory the result
   deviates from without the reason the plan or report gives is a **Warning**.
2. Mark `log <ID> merge`. On main: `git merge --no-ff refs/heads/<branch>`. Resolve `docs/*` and plan/notes-file conflicts yourself. For a code conflict, abort and send it back to the session to rebase on main. A bug or enhancement never waits on, rebases for or is checked against an experiment branch.
3. Run the fast checks: the `Light:` line of **Merge** *(config)*, else the note's *Run* lines, on main (a `high`
   note: the full suite, as above). If one fails, add 1 to the note's `retries`, `git reset --hard ORIG_HEAD` (only
   your own merge, which you just made) and send the failure back to the session.
4. For the note (each note of a group): set `status: done` and write **Result**: root cause or what changed, merge commit, the five checks' result
   (enhancement), what the user should check. Fill **Tests** `Results:`: each test line passed / failed / not run, with
   counts, the fast checks' result, and `suite: next checkpoint` (a `low` note: `suite: not needed`). Add every new test file to the area note's `## Tests` (one line each:
   `` `path` — what it covers (ID) ``; a file already listed gets the ID added), so later plans find it. Then add a
   **Review** (below). Mark `log <ID> done`, write the output of `timelog.mjs show <ID>` into **Time**, and rebuild the
   report: `timelog.mjs report "<board folder>"` (it writes `Time Report.md`: where the time goes per phase, per
   note, and a timeline the vault shows as a chart). An experiment closed in step 5a gets the same.
   **Lesson** (bug, with **Code graph** `Languages`): when the root cause is a trap the code does not show, add one
   line to the note of the class that holds it, on main: graph CLI `note <Class> "<trap>; <what to check> (<ID>)"`
   (the board's language, max 240 chars). Not a changelog: skip it when the fix explains itself. Commit the board and
   the notes folder.
   **Clean up** its worktree and branch now, as in step 1 (the note is `done`; a group's when all its notes are).
5. Go back to step 3 and start anything this unblocked.

### Checkpoint (the full suite, before a push)

Run it on main when merges are waiting (`refs/kotar/verified..main` holds a `normal` merge) and one of these holds:
nothing is `running` or `merge-pending` (the board is idle); 6 `normal` merges are waiting; a `high` note is about to
merge; the user asks to push or test. Never while a merge is half done.

1. Mark the time; run every check in **Merge** *(config)* once on main.
2. **Pass:** `git update-ref refs/kotar/verified HEAD`; in each covered note set **Tests** `suite: passed (<commit>)`.
   **Push**, when `Push: yes`: `git push origin main` after the board commit. Never force: a rejected push (origin has
   commits main lacks) stops pushing for this run; ask the user once how to bring them in, and change nothing.
3. **Fail:** find the merge it belongs to among the waiting ones (the failing test or file is in its diff:
   `git diff <merge>^1 <merge> --stat`). Undo only that one with `git revert -m 1 <merge>` (a new commit: later work
   stays), run the failing checks again, and repeat if another merge is to blame. When no single merge is to blame,
   revert the waiting merges newest first, checks after each, until it passes. A reverted note goes back to `queued`
   with 1 more `retries` and the failure, its output and the revert commit in **Guidance**; its next session starts
   by reverting the revert (`git revert <revert commit>`) and fixes from there. Nothing is pushed until a checkpoint
   passes.

A note you cannot move forward gets `stuck` with the reason in **Result**.

### Review (after every merge)

Write a short **Review** under **Result**: the `review.mjs` facts (minutes against budget, commits, files outside
the plan, planned files never touched) and the "Done when" items met or not. Then give **warnings** and
**suggestions** from its `flags` (one line each; skip a flag that is not there):

| Flag | Warn | Suggest |
|---|---|---|
| `slow` | took longer than its `size` budget | the plan was too big or vague: split such items next time, or raise `size` earlier |
| `scope-drift` | files outside the plan were changed (list them) | add them to **Files** for this area; if they are shared across areas, add them to "Shared files" in the conflict rule |
| `plan-missed` | none of the planned files were touched | the prior-art search found the wrong place: note what was actually the right file in **Review** |
| `stalled` | needed 2+ nudges | add the cause as a row in **Known stalls** *(config)* |
| `merge-retried` | a merge check failed and went back | add the failing check or its cause to **Brief** *(config)* so sessions run it first |

Checks lines: a `SLOW` check suggests a smaller command or a narrower glob; a `WARN` names what was let through.

**Principles evidence.** For a hypothesis the work tested, add the note id to its `for:` or `against:` in the area
note (this is evidence, not a rule change, so it needs no ask) and commit it with the board. Then run
`principles.mjs --status`: a `promote?` hypothesis (3+ for, none against) is proposed to the user as a theory, a
`drop?` one as removed or reworded; a theory or law the result contradicted (with measurements, not a hunch) is
proposed for revision. Change a principle's kind or wording only on the user's yes.
When the class's Notlar already held a line about the same trap before this lesson (it came back), propose a
**Checks** row that would catch it, with a fast command and the mode left for the user to choose; add it only on a yes.

**Rules this change may retire.** Rules go stale when the code or the needs move on; every merge looks for them:
- run the graph CLI `stale <changed files>`: a lesson whose script or named code is gone is a candidate;
- read the Notlar of the changed files against the diff: a lesson that describes the behaviour this change replaced
  (an enhancement that redesigns the thing, a decision the user changed) is a candidate, to delete or reword;
- a `BROKEN` checks line (its script is gone) is a candidate row, and so is any **Brief**, **Known stalls** or **Checks**
  item that names what the change removed;
- a principle of the area that the change made untrue (a new need changed the subject: a new kind, a new engine,
  a decision the user reversed) is a candidate, to reword, demote (law to theory, theory to hypothesis) or delete.
Put candidates in **Warnings** with the reason, one line each; delete or reword only on the user's yes, and say why in
the commit message (`Board: retire <rule>: <why>`), so git keeps the record. Never retire a rule on your own.

Also name one thing that went well or that a later similar note should reuse (a helper, a commit, a test pattern):
future plans find it in step 2b. When the same flag shows up in three `done` notes, propose the permanent fix
(a **Brief** item, a **Known stalls** row, a shared-file entry) to the user in the report; add it only on a yes.


## 6. Report

Reply briefly: each new note with its number and kind (for an enhancement the evaluation's notable points; for an experiment its question and measure),
notable points), what started, what is queued and on what, what merged, what the user must look at. Decisions are not
listed here: they are asked right after the report (**Decisions are asked** above).
Put the extra-check warnings (rule gap and the config's extras) and the **Review** warnings and suggestions of what
just merged in a separate **Warnings** part, so they are not missed. Name the sessions and worktrees step 5 cleaned up, and any it had to leave.
List the plans waiting for the user's approval (auto mode off). Say how many merges wait for the suite checkpoint, or the checkpoint's result (passed and pushed, or what was reverted). For what merged, one line of where its time went
(the largest phases from **Time**), and point to `Time Report.md` when the user asks how long things take.

Skipped, timed-out and let-through checks are logged in `<git common dir>/kotar/audit.jsonl`. Do not read it for a
brief or a report; read it only when the user asks what was skipped (filter by note or branch), or when pruning
rules (`/kotar:lessons` *Retire*, which reads it through `checks.mjs --history`).
