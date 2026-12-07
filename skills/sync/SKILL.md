---
name: sync
description: Move a project's kotar board to its GitHub repo's issues (Store: github) and keep it in step - dry run, a first few, the full move, then status, pull or push now. Use for "/kotar:sync", "move the board to GitHub", "migrate to GitHub issues", "board GitHub'a taşı", "sync the board with GitHub", "GitHub sync status".
---

# Kotar sync (Store: github)

With `Store: github` the repo's issues are the board: a task's key is its issue number (`#123`), labels carry kind,
status, priority, size, risk, area and plan approval, the body has the sections and a hidden `<!-- kotar {json} -->`
block with every other field. Spec: `docs/github-store.md` in the kotar plugin. The local db stays the cache and the
log (time marks, heartbeats, claims, the land lock, the graphs).

All writes go through kotar's code: the script below and the `board` MCP tools. Never create, edit, label or close
an issue with a GitHub MCP or raw `gh` calls: that bypasses the flow rules. The transport is the user's own `gh` login
(`gh auth status` must show it logged in to github.com with the `repo` scope); kotar keeps no token.

The script: `node --experimental-sqlite --no-warnings <this skill's directory>/../../app/github/migrate.mjs <project>`
(the project id as `project_list` shows it; `--repo owner/repo` when `origin` is not the repo).

## Move a board (once, on the machine whose db holds the current board)

1. `git pull` the project and update the plugin (`claude plugin marketplace update kotar`, then
   `claude plugin update kotar@kotar`, then a new session) so this machine has kotar 0.32.0+.
2. **Dry run** (sends nothing): `... migrate.mjs <project> --dry-run`. Show the user the labels line, a few task
   lines and the `total:` line (tasks, open, closed, labels). Ask before going on.
3. **A first few:** `... migrate.mjs <project> --limit 3`. Give the user the three issue links
   (`https://github.com/<repo>/issues/<n>`) to check title, labels, body and state (done ones are closed). Ask before
   going on.
4. **The full run:** `... migrate.mjs <project>` (run it in the background: about one issue per second, done ones
   also closed, then every body is rewritten with the new keys; GitHub's limits may pause it, and it says so). A
   stopped run is safe: run the same command again; it resumes from the `gh:map:` entries and the
   `<!-- kotar:key=... -->` markers and never makes an issue twice. It ends with `done:`; the JSON says `done: true`.
   Then the local tasks are `#N` (the old key stays an alias), sub-issues and dependencies are linked, and
   `.claude/kotar.md` says `- Store: github` and `- GitHub: owner/repo`, committed in the project. If some final
   pushes failed it ends with `done: false` and the board stays on its old store: run it again. Options it does not
   know, or a `--limit` that is not a whole number, stop it before anything is sent. The same commit adds GitHub
   issue templates (`.github/ISSUE_TEMPLATE/bug.md`, `enhancement.md`, `experiment.md`; files already there are
   kept), so "New issue" on github.com opens an issue kotar reads as a task of that kind.
5. Ask the user to push that commit (kotar never pushes unless `Push: yes`): the templates show on GitHub only once
   it is on the default branch.
6. **Other machines:** `git pull` the project, update the plugin; their first pull (the daemon, or any `board` read)
   fills their db from the issues. No db sync is needed for tasks any more.

## After the move

- **Status:** `... migrate.mjs <project> --status`: store, repo, last pull and push, dirty tasks (changed here, not yet
  on GitHub), failed pushes (the daemon retries them every 60 s), and whether dependencies or sub-issues fell back to
  the hidden block (`--retry-links` turns them back on and sends the links again).
- **Pull now / push now:** `--pull` / `--push`. The daemon (`kotar serve`) does both every 60 s; `board`, `task_get`
  and `startable` pull first when the last pull is older than 60 s; every task write pushes right after.
- **The user on GitHub:** edits to the title, labels, body or state, and comments, come back on the next pull and
  wake the orchestrator like a dashboard edit. A comment is added to **Guidance** (`<login> <date>: <text>`). An issue
  someone opens on GitHub becomes a task (`new`); the issue templates (Bug, Enhancement, Experiment) give it its kind
  label and section headings. A board moved before kotar 0.32.1 gets the templates by running the plain
  `... migrate.mjs <project>` again (then it only creates a missing kind label on GitHub and commits the missing
  templates). Closing an issue makes the task `done`; reopening a done one makes it
  `stuck: user`. A task changed on both sides keeps GitHub's fields; the local status change is kept when the flow
  allows it, else the task goes `stuck: user` with both versions in Guidance.
- Bodies past GitHub's 65,536-character limit keep their longest sections in kotar's own comments
  (`<!-- kotar:section=... -->`); leave those comments alone.
