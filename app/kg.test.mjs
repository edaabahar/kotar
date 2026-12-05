// node --experimental-sqlite --no-warnings app/kg.test.mjs
import assert from 'assert';
import { openStore } from './store/store.mjs';
import { boardService } from './board.mjs';
import { kgService } from './kg.mjs';

const s = openStore(':memory:', { host: 'test' });
s.putProject({ id: 'p' });
const b = boardService(s);
const kg = kgService(s);
b.taskCreate('p', { kind: 'bug', title: 'Wrong price on the storage screen', area: 'Shop', files: ['ui/shop_panel.gd'] });
b.taskCreate('p', { kind: 'bug', title: 'Shop panel overlaps', area: 'Shop', files: ['ui/shop_panel.gd', 'ui/theme.tres'] });
b.taskCreate('p', { kind: 'enh', title: 'Colour palette', area: 'Art', files: ['art/palette.png'] });

const o = kg.open('p', 'price storage screen');
assert.equal(o.seeds[0].label, 'BUG-001 Wrong price on the storage screen [new]');
assert.equal(o.seeds[0].hops.touches, 1);
const h1 = o.seeds[0].h;

// expand the task's files, then who else touches that file
const st = kg.steer(o.search, { keep: [h1], expand: { [h1]: ['touches'] } });
assert.deepEqual(st.frontier.map((f) => f.label), ['ui/shop_panel.gd']);
const file = st.frontier[0].h;
const st2 = kg.steer(o.search, { expand: { [file]: ['touches<'] } });
assert.deepEqual(st2.frontier.map((f) => f.label), ['BUG-002 Shop panel overlaps [new]']); // BUG-001 already seen
assert.equal(kg.get(o.search, file).kind, 'file');
assert.deepEqual(kg.path(o.search, h1, st2.frontier[0].h).path.length, 3);

// feedback: the walked edges into kept/useful nodes gain weight
const r = kg.close(o.search, { useful: [file, st2.frontier[0].h] });
assert.equal(r.edgesMoved, 2);
assert.equal(s.edgesFrom('p:task:BUG-001', 'touches')[0].weight, 1.1);
assert.equal(s.eventsSince(0, 1e9).at(-1).op, 'kg.search');
assert.throws(() => kg.steer(o.search, {}), /no search/);

// write-back: a lesson on a file and a link between two tasks
const o3 = kg.open('p', 'ui/shop_panel.gd');
const f3 = o3.seeds.find((x) => x.kind === 'file').h;
const t3 = kg.steer(o3.search, { expand: { [f3]: ['touches<'] } }).frontier.map((x) => x.h);
assert.equal(kg.close(o3.search, { lesson: { h: f3, text: 'the panel reads prices from the theme' }, link: [{ from: t3[0], to: t3[1], kind: 'relates' }] }).wrote, 2);
assert.match(kg.open('p', 'theme prices panel').seeds.map((x) => x.label).join('|'), /lesson ui\/shop_panel.gd: the panel reads prices/);
assert.equal(s.edgesFrom('p:task:BUG-001', 'relates').length + s.edgesFrom('p:task:BUG-002', 'relates').length, 1);

// budget: past it the answer says stop, with the best nodes
const o2 = kg.open('p', 'shop', { budget: 1 });
const st3 = kg.steer(o2.search, { expand: { [o2.seeds[0].h]: [] } });
assert.equal(st3.stop, true);
assert.ok(st3.best.length > 0);
console.log('kg ok');
