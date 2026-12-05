// node --experimental-sqlite --no-warnings app/store/store.test.mjs
import assert from 'assert';
import { openStore, nodeId, Conflict, diff } from './store.mjs';

assert.deepEqual(diff({ a: 1, b: [1] }, { a: 1, b: [2], c: 'x' }), { b: [2], c: 'x' });
assert.deepEqual(diff({ a: 1 }, {}), { a: null });

const s = openStore(':memory:', { host: 'test' });
s.putProject({ id: 'p', name: 'P', board_dir: 'vault/' });
assert.equal(s.project('p').board_dir, 'vault/');

const t = s.putNode({ project: 'p', kind: 'task', key: 'BUG-001', props: { status: 'new', title: 'x' } });
assert.equal(t.id, nodeId('p', 'task', 'BUG-001'));
assert.equal(t.ver, 1);

// same props: no new version, no event
const n0 = s.eventsSince(0).length;
assert.equal(s.putNode({ project: 'p', kind: 'task', key: 'BUG-001', props: { status: 'new', title: 'x' } }).ver, 1);
assert.equal(s.eventsSince(0).length, n0);

// patch with the right version, then a stale one
const t2 = s.patchNode(t.id, { status: 'queued', title: null }, { actor: 'ui', ver: 1 });
assert.deepEqual(t2.props, { status: 'queued' });
assert.equal(t2.ver, 2);
assert.throws(() => s.patchNode(t.id, { status: 'running' }, { ver: 1 }), Conflict);
assert.equal(s.getNode(t.id).props.status, 'queued'); // the refused write left nothing

const last = s.eventsSince(0).at(-1);
assert.equal(last.op, 'node.patch');
assert.equal(last.actor, 'ui');
assert.deepEqual(last.patch, { status: 'queued', title: null });

// edges
const area = s.putNode({ project: 'p', kind: 'area', key: 'UI' });
s.link(t.id, area.id, 'in_area');
s.link(t.id, area.id, 'in_area'); // no duplicate event
assert.equal(s.eventsSince(0).filter((e) => e.op === 'edge.put').length, 1);
s.setLinks(t.id, 'touches', ['p:file:a.gd', 'p:file:b.gd']);
s.setLinks(t.id, 'touches', ['p:file:b.gd']);
assert.deepEqual(s.edgesFrom(t.id, 'touches').map((e) => e.dst), ['p:file:b.gd']);
assert.equal(s.edgesTo(area.id, 'in_area')[0].src, t.id);

// a failing transaction rolls back every write in it
assert.throws(() => s.tx(() => {
  s.patchNode(t.id, { status: 'running' });
  throw new Error('boom');
}));
assert.equal(s.getNode(t.id).props.status, 'queued');

// delete removes its edges; export holds what is left
s.delNode(area.id);
assert.equal(s.edgesFrom(t.id, 'in_area').length, 0);
const ex = s.exportProject('p');
assert.deepEqual(ex.nodes.map((n) => n.key), ['BUG-001']);
assert.equal(ex.edges.length, 1);
console.log('store ok');
