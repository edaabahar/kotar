// Read-only git facts for the board: where main and the last verified checkpoint are, and the merges between them.
import { execFileSync } from 'child_process';

export function mergeState(root) {
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const main = git('rev-parse', 'main');
  let verified = null;
  try {
    verified = git('rev-parse', '--verify', '-q', 'refs/kotar/verified');
  } catch { /* no checkpoint yet: the first one sets it */ }
  const waiting = verified
    ? git('log', '--merges', '--format=%H %s', `${verified}..main`).split('\n').filter(Boolean).map((l) => ({ sha: l.slice(0, 40), subject: l.slice(41) }))
    : [];
  return { main, verified, waiting };
}

// The branch checked out in `dir` (a worktree), or null when it is no git checkout or a detached HEAD.
export function branchOf(dir) {
  try {
    const b = execFileSync('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return b === 'HEAD' ? null : b;
  } catch { return null; }
}
