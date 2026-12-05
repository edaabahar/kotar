// node --experimental-sqlite --no-warnings app/store/import.test.mjs
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { openStore } from './store.mjs';
import { importVault } from './import.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kotar-import-'));
const w = (p, t) => {
  fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
  fs.writeFileSync(path.join(root, p), t);
};
w('.claude/kotar.md', '## Board\n- Board folder: `vault/`\n');
w('vault/Alanlar/UI.md', '# UI\n\nYollar: `ui/`\n\n## İlkeler\n- hipotez: Small is fine (lehine: BUG-001)\n');
w('vault/Bugs/Bugs.md', '# Bugs\n\nindex');
w('vault/Bugs/BUG-001 a.md', '---\ndurum: bitti\nalan: UI\nbekliyor: []\n---\n# BUG-001 A\n\n## Dosyalar\n`ui/a.gd`\n\n## Plan\nold plan\n');
execFileSync('git', ['init', '-q', root]);
w('.git/kotar/time.jsonl', ['plan', 'develop', 'done'].map((phase, i) => JSON.stringify({ at: `2026-01-01T00:0${i}:00Z`, id: 'BUG-001', phase })).join('\n') + '\n');
w('vault/Bugs/BUG-001 rapor.md', '# BUG-001 A report\n\ntext');
w('vault/Bugs/BUG-002 b.md', '---\nstatus: queued\narea: UI\nblockedBy: ["[[BUG-001 a]]", "[[BUG-999 gone]]"]\n---\n# BUG-002 B\n\n## Files\n`ui/a.gd`, `ui/b.gd`\n');

const s = openStore(':memory:', { host: 'test' });
const r = importVault(s, { root, project: 'p' });
assert.deepEqual(r.counts, { tasks: 2, areas: 1, principles: 1, files: 2, edges: 9, marks: 3 });
assert.deepEqual(r.warnings, ['BUG-002: blocked_by names missing BUG-999']);
assert.equal(s.getNode('p:task:BUG-001').props.status, 'done');
assert.deepEqual(s.getNode('p:task:BUG-001').props.docs, ['Bugs/BUG-001 rapor.md']);
assert.deepEqual(s.edgesFrom('p:task:BUG-002', 'blocked_by').map((e) => e.dst), ['p:task:BUG-001']);
assert.deepEqual(s.edgesTo('p:file:ui/a.gd', 'touches').map((e) => e.src).sort(), ['p:task:BUG-001', 'p:task:BUG-002']);
assert.equal(s.edgesFrom('p:task:BUG-001', 'evidence_for')[0].dst, 'p:principle:UI#1');
assert.equal(s.getNode('p:task:BUG-001').props.approved, 'imported'); // a plan past `new`, from before approvals
assert.equal(s.getNode('p:task:BUG-002').props.approved, undefined);
assert.equal(s.eventsOf('p', 'time.mark').length, 3);

// a re-import keeps what the code graph wrote on a file node
s.patchNode('p:file:ui/a.gd', { class: 'A' });
importVault(s, { root, project: 'p' });
assert.equal(s.getNode('p:file:ui/a.gd').props.class, 'A');

// re-import of an unchanged vault writes no events; a changed note writes one patch
const n = s.eventsSince(0, 1e9).length;
importVault(s, { root, project: 'p' });
assert.equal(s.eventsSince(0, 1e9).length, n + 1); // only project.put repeats
w('vault/Bugs/BUG-002 b.md', '---\nstatus: running\narea: UI\nblockedBy: ["[[BUG-001 a]]"]\n---\n# BUG-002 B\n\n## Files\n`ui/a.gd`, `ui/b.gd`\n');
importVault(s, { root, project: 'p' });
const patch = s.eventsSince(n + 1, 1e9).find((e) => e.op === 'node.patch');
assert.deepEqual(patch.patch, { status: 'running' });
fs.rmSync(root, { recursive: true, force: true });
console.log('import ok');
