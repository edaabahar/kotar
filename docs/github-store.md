# kotar: GitHub Issues as the board (`Store: github`)

Status: built in 0.32.0 (ENH-006), agreed with the user on 2026-12-07. First project: DogHotel
(`edaabahar/doghotel-godot`, private); the user runs its move on the machine that holds its board.

Code: `app/github/map.mjs` (task <-> issue, pure), `gh.mjs` (the `gh api` transport, rate limits, pacing),
`store.mjs` (create, push, pull, conflicts, comments), `migrate.mjs` (the move, and `--status` / `--pull` / `--push`),
`fake.mjs` (the in-memory GitHub the tests use). `app/board.mjs` routes creates; `app/mcp/tools.mjs` pulls before
reads and pushes after writes; `app/serve/server.mjs` pulls and pushes every 60 s.

## Why

The db store numbers tasks on each machine, so two machines can clash on keys (0.31.9 resolves clashes on sync, but
the boards are still two copies). With `Store: github` the repo's issues are the one board: GitHub numbers every
task centrally, every machine reads the same thing, and the user can see and steer tasks on GitHub (web, phone).

## Decisions

- **Opt-in per project:** `Store: github` in `.claude/kotar.md` (with an optional `GitHub: owner/repo` line; default:
  the repo of `origin`). `vault` and `db` stay; only DogHotel moves now.
- **Keys are issue numbers:** a task's key is `#123`, subtasks too (they are GitHub sub-issues). Commits that say
  `#123` link to the issue. An old key (`BUG-084`) stays as an alias and is written into the issue.
- **kotar writes, through its own board MCP and `gh api`:** the rules (flow, approved plan, subtasks done,
  claims) live in kotar's code, so every task write goes through `app/board.mjs`, which pushes to GitHub. Claude does
  not change labels or bodies with a GitHub MCP directly. Transport is the `gh` CLI (`gh api`, the user's own
  login): no token handling, no new dependency.
- **Everything moves:** done tasks become closed issues, so the whole history is on GitHub.
- **The local db stays as cache and log:** time marks, heartbeats, claims, the land lock, the knowledge graph and
  the code graph stay local (too frequent or too local for issues). Task fields come from GitHub.

## Mapping

| kotar | GitHub |
|---|---|
| task, key | issue, `#<number>` |
| kind `bug` / `enh` / `exp` | label `bug` / `enhancement` / `experiment` |
| status | one label `status: <status>`; `done` also closes the issue (reason completed); leaving `done` reopens it |
| `stuck` reason | label `stuck: <reason>` |
| priority, size, risk, area | labels `priority: <p>`, `size: <S/M/L>`, `risk: <r>`, `area: <name>` |
| approved plan | label `plan: approved` |
| title | issue title |
| sections (Request, Symptom, Question, Measure, Evaluation, Plan, Tests, Guidance, Result, Review, Time) | issue body, one `## <Section>` heading each, in a fixed order |
| other fields (files, needs, exclusive, model, short plan, size budget, waiting, started, session, branch, retries, nudges, created, origin, alias) | one hidden block at the end of the body: `<!-- kotar {json} -->` |
| subtask (`subtask_of`) | GitHub sub-issue (REST `.../issues/{n}/sub_issues`) |
| `blocked_by` | GitHub issue dependency (REST `.../issues/{n}/dependencies/blocked_by`); if the repo or API refuses, a `Blocked by: #12, #15` line in the hidden block |
| a comment the user writes on the issue | appended to **Guidance** on the next pull (`<author> <date>: <text>`), and it wakes the orchestrator like a Guidance edit |
| anything else (`relates`, `grouped_with`, `touches`) | the hidden block |

Labels that do not exist are created on first use (one colour per family). Unknown labels the user adds are kept.

**Issue templates** (0.32.1): the move adds `.github/ISSUE_TEMPLATE/bug.md`, `enhancement.md` and `experiment.md` to
the project (from `templates/github/ISSUE_TEMPLATE/`; a file already there is kept) and commits them with the
`kotar.md` change, so "New issue" on github.com offers Bug / Enhancement / Experiment. Each puts its kind label on the
issue and has the kind's section headings (`## Symptom`; `## Request`; `## Question` + `## Measure`), so the pull
reads it as a `new` task of that kind with those sections. The templates' `<!-- hint -->` comments are dropped from
bodies written on GitHub (kotar's own markers are not). The move always creates the three kind labels. A rerun of
`migrate.mjs` on a project already moved adds the templates it lacks (its own commit); GitHub shows them once the
commit is on the default branch.

Built details:
- A body over GitHub's 65,536 characters moves its longest sections into kotar's own comments
  (`<!-- kotar:section=<name> part=i/n -->`; the body keeps `<!-- kotar:overflow -->` under the heading); a pull puts
  them back and never reads them as Guidance. DogHotel has one such task (ENH-188's 143K Plan).
- "Changed" is by hash: a task is dirty when its issue as kotar would write it differs from what was last agreed with
  GitHub; GitHub changed an issue when its raw hash differs from the one last seen. An issue not in kotar's form (made
  on the web, a hand-written section) is rewritten in it by the next push.
- Closing an issue makes its task `done`; reopening a done one makes it `stuck: user` (reopened on GitHub).
- A machine's first pull (an empty db) applies with actor `github:fill`, which wakes nobody; later pulls use `github`.
- `Store: github` boards follow the daemon like `Store: db` ones (the hook's lease and wake).
- The move switches the store (kotar.md, project config) only when every final push went up; until then a pull
  never applies GitHub's pre-move body over a task that was never agreed with GitHub (no `gh:sync`): push wins.
- A machine that still has the board under old keys: a pulled issue whose marker or alias names a local task renames
  that task to `#N` (aliases kept, subtasks too) and applies GitHub's version, so no task exists twice.
- Comments: fetched by id when the issue changed on GitHub or its count moved; an issue new to this db (fill,
  adoption) only records the cursor; the ids of the comments applied to Guidance go in the hidden block (`cids`, the
  newest 200), so a comment another machine already put in the body is not added again. The text is normalised to
  `\n` and trimmed.
- Links: one call per link; 422 (exists, or refused for that pair) or a missing target issue skips that link (kept in
  the hidden block); a 404/410 from the endpoint of an issue that exists turns the family off for the project, until
  `migrate.mjs <project> --retry-links`. A pull records the links GitHub holds (read from the parent's sub-issues and the
  issue's dependencies when the hidden block differs from the last links confirmed here; never the hidden block
  itself), so a fill does not re-send them, a link another machine removed is not removed again, and a link whose
  POST failed is sent on the next push.
- A push reads the issue first: changed on GitHub since the last agreement, it goes through the pull's conflict path
  before the PATCH (no blind overwrite between two machines).
- Each section kotar writes has `<!-- kotar:sec=<name> -->` on the line before its heading, and the split follows
  only those, so a section's text may hold any `## ` line (a text line that starts like a marker gets one more
  leading `\` in the body, taken off on the way back); a body without them (made on GitHub) splits on its
  headings. The old-key marker is the line right before the hidden block. Time
  marks made under an old key count for the new one (`task.rename` events). An issue's `#N` key cannot be renamed.

## How it runs

- **Create:** `task_create` in a `Store: github` project creates the issue first (it needs the network) and uses
  its number as the key; the local node is written after.
- **Write:** every other task write goes to the local db as today and marks the task dirty; the board pushes dirty
  tasks right after the write (MCP call) and the daemon retries failed pushes. A push writes title, body, labels and
  state in one `PATCH`, plus link changes (sub-issues, dependencies).
- **Read:** reads are local. A pull (`GET /repos/{o}/{r}/issues?state=all&since=<last>&per_page=100`, pages, pull
  requests skipped) applies issues changed on GitHub to the db (actor `github`): GitHub wins for a task changed
  there since the last pull; a task dirty here and changed there keeps GitHub's fields and re-applies the local
  status change only if the flow still allows it (else the task goes `stuck: user` with both versions in Guidance).
- **When:** the daemon pulls every 60 s and on `board_wait`; `board`, `task_get` and `startable` pull first when the
  last pull is older than 60 s. An issue changed on GitHub (title, labels, body, a comment, closed) wakes the
  orchestrator like a UI edit.
- **Limits:** `gh api` errors 403/429 with `retry-after` or `x-ratelimit-reset` wait and retry (a secondary limit
  without either waits a minute, doubling); secondary limits on issue creation are kept by pacing creates (default 1
  per second, slower after a refusal, easing back after successes).

## Migration and `/kotar:sync`

`app/github/migrate.mjs <project> [--repo owner/repo] [--dry-run] [--limit N]`, wrapped by a new skill
**`/kotar:sync`** (`skills/sync/SKILL.md`):

1. Run it on the machine whose db holds the current board.
2. `--dry-run`: prints the labels it would create and, per task, the issue title, labels and state; nothing is sent.
3. `--limit 3`: moves the first three tasks, so the user can check them on GitHub.
4. Full run:
   - creates the labels;
   - one issue per task in key order (done ones closed), each with `<!-- kotar:key=BUG-084 -->` in the body;
   - writes `gh:map:<project>:<old key> = <number>` into meta after each one. A rerun skips tasks already moved
     (meta, or the marker found in the repo's issues), so a stopped run resumes and never duplicates.
5. Then links sub-issues and dependencies, renames the local tasks to `#<number>` (`renameTask`, old key as alias),
   and sets `Store: github` (and `GitHub:`) in `.claude/kotar.md`. That last change is committed for the user to push.
6. Other machines: `git pull`, update the plugin, and the first pull fills their db from the issues. No db sync is
   needed for tasks any more.

The skill also covers `status` (last pull and push, dirty tasks, failed pushes) and `pull` / `push` now.

## Tests

No test touches GitHub: `app/github/gh.mjs` takes a transport, and the tests pass a fake that keeps issues, labels,
comments, sub-issues and dependencies in memory and can refuse with 403 + `retry-after`.

- Mapping: task → issue → task keeps every field (round trip), unknown labels are kept.
- Create gives `#<n>` keys; a transition pushes labels and closes or reopens.
- Pull: a title, label, body edit and a comment on the fake apply locally; a comment lands in Guidance.
- Conflict: changed on both sides behaves as written above.
- Migration: `--dry-run` sends nothing; `--limit` moves exactly N; a rerun after a stop resumes without duplicates;
  done tasks are closed; old keys are aliases and markers; links are made.
- Rate limit: a 403 with `retry-after` waits (with time injected) and succeeds.
