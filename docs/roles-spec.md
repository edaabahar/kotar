# kotar roles: planner, developer, manager

Status: spec, not built. Builds on the app store (`docs/app-plan.md`, F0-F7.5).

## Goal

A user idea reaches main in minutes and the user can use it right away. Broad tests run in the background, at
times the project chooses. Plans and code stay clean, and no failure goes unreported. Planning time is worth
spending; everything after the plan should be as short as the work allows.

## Principles

1. **One owner per task.** The developer who writes the code also runs its unit tests and fixes its own small
   errors. Work is not handed down a chain of roles.
2. **Separate sessions only for independence or parallelism.** The manager judges the work apart from its
   author; tasks that touch different files run in parallel. Nothing else is split off.
3. **State lives in the DB, not in sessions.** Each session takes one job, does it, writes the result and ends.
   A new session starts with a clean context and reads everything it needs from the task.
4. **Code decides what code can decide.** Queue order, file locks, test selection, bisect and checkpoints are
   deterministic (`app/rules.mjs`, scripts). A model is used only where judgement is needed: intent, plans,
   code, and reading a failure.
5. **The test plan is part of the plan.** What gets tested, how and when is decided while planning, with the
   user's approval for anything costly, not on the spot by whoever runs the tests.
6. **Fix forward.** A red main stays as it is and gets a fix task; nothing is reverted automatically. The damage
   is limited by `last-green`, area freeze and a retry budget.

## Roles

There is a role per job, not a fixed set of sessions. The orchestrator (the session holding the project lease)
starts a role session when its queue has work and the rules allow it. Every role session ends itself when its
job is written back.

### Planner

Started by: a user request, a `replan` subtask, or a failure the manager classified as a plan problem.
Priority order in its queue: user requests, then replans, then plan failures.
One planner session runs at a time per project, so that plans stay consistent with each other.

Does:

1. **Reads the intent.** What does the user want, and why? What is the repo working on right now, and does the
   request fit it (open tasks, recent merges, area notes)? Is the request clear or open to interpretation?
2. **Clarifies.** Anything that is open goes to the user as one batched question (`question_ask`). Only this
   task waits; the planner moves on to other work while the question is open.
3. **Researches** with the knowledge graph (`kg_open` / `kg_steer`) and the code graph (`graph_impact`,
   `graph_class`):
   - which files change, and which depend on them;
   - whether it is an architecture, schema or shared-code change;
   - **the repo rules this change could skip**: the lessons (Notlar) of the touched files, the area's principles,
     and project-specific traps (for example, DogHotel: does it affect the LAN setup?).
4. **Sizes it** and picks the lane (**Fast lane** below).
5. **Writes the test plan** (**Tests** below) and gets approval for special tests.
6. **Creates the task** with a complete brief and queues it for build.

Output (the task's sections): Intent, Acceptance criteria, Files (planned), Rules and traps, Test plan,
Out of scope, Plan. The developer has nothing else to go on, so the "why" must be in it.

Model: Planner (config), Hard for the cases already listed in the kotar skill.

### Developer

Started by: a build-queued task that `startable()` lets start, or a `fix` subtask.

Works in its own worktree, on branch `kotar/<task>`:

1. Writes the code and the planned unit tests, following the plan.
2. Runs the **unit tier** (**Tests**) and fixes its own errors.
3. If the plan does not hold (a missing file, a wrong assumption, a scope that grew), it stops and opens a
   `replan` subtask with the details. The task waits in `stuck: replan` until the planner answers.
4. Before landing, takes the project's **land lock** (one holder at a time, released on silence like a claim) and
   holds it until step 5 is done, so that pull, test and land happen back to back:
   - pulls main into the worktree (`git merge main`) and resolves conflicts;
   - a **textual** conflict (imports, separate hunks) it resolves itself;
   - a **semantic** conflict (the resolution changes another task's logic or touches its acceptance criteria)
     goes to the planner as a `replan` subtask;
   - runs the unit tier again after the merge.
5. Lands on main (fast-forward or merge commit), pushes if `Push` allows and no test is red (**A red run**), sets the task to `landed`, releases the land lock, ends.

Model: by size (config `Build`).

### Manager

Two parts:

- **Runner (script, no model).** Picks the tests (**Test selection**), runs them in its own worktree at a main
  commit, writes the results to the DB, bisects a failing batch, and moves `last-green`.
- **Triage (session, only on red).** Reads the failure and the diff and classifies it:

| Class | Goes to |
|---|---|
| code | a `fix` subtask for the developer (failure output + suspect commit + diff) |
| plan | a `replan` subtask for the planner |
| env | a note on the task; the run is repeated once |
| flaky | the test is quarantined (`test.flaky`) and reported; it no longer blocks |

  On size M or larger, or risk high, triage also compares the diff to the plan (scope, rules and traps, out of
  scope) and opens `fix` subtasks for what drifted. That is the code-quality check; there is no separate
  reviewer.

  After a `fix` for a code-class failure lands and its run is green, triage adds one line to the Notlar of the
  file that broke (`graph_note_add`): the trap, in a form the next planner will read. One line per failure;
  none for env, flaky or plan classes.

When the manager runs is set per project (**Manager mode**).

## Tasks

### Hierarchy

A task can have subtasks: edge `subtask_of` (child → parent), with key `<PARENT>.<n>` (for example `ENH-12.1`).
Subtask kinds:

| Kind | Opened by | Queue |
|---|---|---|
| `replan` | developer (deviation, semantic conflict), triage (plan class) | planner |
| `fix` | triage (code class), developer (a fix it hands off) | developer |
| `report` | the user (manual test finding) | planner (sizes it; trivial → fast lane) |
| `question` | planner | user (Inbox) |

A parent is `done` only when all its subtasks are done and its last test run is green.

### Flow

```
new ─► planning ─► queued ─► running ─► landed ─► testing ─► done
          │                     │                     │
          ▼                     ▼                     ▼
     (question)          stuck: replan          red → fix / replan subtask
                                                      (parent stays in testing)
```

Compared with today (`app/rules.mjs`):

- `planning`: new status; a planner session owns the task.
- `merge-pending` is replaced by `landed`: the developer lands its own work, and landed means "on main,
  not tested yet".
- `testing`: new status; a manager run covers it.
- `stuck` gets a reason field: `replan`, `retries`, `question`, `user`.

### Claims

Each job taken by a session is a **claim** on the task: `{session, role, since, heartbeat}`. A claim whose
heartbeat has been silent for longer than its limit (default 10 min, `session_heartbeat` already exists) is
released: the task goes back to its queue and the event is reported. A task has at most one claim at a time.

### Retry budget

`retries` counts `fix` subtasks per parent (default limit 2, config). Past the limit the task goes to
`stuck: retries` and into the user's Inbox with what was tried.

## Fast lane

The planner sends a request down the fast lane when **all** of these hold:

- one area, at most ~3 files, no schema, no architecture, no shared file of the conflict rule;
- no open question;
- no special test needed;
- the touched files have no lesson marked as a trap for this kind of change.

Fast lane: the planner writes a short brief (intent, files, acceptance criterion) and queues it. The developer
runs the lint and parse checks and the unit tests of the touched files. No triage diff review. The manager covers
it in its next run like any other landed task.

If the request is trivial and the planner already holds the context (one line, one file), it may make the change
itself under the same rules and record the task as done after the fact.

## Tests

### Tiers

| Tier | Who | What | Budget | When |
|---|---|---|---|---|
| unit | developer | lint and parse checks, unit tests covering the changed files, the new unit tests | 60 s (config) | before landing, and again after pulling main |
| impact | manager runner | tests covering the changed files and their dependents | config, minutes | per **Manager mode** |
| full | manager runner | the whole suite, e2e, UI | free | before a push (checkpoint) or on a schedule |
| special | manager runner (or the user) | approved special tests only | per test | per **Manager mode**, always asked in `ask` |

### Test plan (written by the planner)

For each acceptance criterion, one line:

- covered by an existing test (name it); or
- a new **cheap** test: pure functions, input and output, fast unit tests. No approval needed; or
- a new **special** test: plays the game, real time, device, network, e2e, long UI flows. **Needs the user's
  approval**, asked with the reason and a cost estimate; or
- not tested by code: a screenshot or manual check, named as such.

Approvals are asked once per plan, as one list. The user can answer per category with "always" or "never" for this
project. That answer is stored (config `test_approvals`) and not asked again.

### Rules for written tests

- A new test must fail without the change. The developer checks this once (stash the change, run, restore).
- Test behaviour, not implementation details.
- No `sleep`, no real network; temporary folders only. Every test has a time budget, and a run reports the tests
  that went over it.
- One meaningful test per criterion; no test per function by default.
- UI tweaks are checked with a screenshot, not a unit test.
- Flaky tests go to quarantine and do not block. Tests that are slow and never fail are listed periodically for
  the user to keep or drop.

### Test selection

From the store: `covers` (test → file) and `depends` edges, the same source `graph_impact` uses.

- unit: tests that `covers` a changed file.
- impact: unit ∪ tests that `covers` a file within depth 2 of a changed file in `depends`, plus the area's `## Tests`.
- A changed file with no covering test is reported in the run ("not covered: X"), not silently skipped.

## Manager mode

Per project, in `.claude/kotar.md`:

```
## Test
- Manager: ask             <!-- ask | batch | auto -->
- Batch: 5 tasks or 30 min idle
- Unit budget: 60 s
- Retries: 2
- Special tests: gameplay, realtime, device, e2e    <!-- always need approval -->
```

- **ask**: the manager never starts by itself. When landed tasks are waiting, it puts one question in the Inbox:
  *"4 tasks wait for testing (ENH-12, BUG-7, …), areas: X, Y. Will you try them first, or shall I run them?"*
  The answers are: run now / I will test / later. "I will test" keeps the tasks in `landed` until the user
  reports (**Manual test feedback**). Use this for projects the user wants to try by hand first (DogHotel).
- **batch**: runs when N tasks are landed or the board has been idle for M minutes.
- **auto**: runs after each landed task.

The checkpoint (full suite before a push) keeps its current rules (`checkpointDue`) in every mode.

### A red run

1. **Bisect** when the run covered more than one commit: `git bisect run <failing test>` in the manager's
   worktree finds the commit, and so the task. Without bisect, the failure is unattributed and goes to triage
   with all candidate commits.
2. **Triage** classifies it and opens the subtask (**Manager**).
3. **Main stays as it is.** No revert.
4. **Area freeze**: while a test is red, `startable()` holds tasks that touch the failing test's covered files.
   Tasks elsewhere keep going.
5. **Board shows main's state**: `last green: <sha> (<time>), untested: N commits, red: <test>`.
6. **No push while red.** Whatever `Push` says, main is not pushed while any test is red: the fix comes first.
   The push waits and goes out after the next green run.

### last-green

After every green impact or full run, the runner moves the local ref `refs/kotar/last-green` to the tested commit.
The user can always try or go back to the last known working state. It is never pushed unless the user asks.

## Manual test feedback

The user reports what they found by hand with `/kotar <task> <what is wrong>`, or from the dashboard. It becomes
a `report` subtask of that task, the parent goes back to `testing`, and the planner sizes it (usually fast lane).
"Tested, OK" from the user moves the parent to `done` in `ask` mode.

## Inbox

Everything that waits on the user goes to one Inbox (it already exists): plan questions, test approvals,
manager-mode questions, `stuck: retries`, and pushes when `Push: ask`. Questions are batched per role run, never
asked one by one.

## What exists and what to build

| Piece | Today | Change |
|---|---|---|
| Store, events, optimistic `ver` | `app/store/*` | none |
| Task statuses and flow | `app/rules.mjs` `STATUSES`, `FLOW` | add `planning`, `landed`, `testing`, the `stuck` reason; drop `merge-pending` (migrate it to `landed`) |
| Subtasks | none | edge `subtask_of`, `<PARENT>.<n>` keys, parent done rule, `task_create(parent, kind)` |
| Role queues | one queue (`startable`) | `role` on a queued job; `startable(role)`; planner priority order |
| Claims and leases | project lease + `session_heartbeat` | per-task claim with silence release; the project's land lock; one planner at a time |
| File locks | `startable` conflict rule (area, files, needs, exclusive) | keep; add area freeze from red tests |
| Knowledge graph search | `kg_open`, `kg_steer`, `kg_close` | none |
| Impact, lessons, principles | code graph MCP, `lessons`, `principles` | planner reads them as a fixed step |
| Test plan | `## Tests` section, free text | structured lines (criterion, kind, cheap/special, approved) |
| Test approvals | none | Inbox question type and `test_approvals` in project config |
| Test selection | `covers` edges exist | `tests_for(files, tier)` in code |
| Manager runner | checkpoint suite in the skill (model-run) | `app/manager.mjs`: run, record, bisect, move last-green; started by the daemon per mode |
| Manager mode | none | `## Test` in `kotar.md`, parsed into project config |
| Triage | review step in the skill | triage session prompt with the class table; diff ↔ plan check for M+; a Notlar line after a code-class fix |
| Retry budget | `retries` field is read in `review_facts` | count `fix` subtasks; `stuck: retries` |
| Developer lands its own work | orchestrator merges (step 5) | developer brief: pull main, conflict rule, unit tier, land |
| Fast lane | none | planner criteria + short brief template |
| Manual test feedback | none | `report` subtask from `/kotar` and from the dashboard |
| Main state on the board | none | `last-green`, untested count, red tests in `board()` and the dashboard |
| Role sessions | orchestrator starts side sessions | the orchestrator starts planner, developer and triage sessions per queue |

## Phases

| Phase | Content | Depends on |
|---|---|---|
| R1 | Statuses, subtasks, claims, land lock, retry budget (store, rules, MCP, tests) | none |
| R2 | Test selection (`tests_for`) and the structured test plan | R1 |
| R3 | Manager runner: modes, run, bisect, last-green, area freeze, board main state | R2 |
| R4 | Role prompts: planner (intent, rules, test plan, fast lane), developer (land), triage | R1, R3 |
| R5 | Orchestrator dispatch by role; Inbox question types (test approvals, manager ask); manual feedback | R4 |
| R6 | Skill rewrite: `skills/kotar/SKILL.md` shrinks to the orchestrator loop; role details move into the role prompts | R5 |

R1-R3 are code with tests and can be checked without any model. R4-R6 need a live run in a project
(DogHotel in `ask` mode is a good first one).

## Decisions

1. **Land lock.** File locks keep developers off the same files, but two lands can still race; one land lock per
   project serializes pull, unit tests and land (**Developer**, step 4).
2. **One planner.** One planner session per project at a time, replans first after user requests. Revisit after
   measuring the queue's wait times.
3. **Triage writes lessons.** After a code-class fix is green, one Notlar line on the file that broke (**Manager**).
4. **No push while red.** The fix comes first; the push goes out after the next green run (**A red run**).
