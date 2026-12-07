// node --experimental-sqlite --no-warnings app/github/map.test.mjs : task <-> issue mapping (pure).
import assert from 'assert';
import { toIssue, fromIssue, issueHash, labelColour, overflowComments, overflowOf, isOverflowComment, OVERFLOW, BODY_MAX, oldKey, markerOf } from './map.mjs';

const back = (i, prev, over) => fromIssue({ ...i, labels: i.labels.map((name) => ({ name })) }, prev, over);

// every field survives task -> issue -> task
const full = {
  key: '#12',
  props: {
    kind: 'bug', title: 'Price wrong -- again', status: 'stuck', stuck: 'question', priority: 'high', size: 'M', risk: 'high', area: 'Shop',
    approved: '2026-12-01T10:00:00.000Z (auto)', labels: ['good first issue', 'wontfix'],
    sections: { Guidance: 'ask first\n', Symptom: 'it shows 0 <!-- not a comment end -->', Plan: 'Fix it.\n\n## Steps inside a plan\n1. a', 'Kök neden': 'tahmin', Time: '' },
    files: 'x', needs: ['gpu'], exclusive: true, model: 'opus', short: 'Intent: x', budget: 3, waiting: 'plan', started: '2026-12-02', session: 'local_1',
    branch: 'claude/bug', retries: 1, nudges: 2, created: '2026-11-30T00:00:00Z', origin: 'mac', alias: ['BUG-084'], lastReason: 'a--b-->c', blockedBy: ['old'],
    claim: { session: 'local_9', role: 'developer', since: 'x' },
  },
  links: { touches: ['ui/shop.gd', 'a:b.gd'], blocked_by: ['#3'], relates: ['#4', '#5'], grouped_with: ['#6'] },
};
const issue = toIssue(full);
assert.equal(issue.title, 'Price wrong -- again');
assert.equal(issue.state, 'open');
assert.deepEqual(issue.labels, ['area: Shop', 'bug', 'good first issue', 'plan: approved', 'priority: high', 'risk: high', 'size: M', 'status: stuck', 'stuck: question', 'wontfix']);
assert.match(issue.body, /^<!-- kotar:sec=Symptom -->\n## Symptom\n/); // a section marker, then the heading; fixed order: Symptom before Plan before Guidance, then the task's own
assert.ok(issue.body.indexOf('## Plan') < issue.body.indexOf('## Guidance') && issue.body.indexOf('## Time') < issue.body.indexOf('## Kök neden'));
assert.match(issue.body, /<!-- kotar:key=BUG-084 -->/);
assert.equal(issue.body.match(/-->/g).length, 3 + 5); // the key marker, the hidden block, Symptom's own text, 5 section markers
assert.doesNotMatch(issue.body.slice(issue.body.indexOf('<!-- kotar {') + 11, -4), /--/); // no `--` inside the hidden JSON
const rt = back(issue);
const { claim, ...want } = full.props;
assert.deepStrictEqual(rt.props, want); // claims stay local
assert.deepStrictEqual(rt.links, { touches: ['a:b.gd', 'ui/shop.gd'], blocked_by: ['#3'], relates: ['#4', '#5'], grouped_with: ['#6'] });
assert.equal(issueHash(toIssue({ ...full, props: rt.props, links: rt.links })), issueHash(issue));

// done closes; a subtask keeps sub and parent; a pre-move key is the marker
const done = toIssue({ key: 'ENH-007.1', props: { kind: 'enh', sub: 'fix', parent: 'ENH-007', title: 'Fix', status: 'done', priority: 'low', area: '', sections: {} }, links: {} });
assert.equal(done.state, 'closed');
assert.equal(done.state_reason, 'completed');
assert.deepEqual(done.labels, ['enhancement', 'priority: low', 'status: done']);
assert.match(done.body, /kotar:key=ENH-007\.1/);
assert.deepStrictEqual(back(done).props, { kind: 'enh', sub: 'fix', parent: 'ENH-007', title: 'Fix', status: 'done', priority: 'low', sections: {} });
assert.equal(oldKey({ key: '#5', props: {} }), null);
assert.equal(oldKey({ key: '#5', props: { alias: ['BUG-001', 'BUG-084'] } }), 'BUG-084');

// GitHub edits: labels, closed, reopened, CRLF bodies, unknown labels kept
const base = { key: '#2', props: { kind: 'enh', title: 'T', status: 'running', priority: 'medium', area: 'UI', sections: { Request: 'r', Plan: 'p' }, approved: 'x' }, links: {} };
const i2 = toIssue(base);
const edited = fromIssue({ ...i2, body: i2.body.replace(/\n/g, '\r\n').replace('## Plan\r\np', '## Plan\r\np2'), labels: ['enhancement', 'status: running', 'priority: urgent', 'area: UI', 'design'] });
assert.equal(edited.props.priority, 'urgent');
assert.equal(edited.props.sections.Plan, 'p2');
assert.equal(edited.props.approved, undefined); // label removed: approval gone
assert.deepEqual(edited.props.labels, ['design']);
assert.equal(fromIssue({ ...i2, state: 'closed' }).props.status, 'done');
const reopened = fromIssue({ ...toIssue({ ...base, props: { ...base.props, status: 'done' } }), state: 'open' });
assert.deepEqual([reopened.props.status, reopened.props.stuck], ['stuck', 'user']);

// an issue a person made on GitHub: no hidden block, text before a heading is the Request
const web = fromIssue({ title: 'Dogs bark', body: 'They bark at night.\r\n\r\n## Guidance\r\nnot urgent\r\n', labels: [{ name: 'bug' }], state: 'open', created_at: '2026-12-07T09:00:00Z' });
assert.deepStrictEqual(web.props, { kind: 'bug', title: 'Dogs bark', status: 'new', sections: { Request: 'They bark at night.', Guidance: 'not urgent' }, created: '2026-12-07T09:00:00Z', origin: 'github' });

// a body past GitHub's limit: the longest section goes to overflow comments and comes back
const huge = { key: '#9', props: { kind: 'enh', title: 'Big', status: 'done', sections: { Request: 'small', Plan: 'x'.repeat(150_000) } }, links: {} };
const hi = toIssue(huge);
assert.ok(hi.body.length < BODY_MAX);
assert.match(hi.body, new RegExp(`## Plan\\n${OVERFLOW}`));
const cs = overflowComments(hi.overflow);
assert.equal(cs.length, 3);
assert.ok(cs.every((c) => c.length < BODY_MAX && isOverflowComment(c)));
assert.equal(isOverflowComment('a user comment'), false);
assert.deepStrictEqual(back(hi, null, overflowOf(cs.map((body) => ({ body })))).props, huge.props);

// review 6: a section quoting a later or earlier heading stays whole
const quoting = { key: '#20', props: { kind: 'enh', title: 'Q', status: 'new', sections: {
  Plan: 'Steps:\n## Tests\nnot the Tests section\n## Guidance\nnor this', Tests: 'Run: x\n## Plan\nquoted', Guidance: 'g' } }, links: {} };
assert.deepStrictEqual(back(toIssue(quoting)).props.sections, quoting.props.sections);
// second review 3: (a) a heading of a section the task does not have; (b) the last section quoting its own heading
const noResult = { key: '#22', props: { kind: 'enh', title: 'R', status: 'new', sections: { Plan: 'a\n## Result\nb' } }, links: {} };
assert.deepStrictEqual(back(toIssue(noResult)).props.sections, { Plan: 'a\n## Result\nb' });
const ownHeading = { key: '#23', props: { kind: 'enh', title: 'T', status: 'new', sections: { Plan: 'p', Tests: 'x\n## Tests\ny' } }, links: {} };
assert.deepStrictEqual(back(toIssue(ownHeading)).props.sections, { Plan: 'p', Tests: 'x\n## Tests\ny' });
// a section name with spaces, dashes and Turkish letters survives its marker
const named = { key: '#24', props: { kind: 'enh', title: 'N', status: 'new', sections: { 'Kök neden -- tahmin (locate pass)': 'k' } }, links: {} };
assert.deepStrictEqual(back(toIssue(named)).props.sections, named.props.sections);
// a body without section markers (written on GitHub) splits on its headings
assert.deepEqual(fromIssue({ title: 'W', body: 'top\n## Guidance\nadded\n## Plan\np', labels: [], state: 'open' }).props.sections, { Request: 'top', Guidance: 'added', Plan: 'p' });

// nit: the last marker counts (a section may quote another task's)
const quotes = toIssue({ key: 'BUG-030', props: { kind: 'bug', title: 'M', status: 'new', sections: { Symptom: 'like <!-- kotar:key=BUG-001 --> was' } }, links: {} });
assert.equal(markerOf(quotes.body), 'BUG-030');
assert.equal(back(quotes).props.sections.Symptom, 'like <!-- kotar:key=BUG-001 --> was');
// nit: only the trailing marker is the key; one quoted at the end of the last section is text
const tail = toIssue({ key: '#31', props: { kind: 'bug', title: 'M', status: 'new', sections: { Symptom: 'see <!-- kotar:key=BUG-001 -->' } }, links: {} });
assert.equal(markerOf(tail.body), null);
assert.deepStrictEqual([back(tail).props.sections.Symptom, back(tail).props.alias], ['see <!-- kotar:key=BUG-001 -->', undefined]);
// nit: two labels of one family: the one that is not the agreed value wins
const two = { ...toIssue(base), labels: ['enhancement', 'status: running', 'status: hold'] };
assert.equal(fromIssue(two, null, {}, { agreed: { status: 'running' } }).props.status, 'hold');
assert.equal(fromIssue({ ...two, labels: ['enhancement', 'status: hold', 'status: running'] }, null, {}, { agreed: { status: 'running' } }).props.status, 'hold');
// third review nit: a section line that looks like a section marker (escaped or not) stays text
const marky = { key: '#33', props: { kind: 'enh', title: 'S', status: 'new', sections: {
  Plan: 'a\n<!-- kotar:sec=Tests -->\n## Tests\nb\n\\<!-- kotar:sec=X -->\n## X', Tests: 't\n<!-- kotar:sec=Y -->\n## Y' } }, links: {} };
assert.deepStrictEqual(back(toIssue(marky)).props.sections, marky.props.sections);

// an issue opened on GitHub from kotar's issue template: the hints are not the user's text
const tpl = { title: 'Lamp flickers', labels: [{ name: 'experiment' }], state: 'open',
  body: '## Question\r\n<!-- The idea to try. -->\r\nDimmer lamps?\r\n\r\n## Measure\r\n<!-- What counts\r\nas yes. -->\r\n- Yes when: fps > 60\r\n' };
assert.deepStrictEqual([fromIssue(tpl).props.kind, fromIssue(tpl).props.sections], ['exp', { Question: 'Dimmer lamps?', Measure: '- Yes when: fps > 60' }]);
assert.deepStrictEqual(fromIssue({ ...tpl, body: '<!-- hint -->\nJust text' }).props.sections, { Request: 'Just text' });
assert.deepStrictEqual(fromIssue({ ...web, body: '## Symptom\n<!-- left as is -->\n' }).props.sections, { Symptom: '' });

assert.equal(labelColour('status: done'), '0e8a16');
assert.equal(labelColour('experiment'), 'c5def5');
assert.equal(labelColour('wontfix'), null);
console.log('map ok');
