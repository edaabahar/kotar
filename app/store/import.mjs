// Imports a project's kotar vault (tasks, areas, principles, files they touch) into the store. Reads the vault only.
// Usage: node --experimental-sqlite app/store/import.mjs <repo root> [--project <id>] [--db <file>] [--dry-run]
// Re-running is safe: unchanged notes write nothing, changed ones become node.patch events.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { openStore, nodeId } from './store.mjs';
import { parseTask, parseArea } from './vault.mjs';
import { logFile } from '../../skills/kotar/scripts/timelog.mjs';

const TASK_DIRS = ['Bugs', 'Enhancements', 'Experiments'];
const AREA_DIRS = ['Areas', 'Alanlar'];
const STATUSES = new Set(['new', 'queued', 'hold', 'running', 'merge-pending', 'done', 'stuck']);

export const boardDir = (config) => config.match(/Board folder:\s*`([^`$]+)`/)?.[1];

const mdFiles = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort() : []);

export function importVault(store, { root, project = path.basename(root), actor = 'import' }) {
  const config = fs.readFileSync(path.join(root, '.claude', 'kotar.md'), 'utf8');
  const board = boardDir(config);
  if (!board) throw new Error(`${root}: no "Board folder:" in .claude/kotar.md`);
  const dir = path.join(root, board);
  const warnings = [];
  const counts = { tasks: 0, areas: 0, principles: 0, files: 0, edges: 0 };
  const id = (kind, key) => nodeId(project, kind, key);

  store.tx(() => {
    store.putProject({ id: project, name: project, root, board_dir: board }, { actor });

    const areaNames = new Set();
    for (const sub of AREA_DIRS) {
      for (const f of mdFiles(path.join(dir, sub))) {
        const a = parseArea(fs.readFileSync(path.join(dir, sub, f), 'utf8'), `${sub}/${f}`);
        areaNames.add(a.name);
        store.putNode({ project, kind: 'area', key: a.name, props: a.props }, { actor });
        counts.areas++;
        a.principles.forEach((p, i) => {
          const key = `${a.name}#${i + 1}`;
          store.putNode({ project, kind: 'principle', key, props: { kind: p.kind, text: p.text, area: a.name } }, { actor });
          store.link(id('principle', key), id('area', a.name), 'of_area', { actor });
          counts.principles++;
          for (const t of p.for) store.link(id('task', t), id('principle', key), 'evidence_for', { actor });
          for (const t of p.against) store.link(id('task', t), id('principle', key), 'evidence_against', { actor });
        });
      }
    }

    const tasks = [];
    for (const sub of TASK_DIRS) {
      for (const f of mdFiles(path.join(dir, sub))) {
        const t = parseTask(fs.readFileSync(path.join(dir, sub, f), 'utf8'), `${sub}/${f}`);
        if (!t) continue;
        if (!STATUSES.has(t.props.status)) warnings.push(`${t.id}: unknown status "${t.props.status}"`);
        if (t.props.area && !areaNames.has(t.props.area)) warnings.push(`${t.id}: area "${t.props.area}" has no area note`);
        const twin = tasks.find((x) => x.id === t.id);
        if (!twin) tasks.push(t);
        else if (!t.hasFront || !twin.hasFront) {
          // a report or analysis note sharing the task's ID: the note with frontmatter is the task, the other a doc
          const [task, doc] = twin.hasFront ? [twin, t] : [t, twin];
          task.props.docs = [...(task.props.docs ?? []), doc.props.file];
          if (task !== twin) tasks[tasks.indexOf(twin)] = task;
        } else warnings.push(`${t.id}: two notes (${twin.props.file}, ${t.props.file}); kept the first`);
      }
    }
    const known = new Set(tasks.map((t) => t.id));
    const files = new Set();
    for (const t of tasks) {
      const tid = id('task', t.id);
      // Notes from before `approved:` existed: a plan that already got past `new` was approved the old way.
      if (t.props.sections?.Plan && !t.props.approved && t.props.status !== 'new') t.props.approved = 'imported';
      store.putNode({ project, kind: 'task', key: t.id, props: t.props }, { actor });
      counts.tasks++;
      if (t.props.area) store.setLinks(tid, 'in_area', [id('area', t.props.area)], { actor });
      for (const [kind, list] of [['blocked_by', t.blockedBy], ['grouped_with', t.group], ['relates', t.related]]) {
        const missing = list.filter((x) => !known.has(x));
        if (missing.length && kind !== 'relates') warnings.push(`${t.id}: ${kind} names missing ${missing.join(', ')}`);
        store.setLinks(tid, kind, list.filter((x) => known.has(x)).map((x) => id('task', x)), { actor });
      }
      for (const p of t.files) {
        // a file node may already carry the code graph's props (import_graph.mjs): create it, never reset it
        if (!files.has(p) && !store.getNode(id('file', p))) store.putNode({ project, kind: 'file', key: p, props: {} }, { actor });
        files.add(p);
      }
      store.setLinks(tid, 'touches', t.files.map((p) => id('file', p)), { actor });
    }
    counts.files = files.size;

    // Time marks from <git common dir>/kotar/time.jsonl, once each (same task, phase and time).
    let file = null;
    try { file = logFile(root); } catch { /* not a git repo */ }
    if (file && fs.existsSync(file)) {
      const seen = new Set(store.eventsOf(project, 'time.mark').map((e) => `${e.node} ${e.patch.phase} ${e.patch.at}`));
      for (const m of fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))) {
        const node = id('task', m.id);
        if (!known.has(m.id) || seen.has(`${node} ${m.phase} ${m.at}`)) continue;
        store.record(project, node, 'time.mark', { phase: m.phase, at: m.at }, { actor });
        counts.marks = (counts.marks ?? 0) + 1;
      }
    }
  });
  counts.edges = store.exportProject(project).edges.length;
  return { project, board, counts, warnings };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(name);
    return i < 0 ? undefined : args.splice(i, 2)[1];
  };
  const dry = args.includes('--dry-run');
  const project = opt('--project');
  const db = dry ? ':memory:' : opt('--db');
  const root = args.find((a) => !a.startsWith('--'));
  if (!root) throw new Error('usage: import.mjs <repo root> [--project <id>] [--db <file>] [--dry-run]');
  const store = openStore(db);
  const r = importVault(store, { root: path.resolve(root), ...(project && { project }) });
  const byStatus = {};
  for (const n of store.nodes(r.project, 'task')) byStatus[n.props.status] = (byStatus[n.props.status] ?? 0) + 1;
  console.log(JSON.stringify({ ...r, byStatus, warnings: r.warnings.length, events: store.eventsSince(0, 1e9).length, dry }, null, 1));
  for (const w of r.warnings) console.error(`warn: ${w}`);
  store.close();
}
