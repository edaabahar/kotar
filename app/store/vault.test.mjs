// node app/store/vault.test.mjs
import assert from 'assert';
import { frontmatter, sections, parseTask, parseArea, filePaths } from './vault.mjs';

const en = `---
status: running
priority: medium
area: Mimari
size: M
blockedBy: ["[[ENH-154 split]]", "[[BUG-003 x]]"]
needs: []
exclusive: false
waiting:
nudges: 0
group:
  - "[[ENH-190 other]]"
---
# ENH-188 \`home.gd\` second split

Area: [[Mimari]] · Analysis: [[ENH-188 analysis]]

## Request
Split it.

## Files
- \`scenes/home.gd\`, \`systems/\`
- see https://x.y/z

## Plan
Do it.
`;

const fm = frontmatter(en);
assert.equal(fm.status, 'running');
assert.deepEqual(fm.needs, []);
assert.equal(fm.exclusive, false);
assert.equal(fm.waiting, '');
assert.equal(fm.nudges, 0);
assert.deepEqual(fm.group, ['[[ENH-190 other]]']);

const t = parseTask(en, 'ENH-188 x.md');
assert.equal(t.id, 'ENH-188');
assert.equal(t.props.kind, 'enh');
assert.equal(t.props.title, '`home.gd` second split');
assert.equal(t.props.size, 'M');
assert.equal(t.props.exclusive, false);
assert.equal(t.props.needs, undefined); // empty list dropped
assert.deepEqual(t.blockedBy, ['ENH-154', 'BUG-003']);
assert.deepEqual(t.group, ['ENH-190']);
assert.deepEqual(t.files, ['scenes/home.gd', 'systems/']);
assert.deepEqual(t.related.sort(), ['BUG-003', 'ENH-154', 'ENH-190'].sort());
assert.equal(t.props.sections.Plan, 'Do it.');

const tr = `---
durum: bitti
oncelik: yuksek
alan: Proje
oturum: local_x
bekliyor: ["[[BUG-040 iskelet]]"]
---
# BUG-001 Tema kartı

## Belirti
Resim boş.

## Dosyalar
\`frontend/src/a.js\`

## Sonuç
Düzeldi.
`;
const b = parseTask(tr);
assert.equal(b.props.status, 'done');
assert.equal(b.props.priority, 'high');
assert.equal(b.props.area, 'Proje');
assert.equal(b.props.session, 'local_x');
assert.deepEqual(b.blockedBy, ['BUG-040']);
assert.equal(b.props.sections.Symptom, 'Resim boş.');
assert.equal(b.props.sections.Result, 'Düzeldi.');
assert.deepEqual(b.files, ['frontend/src/a.js']);

assert.equal(parseTask('# Bugs\n\nindex note'), null);
assert.deepEqual(Object.keys(sections('## A\nx\n## A\ny')), ['_intro', 'A']);
assert.deepEqual(filePaths('`a.gd` and `not-a-path` and `x/y`'), ['a.gd', 'x/y']);

const area = parseArea(`# API

Sunucu. Yollar: \`backend/app/api.py\`, \`main.py\`

## İlkeler
- yasa: Model süreçte yüklenmez.
- hipotez: Kuyruk yeter (lehine: BUG-010, BUG-011)
`, 'API.md');
assert.equal(area.name, 'API');
assert.deepEqual(area.props.paths, ['backend/app/api.py', 'main.py']);
assert.equal(area.principles.length, 2);
assert.equal(area.principles[0].kind, 'law');
assert.deepEqual(area.principles[1].for, ['BUG-010', 'BUG-011']);
console.log('vault ok');
