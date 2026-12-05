// node --experimental-strip-types hooks/count.test.mjs
import assert from 'assert'
import { tally, statusOf, boardDir, withLocalMain, planReminder, PLAN_LAG, isWorktree } from './count.ts'
assert.deepEqual(tally(['new', 'queued', 'running', 'merge-pending', 'done', 'done', 'stuck', 'x']), { waiting: 2, active: 2, done: 2, stuck: 1 })
assert.equal(statusOf('---\nstatus: merge-pending\n---\n'), 'merge-pending')
assert.equal(statusOf('no frontmatter'), undefined)
assert.equal(boardDir('- Board folder: `vault/`\n'), 'vault/')
assert.equal(withLocalMain({ title: 't', use_worktree: true }).source_branch, 'main')
assert.equal(withLocalMain({ title: 't' }).source_branch, 'main')
assert.equal(withLocalMain({ source_branch: 'dev' }).source_branch, 'dev')
for (const x of [{ context: 'fork' }, { use_worktree: false }, { target: 'cloud' }, { cwd: 'C:/x' }, { proposal_id: 'p' }])
  assert.equal(withLocalMain(x).source_branch, undefined)
assert.equal(planReminder(PLAN_LAG - 1), undefined)
assert.match(planReminder(PLAN_LAG), /advance/)
assert.equal(isWorktree(['C:', 'r', '.claude', 'worktrees', 'x'].join(String.fromCharCode(92))), true)
assert.equal(isWorktree('/r/.claude/worktrees/x'), true)
assert.equal(isWorktree('C:/r'), false)
console.log('count ok')
