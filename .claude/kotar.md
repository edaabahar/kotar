# Kotar settings

This file is the project's `.claude/kotar.md`. `/kotar` reads it first.

## Board
- Board folder: `vault/`
- Obsidian vault root: `vault/`
- List script: yes  <!-- yes: the open/done lists and Board.canvas are rebuilt whenever notes change -->
- Commit: `git add <board folder> && git commit -m "Board: <what changed>" -- <board folder>`
- Store: db  <!-- db: the kotar app's database through the board MCP and the dashboard (kotar serve); vault: notes in the board folder (Obsidian) -->
- Push: ask  <!-- ask: asked once at the first passing checkpoint, then saved here as yes (push main after every passing checkpoint) or no -->

## Brief
<!-- Items added to every side session's brief -->
- Rules: `README.md` (Development section) applies; no new npm dependency (the repo is plain Node, no package.json, no build step).
- Tests: run the note's own `*.test.mjs` files directly: `node <file>`; app tests need `node --experimental-sqlite --no-warnings <file>`; hook tests `node --experimental-strip-types <file>`.
- UI changes: open the dashboard with the `kotar-serve` launch config (port 4848) and attach a screenshot to the report.
- Do not bump the version in `.claude-plugin/plugin.json` unless the plan says so (the orchestrator does releases).
- Update any `docs/*` or README line the change makes stale.

## Merge
<!-- The full suite: run on main at a checkpoint over the merges since the last one (before a push);
     a failing merge is reverted and goes back to its note -->
- `for f in graph/*.test.mjs skills/*/scripts/*.test.mjs; do node "$f" || exit 1; done`
- `node --experimental-strip-types hooks/count.test.mjs`
- `for f in $(git ls-files 'app/*.test.mjs' 'app/**/*.test.mjs'); do node --experimental-sqlite --no-warnings "$f" || exit 1; done`
- Light: `node --check app/ui/app.js && node --experimental-sqlite --no-warnings app/serve/server.test.mjs`

## Checks
| Check | Mode | Files | Budget | Command |
|---|---|---|---|---|

## Resources
| Resource | Used by | Free check (optional) |
|---|---|---|
| port 4848 | the kotar-serve dev preview (`.claude/launch.json`) | `curl -s localhost:4848` |

## Models
- Planner: opus
- Build: S sonnet, M opus, L opus
- Review: opus
- Hard: fable  <!-- only when really needed: an unsplittable L, architecture or schema change, a replan, a retried merge, a big diff -->

## Known stalls
| Seen | Sign | Cause | Fix to send |
|---|---|---|---|

## Code graph
- Languages: js
- Notes folder: vault/Kod
- Skip: templates/, types/

## Enhancement checks
1. **UX**: nothing pops in or jumps; house components before new ones; the user never repeats work to get a result.
2. **Method**: fits the existing structure (`app/ui` is plain HTML/CSS/JS served by `app/serve/server.mjs`, no build step, no new dependency); few general functions, no case-by-case patches.
3. **Visual consistency**: colours, type and controls come from one set of tokens in `app/ui/style.css`; light and dark both hold.
4. **Output correctness**: what the dashboard shows is checked against a real project's board data.
5. **Performance / cost**: no polling where the existing websocket push works; no per-frame work.

Extra checks (warn only): accessibility (keyboard, focus, contrast).
