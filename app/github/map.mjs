// Store: github, the mapping (pure): a kotar task record <-> a GitHub issue {title, body, labels, state}.
// Labels carry kind, status, stuck, priority, size, risk, area and plan approval; the body has one `## <Section>`
// per section in a fixed order, then the old-key marker and a hidden `<!-- kotar {json} -->` block with every other
// field and the links. Labels kotar does not know are kept (props.labels). See docs/github-store.md.

export const SECTION_ORDER = ['Request', 'Symptom', 'Question', 'Measure', 'Evaluation', 'Plan', 'Tests', 'Guidance', 'Result', 'Review', 'Time'];
export const KIND_LABEL = { bug: 'bug', enh: 'enhancement', exp: 'experiment' };
const LABEL_KIND = Object.fromEntries(Object.entries(KIND_LABEL).map(([k, v]) => [v, k]));
// Label families: `<prefix><value>` and the colour labels of the family get when kotar creates them.
export const FAMILIES = { status: 'status: ', stuck: 'stuck: ', priority: 'priority: ', size: 'size: ', risk: 'risk: ', area: 'area: ' };
export const APPROVED_LABEL = 'plan: approved';
const COLOURS = { kind: { bug: 'd73a4a', enhancement: 'a2eeef', experiment: 'c5def5' }, status: '0e8a16', stuck: 'b60205', priority: 'fbca04',
  size: 'bfd4f2', risk: 'e99695', area: '5319e7', plan: '1d76db' };
// Fields that live on labels or as the title / sections, and fields that never leave this machine.
const ON_ISSUE = ['kind', 'title', 'sections', 'labels', ...Object.keys(FAMILIES)];
const LOCAL_ONLY = ['claim'];
export const LINK_KINDS = ['touches', 'blocked_by', 'relates', 'grouped_with'];
export const BODY_MAX = 65536; // GitHub's limit on an issue body

export const isIssueKey = (k) => /^#\d+$/.test(k);
export const numOf = (k) => Number(String(k).slice(1));

// The colour of a label kotar creates; null for a label kotar does not own.
export function labelColour(name) {
  if (COLOURS.kind[name]) return COLOURS.kind[name];
  if (name === APPROVED_LABEL) return COLOURS.plan;
  for (const [f, pre] of Object.entries(FAMILIES)) if (name.startsWith(pre)) return COLOURS[f];
  return null;
}

// `<!-- ... -->` ends at the first `--`; JSON has `--` only inside strings, where - reads back the same.
const hide = (obj) => JSON.stringify(obj).replace(/--/g, '\\u002d\\u002d');
const MARK_RE = /<!-- kotar:key=([^ ]+) -->/g;
// The old-key marker kotar wrote (the last one: a section's own text may quote another).
export const markerOf = (body) => [...String(body ?? '').matchAll(MARK_RE)].at(-1)?.[1] ?? null;
export const OVERFLOW = '<!-- kotar:overflow -->';
const PART_RE = /^<!-- kotar:section=(.+?) part=(\d+)\/(\d+) -->\n/;
const PART_MAX = 60000;

// An overflow map {section: text} as comment bodies (each under GitHub's limit), and back from comments.
export const overflowComments = (overflow = {}) => Object.entries(overflow).flatMap(([n, t]) => {
  const chunks = [];
  for (let i = 0; i < t.length || i === 0; i += PART_MAX) chunks.push(t.slice(i, i + PART_MAX));
  return chunks.map((c, i) => `<!-- kotar:section=${n} part=${i + 1}/${chunks.length} -->\n${c}`);
});
export const isOverflowComment = (body) => PART_RE.test(String(body ?? '').replace(/\r\n/g, '\n'));
export function overflowOf(comments) {
  const parts = {};
  for (const c of comments) {
    const b = String(c.body ?? c).replace(/\r\n/g, '\n');
    const m = b.match(PART_RE);
    if (m) (parts[m[1]] ??= [])[Number(m[2]) - 1] = b.slice(m[0].length);
  }
  return Object.fromEntries(Object.entries(parts).map(([n, a]) => [n, a.join('')]));
}
const HIDDEN_OPEN = '<!-- kotar {';

// The key the task had before it moved (for the `kotar:key=` marker): its key while not #N, else its last alias.
export const oldKey = (rec) => (isIssueKey(rec.key) ? [...(rec.props.alias ?? [])].reverse().find((k) => !isIssueKey(k)) : rec.key) ?? null;

// rec: {key, props, links: {touches, blocked_by, relates, grouped_with}} (keys and file paths).
export function toIssue(rec) {
  const p = rec.props;
  const labels = new Set(p.labels ?? []);
  if (KIND_LABEL[p.kind]) labels.add(KIND_LABEL[p.kind]);
  for (const [f, pre] of Object.entries(FAMILIES)) if (p[f] !== undefined && p[f] !== null && p[f] !== '') labels.add(`${pre}${p[f]}`);
  if (p.approved) labels.add(APPROVED_LABEL);

  const sections = p.sections ?? {};
  const names = [...SECTION_ORDER.filter((n) => n in sections), ...Object.keys(sections).filter((n) => !SECTION_ORDER.includes(n))];
  const hidden = {};
  for (const [k, v] of Object.entries(p)) if (!ON_ISSUE.includes(k) && !LOCAL_ONLY.includes(k)) hidden[k] = v;
  const links = Object.fromEntries(LINK_KINDS.map((k) => [k, [...(rec.links?.[k] ?? [])].sort()]).filter(([, v]) => v.length));
  if (Object.keys(links).length) hidden.links = links;
  if (p.kind && !KIND_LABEL[p.kind]) hidden.kind = p.kind;
  hidden.sec = names;

  // a body past GitHub's limit moves its longest sections to kotar's overflow comments (a placeholder stays)
  const overflow = {};
  const size = () => names.reduce((a, n) => a + (n in overflow ? 0 : String(sections[n] ?? '').length + n.length + 6), 0) + JSON.stringify(hidden).length + 200;
  for (const n of [...names].sort((a, b) => String(sections[b] ?? '').length - String(sections[a] ?? '').length)) {
    if (size() <= BODY_MAX - 1000) break;
    overflow[n] = String(sections[n]);
  }
  const parts = names.map((n) => `## ${n}\n${n in overflow ? OVERFLOW : sections[n] ?? ''}`);
  const mark = oldKey(rec);
  if (mark) parts.push(`<!-- kotar:key=${mark} -->`);
  parts.push(`${HIDDEN_OPEN}${hide(hidden).slice(1)} -->`);
  const done = p.status === 'done';
  return { title: p.title ?? '', body: parts.join('\n\n'), labels: [...labels].sort(), state: done ? 'closed' : 'open', ...(done && { state_reason: 'completed' }),
    ...(Object.keys(overflow).length && { overflow }) };
}

// The hidden block and the body without it (and without the marker).
function split(body) {
  let text = String(body ?? '').replace(/\r\n/g, '\n');
  let hidden = null;
  const at = text.lastIndexOf(HIDDEN_OPEN);
  if (at >= 0) {
    const end = text.indexOf(' -->', at);
    try {
      hidden = JSON.parse(`{${text.slice(at + HIDDEN_OPEN.length, end)}`);
      text = text.slice(0, at).replace(/\n\n$/, '') + text.slice(end + 4);
    } catch { hidden = null; }
  }
  const mark = [...text.matchAll(MARK_RE)].at(-1);
  if (mark) text = text.slice(0, mark.index).replace(/\n\n$/, '') + text.slice(mark.index + mark[0].length);
  return { text, hidden, mark: mark?.[1] ?? null };
}

// Sections from the body; text before the first heading is the Request. On an issue kotar wrote, the recorded names
// (in their order) are found from the end, each the last `## <Name>` line before the next one's, so a section that
// quotes a later heading (a Plan with a `## Tests` line) stays whole; a known name it did not record (a section added
// on GitHub) starts one wherever it is. On an issue kotar never wrote, every `## ` line starts one.
function sectionsOf(text, names, exact) {
  const lines = [...text.matchAll(/^## (.+)$/gm)];
  let heads;
  if (!names) heads = lines;
  else {
    const found = [];
    let end = Infinity;
    for (const n of [...names].reverse()) {
      const m = lines.filter((x) => x[1] === n && x.index < end).at(-1);
      if (m) { found.push(m); end = m.index; }
    }
    const extra = lines.filter((x) => SECTION_ORDER.includes(x[1]) && !names.includes(x[1]));
    heads = [...found, ...extra].sort((a, b) => a.index - b.index);
  }
  const out = {};
  const lead = text.slice(0, heads[0]?.index ?? text.length).trim();
  if (lead) out.Request = lead;
  heads.forEach((m, i) => {
    const from = m.index + m[0].length + 1;
    const to = i + 1 < heads.length ? heads[i + 1].index : text.length;
    let v = from > to ? '' : text.slice(from, to);
    v = i + 1 < heads.length ? v.replace(/\n\n$/, '') : exact ? v : v.replace(/\s+$/, '');
    out[m[1]] = v;
  });
  return out;
}

// issue (REST shape: labels as [{name}] or names, state) -> {props, links}. `prev` (the local task, if any) fills a
// label family the issue lacks; the local-only fields are the caller's to keep.
// `agreed` ({status}: what was last agreed with GitHub) picks among two labels of one family the one that changed.
export function fromIssue(issue, prev = null, overflow = {}, { agreed = null } = {}) {
  const { text, hidden, mark } = split(issue.body);
  const h = hidden ?? {};
  const names = (issue.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name));
  const props = {};
  for (const [k, v] of Object.entries(h)) if (!['links', 'sec'].includes(k)) props[k] = v;
  const extra = [];
  const fams = {};
  for (const n of names) {
    if (LABEL_KIND[n]) { props.kind = LABEL_KIND[n]; continue; }
    if (n === APPROVED_LABEL) continue;
    const fam = Object.entries(FAMILIES).find(([, pre]) => n.startsWith(pre));
    if (fam) (fams[fam[0]] ??= []).push(n.slice(fam[1].length));
    else extra.push(n);
  }
  // two labels of one family (the user added one without removing the old): the one that is not the agreed value
  for (const [f, vs] of Object.entries(fams)) props[f] = vs.length > 1 ? vs.find((v) => v !== (agreed?.[f] ?? prev?.[f])) ?? vs[0] : vs[0];
  if (extra.length) props.labels = extra.sort();
  props.kind ??= h.kind ?? prev?.kind ?? 'enh';
  props.title = issue.title ?? '';
  for (const f of ['priority', 'area']) if (props[f] === undefined && prev?.[f] !== undefined) props[f] = prev[f];
  props.status ??= prev?.status ?? 'new';
  props.sections = sectionsOf(text, hidden ? h.sec ?? [] : null, !!hidden);
  for (const [n, v] of Object.entries(props.sections)) if (v === OVERFLOW) props.sections[n] = overflow[n] ?? prev?.sections?.[n] ?? '';
  // plan approval: the label says whether; the hidden block (or the issue's time) says when
  if (names.includes(APPROVED_LABEL)) props.approved ??= issue.updated_at ?? 'github';
  else delete props.approved;
  // closed on GitHub is done; reopened while done is the user's call (stuck: user)
  if (issue.state === 'closed' && props.status !== 'done') { props.status = 'done'; delete props.stuck; }
  if (issue.state === 'open' && props.status === 'done') Object.assign(props, { status: 'stuck', stuck: 'user', lastReason: 'reopened on GitHub' });
  if (props.status !== 'stuck') delete props.stuck;
  if (!hidden) {
    props.created ??= issue.created_at ?? null;
    props.origin ??= 'github';
    if (mark) props.alias = [mark];
  }
  const links = Object.fromEntries(LINK_KINDS.map((k) => [k, h.links?.[k] ?? []]));
  return { props, links };
}

// What a push compares: the issue as GitHub would hold it (labels sorted, state, title, body).
export const issueHash = (i) => JSON.stringify([i.title ?? '', String(i.body ?? '').replace(/\r\n/g, '\n'),
  (i.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name)).sort(), i.state ?? 'open', i.overflow ?? null]);
