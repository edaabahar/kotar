// Brings a project's code graph into the store: a `file` node per script (its class, test flag), `depends` edges
// (file → file it uses), `covers` edges (test file → file it uses), and the hand-written Notlar of each file's code
// note as `lesson` nodes (`lesson_of` → file). Task → file `touches` edges come from the board import, so a graph
// search walks from a symptom to its files, their lessons, their tests and the other tasks that touched them.
// Usage: node --experimental-sqlite --no-warnings app/store/import_graph.mjs <repo root> [--project <id>] [--db <file>]
import path from 'path';
import { fileURLToPath } from 'url';
import { openStore, nodeId } from './store.mjs';

// The graph modules read their root when loaded, so the root is set first and they are imported after.
export async function importGraph(store, { root, project = path.basename(root), actor = 'import' }) {
  process.env.KOTAR_ROOT = root;
  const { buildGraph } = await import('../../graph/core.mjs');
  const { notePath, readManualNotes } = await import('../../graph/notes.mjs');
  const g = buildGraph();
  const id = (kind, key) => nodeId(project, kind, key);
  const counts = { files: 0, depends: 0, covers: 0, lessons: 0 };
  store.tx(() => {
    for (const n of Object.values(g.nodes)) {
      const fid = id('file', n.file);
      const cur = store.getNode(fid)?.props ?? {};
      store.putNode({ project, kind: 'file', key: n.file, props: { ...cur, class: n.name, test: !!n.isTest } }, { actor });
      counts.files++;
      const used = [...(g.uses[n.name] ?? [])].map((u) => g.nodes[u]?.file).filter(Boolean).map((f) => id('file', f));
      store.setLinks(fid, n.isTest ? 'covers' : 'depends', used, { actor });
      counts[n.isTest ? 'covers' : 'depends'] += used.length;
      // Lessons: the note's list items under the marker, one node each, keyed by file and position.
      const lines = readManualNotes(notePath(g, n.name)).split('\n').map((l) => l.trim()).filter((l) => l.startsWith('- '));
      const keep = new Set();
      lines.forEach((l, i) => {
        const key = `${n.file}#${i + 1}`;
        keep.add(id('lesson', key));
        store.putNode({ project, kind: 'lesson', key, props: { text: l.slice(2), file: n.file, source: 'note' } }, { actor });
        store.setLinks(id('lesson', key), 'lesson_of', [fid], { actor });
        counts.lessons++;
      });
      // a lesson removed from the note goes from the store too (lessons written by searches stay)
      for (const e of store.edgesTo(fid, 'lesson_of')) {
        const l = store.getNode(e.src);
        if (l?.props.source === 'note' && !keep.has(e.src)) store.delNode(e.src, { actor });
      }
    }
  });
  return { project, counts };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const opt = (name) => (args.includes(name) ? args.splice(args.indexOf(name), 2)[1] : undefined);
  const project = opt('--project');
  const store = openStore(opt('--db'));
  const root = path.resolve(args[0] ?? '');
  console.log(JSON.stringify(await importGraph(store, { root, ...(project && { project }) })));
  store.close();
}
