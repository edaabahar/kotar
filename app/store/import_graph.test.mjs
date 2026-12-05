// node --experimental-sqlite --no-warnings app/store/import_graph.test.mjs
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { openStore } from './store.mjs';
import { importGraph } from './import_graph.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kotar-graph-'));
const w = (p, t) => {
  fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
  fs.writeFileSync(path.join(root, p), t);
};
w('.claude/kotar.md', '## Board\n- Board folder: `vault/`\n\n## Code graph\n- Languages: js\n- Tests: test/\n');
w('src/price.mjs', 'export function price(x) { return x * 2; }\n');
w('src/shop.mjs', "import { price } from './price.mjs';\nexport function shop() { return price(1); }\n");
w('test/shop.test.mjs', "import { shop } from '../src/shop.mjs';\nshop();\n");
execFileSync('git', ['init', '-q', root]);

const s = openStore(':memory:', { host: 'test' });
const g1 = await importGraph(s, { root, project: 'p' });
assert.equal(g1.counts.files, 3);
assert.deepEqual(s.edgesFrom('p:file:src/shop.mjs', 'depends').map((e) => e.dst), ['p:file:src/price.mjs']);
assert.deepEqual(s.edgesFrom('p:file:test/shop.test.mjs', 'covers').map((e) => e.dst), ['p:file:src/shop.mjs']);

// a lesson in the file's code note becomes a node linked to the file
const { notePath, MARKER } = await import('../../graph/notes.mjs');
const { buildGraph } = await import('../../graph/core.mjs');
const g = buildGraph();
const note = notePath(g, g.byFile['src/price.mjs']);
fs.mkdirSync(path.dirname(note), { recursive: true });
fs.writeFileSync(note, `# x\n${MARKER}\n## Notlar\n- 2026-01-01: prices round down, never up\n`);
const g2 = await importGraph(s, { root, project: 'p' });
assert.equal(g2.counts.lessons, 1);
assert.equal(s.edgesTo('p:file:src/price.mjs', 'lesson_of')[0].src, 'p:lesson:src/price.mjs#1');
fs.writeFileSync(note, `# x\n${MARKER}\n## Notlar\n`);
await importGraph(s, { root, project: 'p' });
assert.equal(s.getNode('p:lesson:src/price.mjs#1'), null); // removed from the note, removed here
fs.rmSync(root, { recursive: true, force: true });
console.log('import graph ok');
