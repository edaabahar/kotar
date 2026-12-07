# Kotar settings

This file is the project's `.claude/kotar.md`. `/kotar` reads it first.

## Board
- Board folder: `vault/`
- Obsidian vault root: `vault/`
- List script: yes  <!-- yes: the open/done lists and Board.canvas are rebuilt whenever notes change -->
- Commit: `git add <board folder> && git commit -m "Board: <what changed>" -- <board folder>`
- Store: db  <!-- db: the kotar app's database through the board MCP and the dashboard (kotar serve); vault: notes in the board folder (Obsidian); github: the repo's GitHub issues (move with /kotar:sync; add `- GitHub: owner/repo` when origin is not that repo) -->
- Push: ask  <!-- ask: asked once at the first passing checkpoint, then saved here as yes (push main after every passing checkpoint) or no -->
- Sessions: 3  <!-- the most side sessions at once; each runs its own tests on this machine, so more make all of them slower -->

## Brief
<!-- Items added to every side session's brief -->
- Rules: `CLAUDE.md` applies.
- Tests: `<test command>`; lint: `<lint command>`.
- Update any `docs/*` the change makes stale.

## Merge
<!-- The full suite: run on main at a checkpoint over the merges since the last one (before a push);
     a failing merge is reverted and goes back to its note -->
- `<test command>`
<!-- Light: `<fast check>` : run right after each merge (a build, lint or parse check). Without it, a merge runs
     only its note's own tests. -->

## Checks
<!-- Optional micro checks on the changed files and the files that use them (code graph, one level). Mode: block
     (a failure stops the merge) or warn (reported, audited). Budget in seconds: past it the check is stopped and
     reported SLOW (not verified), so keep each one small. {files} = the matching files, quoted. Example rows:
| lint | block | src/**/*.py | 30 | ruff check {files} |
| no fixed px in HUD | warn | ui/hud/** | 5 | node tools/check_px.mjs {files} |
-->
| Check | Mode | Files | Budget | Command |
|---|---|---|---|---|

## Resources
<!-- Optional. Machine resources only one session can use at a time. A note names the ones it uses in `needs`; the
     note that has waited longest for a resource gets it first, and `exclusive: true` runs a note alone. Example rows:
| editor | the IDE or engine editor, its import or test runner | `tasklist | findstr /i editor` |
| gpu | model inference, renders, benchmarks | |
| port 8000 | the dev server | `curl -s localhost:8000` |
-->
| Resource | Used by | Free check (optional) |
|---|---|---|

## Models
<!-- Optional. Planner and Review run as subagents; Build is the side session's model by note size (a note's `model:` wins).
     The app starts side sessions only at or below the orchestrating session's own model. -->
- Planner: opus
- Build: S sonnet, M opus, L opus
- Review: opus
- Hard: fable  <!-- only when really needed: an unsplittable L, architecture or schema change, a replan, a retried merge, a big diff -->

## Known stalls
| Seen | Sign | Cause | Fix to send |
|---|---|---|---|

## Code graph
<!-- Optional. Languages turns on kotar's built-in graph (MCP tools graph_find, graph_class, graph_callers, graph_impact,
     graph_history, graph_note_add; notes per file in Notes folder, rebuilt with /kotar:index). Known: gdscript, python, js.
     Without Languages, name another tool here (e.g. a GitNexus query), or leave it empty for plain Grep. -->
- Languages: <!-- e.g. gdscript -->
- Notes folder: <!-- default: <board folder>/Kod -->
- Skip: <!-- folders left out, e.g. addons/, .godot/ -->
- Tests: <!-- test folders, e.g. test/ -->

## Enhancement checks
<!-- Left empty, the plugin's default five checks apply -->
1. **UX**: ...
2. **Method**: ...
3. **Visual consistency**: ...
4. **Output correctness**: ...
5. **Performance / cost**: ...

Extra checks (warn only): ...
