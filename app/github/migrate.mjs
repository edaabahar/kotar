// Store: github, the move: a project's db board becomes its repo's issues (docs/github-store.md, /kotar:sync).
// Usage: node --experimental-sqlite --no-warnings app/github/migrate.mjs <project> [--repo owner/repo] [--dry-run] [--limit N]
//   --dry-run  prints the labels and, per task, the issue title, labels and state; sends nothing
//   --limit N  moves at most N more tasks this run (check them on GitHub, then run again)
//   --status | --pull | --push   after the move (/kotar:sync): last pull and push, dirty tasks, failed pushes; or
//              a pull or push now
//   --retry-links  turns sub-issues and dependencies back on (after an endpoint was missing) and sends the links again
// One issue per task in key order (done ones closed), each with `<!-- kotar:key=<old key> -->`; `gh:map:` in meta after
// each, so a stopped run resumes (meta, or the marker found in the repo's issues) and never duplicates. When every
// task has its issue: local keys become #N (old key as alias), the bodies, sub-issues and dependencies are pushed,
// and `.claude/kotar.md` gets `Store: github` and `GitHub:`, the project gets `.github/ISSUE_TEMPLATE/` (one per kind,
// files already there kept); both committed, for the user to push. A rerun on a moved project adds missing templates.
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { openStore, nodeId } from '../store/store.mjs';
import { boardService } from '../board.mjs';
import { ghClient } from './gh.mjs';
import { toIssue, isIssueKey, LINK_KINDS, markerOf, KIND_LABEL } from './map.mjs';

// GitHub issue templates (one per kind, labelled with the kind) so an issue opened on github.com arrives in kotar's
// shape. Copied into the project's `.github/ISSUE_TEMPLATE/` when the board moves; a file already there is kept.
const TEMPLATE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'templates', 'github', 'ISSUE_TEMPLATE');
export const ISSUE_TEMPLATES = fs.readdirSync(TEMPLATE_DIR).filter((f) => f.endsWith('.md')).sort();
// The templates the project lacks, written; their repo paths.
export function addIssueTemplates(root) {
  const added = [];
  for (const f of ISSUE_TEMPLATES) {
    const rel = path.posix.join('.github', 'ISSUE_TEMPLATE', f);
    const to = path.join(root, rel);
    if (fs.existsSync(to)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(TEMPLATE_DIR, f), to);
    added.push(rel);
  }
  return added;
}
// Key order: prefix, then number, a subtask after its parent (BUG-002 < BUG-002.1 < BUG-010).
const parts = (k) => { const m = k.match(/^([A-Z]+)-(\d+)(?:\.(\d+))?$/); return m ? [m[1], Number(m[2]), Number(m[3] ?? 0)] : [k, 0, 0]; };
export const byKey = (a, b) => { const x = parts(a); const y = parts(b); return x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] - y[1] || x[2] - y[2]; };

// `.claude/kotar.md` with Store: github and GitHub: owner/repo (the Store line replaced, or added under ## Board).
export function setStoreLines(text, repo) {
  let t = String(text ?? '');
  const line = `- Store: github  <!-- github: the repo's issues are the board (docs/github-store.md); db: the kotar app's database; vault: notes in the board folder -->`;
  t = /^[\s-]*Store:.*$/m.test(t) ? t.replace(/^[\s-]*Store:.*$/m, line) : /^## Board\s*$/m.test(t) ? t.replace(/^## Board\s*$/m, (h) => `${h}\n${line}`) : `${t.trimEnd()}\n\n## Board\n${line}\n`;
  const gl = `- GitHub: ${repo}`;
  t = /^[\s-]*GitHub:.*$/m.test(t) ? t.replace(/^[\s-]*GitHub:.*$/m, gl) : t.replace(/^[\s-]*Store: github.*$/m, (l) => `${l}\n${gl}`);
  return t;
}

export async function migrate(store, project, { repo, dryRun = false, limit = Infinity, client, out = console.log, commit = true, board } = {}) {
  board ??= boardService(store, { github: { client } });
  const gs = board.github;
  const p = store.project(project);
  if (!p) throw new Error(`no project ${project}`);
  repo ??= gs.repoOf(project);
  if (!repo) throw new Error(`${project}: no GitHub repo; pass --repo owner/repo`);
  const mapKey = (k) => `gh:map:${project}:${k}`;
  const all = store.nodes(project, 'task');
  const pending = all.filter((n) => !isIssueKey(n.key)).sort((a, b) => byKey(a.key, b.key));
  const recordOf = (n) => ({ key: n.key, props: n.props, links: Object.fromEntries(LINK_KINDS.map((k) => [k, store.edgesFrom(n.id, k).map((e) => e.dst.split(':').slice(2).join(':'))])) });
  const issues = new Map(pending.map((n) => [n.key, toIssue(recordOf(n))]));
  // the kind labels always: the issue templates put them on issues opened on GitHub
  const labels = [...new Set([...Object.values(KIND_LABEL), ...[...issues.values()].flatMap((i) => i.labels)])].sort();
  const summary = { project, repo, tasks: all.length, toMove: pending.length, created: 0, resumed: 0, renamed: 0, closed: 0 };

  if (dryRun) {
    out(`kotar migrate ${project} -> github.com/${repo} (dry run: nothing is sent)`);
    out(`labels (created if missing): ${labels.join(', ')}`);
    out(`issue templates (added if missing, committed): ${ISSUE_TEMPLATES.map((f) => `.github/ISSUE_TEMPLATE/${f}`).join(', ')}`);
    let open = 0;
    let closed = 0;
    for (const n of pending) {
      const i = issues.get(n.key);
      const moved = store.meta.get(mapKey(n.key));
      i.state === 'closed' ? closed++ : open++;
      out(`${n.key.padEnd(10)} ${i.state.padEnd(6)} ${moved ? `(moved: #${moved}) ` : ''}${i.title}  [${i.labels.join(', ')}]${i.overflow ? `  (+${Object.keys(i.overflow).length} overflow section)` : ''}`);
    }
    const moved = pending.filter((n) => store.meta.get(mapKey(n.key))).length;
    out(`total: ${pending.length} tasks (${open} open, ${closed} closed), ${labels.length} labels, ${moved} already moved, ${all.length - pending.length} already on #N keys`);
    return { ...summary, dryRun: true, open, closed, labels: labels.length, moved };
  }

  if (!client) throw new Error('migrate needs a GitHub client');
  store.putProject({ ...p, config: { ...p.config, github: repo } }); // so the push below finds the repo
  // resume: issues an earlier run made carry the marker
  const unmapped = pending.filter((n) => !store.meta.get(mapKey(n.key)));
  if (unmapped.length) {
    for (const i of await client.paginate(`repos/${repo}/issues?state=all&per_page=100`)) {
      const m = markerOf(i.body);
      if (!i.pull_request && m && !store.meta.get(mapKey(m))) {
        store.meta.set(mapKey(m), i.number);
        store.meta.set(`gh:id:${project}:${i.number}`, i.id);
        summary.resumed++;
      }
    }
  }
  await gs.ensureLabels(repo, labels);
  for (const n of pending) {
    if (store.meta.get(mapKey(n.key))) continue;
    if (summary.created >= limit) break;
    const i = issues.get(n.key);
    const made = await client.send('POST', `repos/${repo}/issues`, { title: i.title, body: i.body, labels: i.labels });
    store.meta.set(mapKey(n.key), made.number);
    store.meta.set(`gh:id:${project}:${made.number}`, made.id);
    if (i.state === 'closed') {
      await client.send('PATCH', `repos/${repo}/issues/${made.number}`, { state: 'closed', state_reason: 'completed' });
      summary.closed++;
    }
    summary.created++;
    out(`${n.key} -> #${made.number}${i.state === 'closed' ? ' (closed)' : ''}`);
  }
  const left = pending.filter((n) => !store.meta.get(mapKey(n.key)));
  if (left.length) {
    out(`moved ${summary.created} this run; ${left.length} left (run again to go on)`);
    return { ...summary, left: left.length, done: false };
  }

  // every task has its issue: new keys (subtasks first: their parent's rename would rename them under its key)
  const order = pending.map((n) => n.key).sort((a, b) => (b.includes('.') - a.includes('.')) || byKey(a, b));
  for (const k of order) {
    if (!store.getNode(nodeId(project, 'task', k))) continue;
    board.renameTask(project, k, `#${store.meta.get(mapKey(k))}`, { actor: 'kotar', reason: `moved to GitHub ${repo}` });
    summary.renamed++;
  }
  // what GitHub holds is the pre-rename body (no gh:sync yet, so every task is dirty): push keys, links, sub-issues,
  // dependencies and overflow comments
  const pushed = await gs.push(project);
  summary.pushed = pushed.pushed.length;
  summary.failed = pushed.failed;
  // a task GitHub still holds in its pre-move form must not become the board: no switch until every push went up
  if (pushed.failed.length) {
    out(`${pushed.failed.length} pushes failed (${pushed.failed[0].key}: ${pushed.failed[0].error}); the board stays on its old store. Run again.`);
    return { ...summary, done: false };
  }
  // the project now reads its board from GitHub; issue templates so the GitHub UI opens issues in kotar's shape
  if (p.root && fs.existsSync(p.root)) {
    const files = [];
    const f = path.join(p.root, '.claude', 'kotar.md');
    const before = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
    const after = setStoreLines(before, repo);
    if (after !== before) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, after);
      files.push('.claude/kotar.md');
    }
    const templates = addIssueTemplates(p.root);
    if (templates.length) {
      summary.templates = templates;
      out(`issue templates added: ${templates.join(', ')}`);
    }
    files.push(...templates);
    if (files.length && commit) {
      const msg = files.includes('.claude/kotar.md') ? `kotar: the board moves to GitHub Issues (Store: github, ${repo})` : 'kotar: GitHub issue templates for the board';
      try {
        execFileSync('git', ['-C', p.root, 'add', '--', ...files], { stdio: 'ignore' });
        execFileSync('git', ['-C', p.root, 'commit', '-q', '-m', msg, '--', ...files], { stdio: 'ignore' });
        summary.committed = true;
      } catch (e) { summary.committed = `not committed: ${e.message.split('\n')[0]}`; }
    }
  }
  store.putProject({ ...store.project(project), config: { ...store.project(project).config, store: 'github', github: repo } });
  out(`done: ${summary.created} created this run, ${summary.renamed} renamed to #N, ${summary.pushed} pushed`);
  return { ...summary, done: true };
}

// The command line: <project> and known flags only (a typo or a bad --limit runs nothing).
export function parseArgs(argv) {
  const out = { project: null, repo: undefined, db: undefined, dryRun: false, limit: Infinity, now: null };
  const VALUE = ['--repo', '--limit', '--db'];
  const FLAG = ['--dry-run', '--status', '--pull', '--push', '--retry-links'];
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    let v;
    if (a.startsWith('--') && a.includes('=')) [a, v] = [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)];
    if (VALUE.includes(a)) {
      v ??= argv[++i];
      if (v === undefined || v === '' || v.startsWith('--')) throw new Error(`${a} needs a value`);
      if (a === '--limit') {
        if (!/^\d+$/.test(v)) throw new Error(`--limit must be a whole number, not "${v}"`);
        out.limit = Number(v);
      } else out[a.slice(2)] = v;
    } else if (FLAG.includes(a)) {
      if (v !== undefined) throw new Error(`${a} takes no value`);
      if (a === '--dry-run') out.dryRun = true;
      else if (out.now) throw new Error('one of --status, --pull, --push, --retry-links');
      else out.now = a.slice(2);
    } else if (a.startsWith('-')) throw new Error(`unknown option ${a}`);
    else if (out.project) throw new Error(`one project, not "${out.project}" and "${a}"`);
    else out.project = a;
  }
  if (!out.project) throw new Error('a project is needed');
  if (out.repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(out.repo)) throw new Error(`--repo must be owner/repo, not "${out.repo}"`);
  if (out.now && (out.dryRun || out.limit !== Infinity || out.repo !== undefined)) throw new Error(`--${out.now} goes alone (the repo comes from .claude/kotar.md)`);
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) {
    console.error(`${e.message}\nusage: migrate.mjs <project> [--repo owner/repo] [--dry-run] [--limit N] [--db file] | <project> --status|--pull|--push`);
    process.exit(2);
  }
  const store = openStore(o.db);
  if (o.now) {
    const gs = boardService(store, { github: { log: (m) => console.error(m) } }).github;
    if (o.now !== 'status' && !gs.on(o.project)) {
      console.error(`${o.project} is not on Store: github (.claude/kotar.md)`);
      process.exit(1);
    }
    const run = { status: () => gs.status(o.project), pull: () => gs.pull(o.project), push: () => gs.push(o.project), 'retry-links': () => gs.retryLinks(o.project) };
    console.log(JSON.stringify(await run[o.now](), null, 1));
    process.exit(0);
  }
  const client = o.dryRun ? undefined : ghClient({ log: (m) => console.log(m) });
  const r = await migrate(store, o.project, { repo: o.repo, dryRun: o.dryRun, limit: o.limit, client });
  if (!o.dryRun) console.log(JSON.stringify(r));
  if (!o.dryRun && !r.done) process.exitCode = 3;
}
