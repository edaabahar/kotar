// Steered knowledge-graph search: the graph answers with a small scored frontier, the agent keeps, drops and picks
// edges to expand, and on close says what was useful; that feedback moves edge weights, so later searches rank better.
// Search sessions live in the process (the MCP server); their outcome is an event.

const MAX_SEEDS = 8;
const MAX_FRONTIER = 15;
const LINKS = ['relates', 'evidence_for', 'evidence_against', 'blocked_by'];
const words = (s) => String(s ?? '').toLowerCase().match(/[\p{L}\p{N}_./-]{3,}/gu) ?? [];

export function kgService(store) {
  const sessions = new Map();
  let nextSession = 1;

  const label = (n) => {
    const p = n.props;
    if (n.kind === 'task') return `${n.key} ${p.title ?? ''} [${p.status}]`;
    if (n.kind === 'principle') return `${p.kind}: ${String(p.text).slice(0, 90)}`;
    if (n.kind === 'lesson') return `lesson ${p.file}: ${String(p.text).slice(0, 90)}`;
    return n.key;
  };
  // An edge may point at a node that was never written (an area named before its note exists).
  const labelOf = (id) => {
    const n = store.getNode(id);
    return n ? label(n) : id.split(':').slice(2).join(':');
  };
  const text = (n) => [n.key, n.props.title, n.props.area, n.props.text, n.props.intro, n.props.sections?.Symptom, n.props.sections?.Request].join(' ');
  const hops = (id) => {
    const c = {};
    for (const e of store.edgesFrom(id)) c[e.kind] = (c[e.kind] ?? 0) + 1;
    for (const e of store.edgesTo(id)) c[`${e.kind}<`] = (c[`${e.kind}<`] ?? 0) + 1;
    return c;
  };

  const handleOf = (s, id) => {
    if (!s.handles.has(id)) {
      const h = `n${s.handles.size + 1}`;
      s.handles.set(id, h);
      s.byHandle.set(h, id);
    }
    return s.handles.get(id);
  };
  const view = (s, id, score, via) => {
    const n = store.getNode(id);
    if (!n) return null;
    s.scores.set(id, Math.max(s.scores.get(id) ?? 0, score));
    return { h: handleOf(s, id), kind: n.kind, label: label(n), score: Math.round(score * 100) / 100, ...(via && { via }), hops: hops(id) };
  };
  const session = (sid) => {
    const s = sessions.get(sid);
    if (!s) throw new Error(`no search ${sid}; open one with kg_open`);
    return s;
  };
  const idOf = (s, h) => s.byHandle.get(h) ?? (store.getNode(h) ? h : null);
  const budgetLeft = (s) => {
    s.steps++;
    if (s.steps < s.budget) return null;
    const best = [...s.scores].filter(([id]) => !s.drop.has(id)).sort((a, b) => b[1] - a[1]).slice(0, 5);
    return { stop: true, best: best.map(([id, sc]) => view(s, id, sc)) };
  };

  return {
    // Seeds: exact keys (BUG-142, a file path) first, then nodes whose text shares the most query words.
    open(project, query, { budget = 8, kinds } = {}) {
      const sid = `s${nextSession++}`;
      const s = { project, query, budget, steps: 0, handles: new Map(), byHandle: new Map(), scores: new Map(), keep: new Set(), drop: new Set(), walked: [] };
      sessions.set(sid, s);
      const q = words(query);
      const scored = [];
      for (const n of store.nodes(project)) {
        if (kinds && !kinds.includes(n.kind)) continue;
        if (n.kind === 'intent' || n.kind === 'question') continue;
        const exact = q.some((w) => n.key.toLowerCase() === w || n.key.toLowerCase().endsWith('/' + w));
        const t = new Set(words(text(n)));
        const hits = q.filter((w) => t.has(w)).length;
        if (exact || hits) scored.push([n.id, (exact ? 2 : 0) + hits / Math.max(1, q.length)]);
      }
      scored.sort((a, b) => b[1] - a[1]);
      return { search: sid, seeds: scored.slice(0, MAX_SEEDS).map(([id, sc]) => view(s, id, sc)), more: Math.max(0, scored.length - MAX_SEEDS) };
    },

    // keep / drop by handle; expand: { handle: [edge kinds, "kind<" for incoming] } (empty list: every kind).
    steer(sid, { keep = [], drop = [], expand = {} } = {}) {
      const s = session(sid);
      for (const h of keep) s.keep.add(idOf(s, h));
      for (const h of drop) s.drop.add(idOf(s, h));
      const seen = new Set(s.handles.keys());
      const frontier = [];
      for (const [h, kinds] of Object.entries(expand)) {
        const from = idOf(s, h);
        if (!from) continue;
        const want = (k) => !kinds?.length || kinds.includes(k);
        const edges = [
          ...store.edgesFrom(from).filter((e) => want(e.kind)).map((e) => ({ e, to: e.dst, via: `${h} ${e.kind}` })),
          ...store.edgesTo(from).filter((e) => want(`${e.kind}<`)).map((e) => ({ e, to: e.src, via: `${h} ${e.kind}<` })),
        ];
        for (const { e, to, via } of edges) {
          if (seen.has(to) || s.drop.has(to)) continue;
          seen.add(to);
          s.walked.push(e);
          frontier.push([to, (s.scores.get(from) ?? 1) * e.weight * 0.8, via]);
        }
      }
      frontier.sort((a, b) => b[1] - a[1]);
      const out = { search: sid, frontier: frontier.slice(0, MAX_FRONTIER).map(([id, sc, via]) => view(s, id, sc, via)).filter(Boolean), more: Math.max(0, frontier.length - MAX_FRONTIER) };
      return { ...out, ...budgetLeft(s) };
    },

    get(sid, h) {
      const s = session(sid);
      const n = store.getNode(idOf(s, h));
      if (!n) throw new Error(`no node ${h}`);
      return { h: handleOf(s, n.id), id: n.id, kind: n.kind, props: n.props, hops: hops(n.id) };
    },

    // Shortest edge path between two handles (either direction), up to 4 hops.
    path(sid, a, b) {
      const s = session(sid);
      const [from, to] = [idOf(s, a), idOf(s, b)];
      const prev = new Map([[from, null]]);
      let layer = [from];
      for (let d = 0; d < 4 && !prev.has(to); d++) {
        const next = [];
        for (const id of layer) {
          for (const e of [...store.edgesFrom(id).map((e) => [e.dst, e.kind]), ...store.edgesTo(id).map((e) => [e.src, `${e.kind}<`])]) {
            if (prev.has(e[0])) continue;
            prev.set(e[0], [id, e[1]]);
            next.push(e[0]);
          }
        }
        layer = next;
      }
      if (!prev.has(to)) return { path: null };
      const steps = [];
      for (let cur = to; prev.get(cur); cur = prev.get(cur)[0]) steps.unshift(`${prev.get(cur)[1]} → ${labelOf(cur)}`);
      return { path: [labelOf(from), ...steps] };
    },

    // Feedback: edges walked into a useful node gain weight, into an irrelevant one lose it. The outcome is an event.
    // Write-back: `lesson: {h, text}` adds a lesson to a file node; `link: [{from, to, kind}]` adds an edge
    // (relates, evidence_for, evidence_against, blocked_by) between two handles.
    close(sid, { useful = [], irrelevant = [], conclusion = '', lesson, link = [] } = {}) {
      const s = session(sid);
      const good = new Set(useful.map((h) => idOf(s, h)).concat([...s.keep]));
      const bad = new Set(irrelevant.map((h) => idOf(s, h)).concat([...s.drop]));
      let moved = 0;
      store.tx(() => {
        for (const e of s.walked) {
          const end = [e.src, e.dst].find((x) => good.has(x) || bad.has(x));
          if (!end) continue;
          const w = good.has(end) ? Math.min(3, e.weight + 0.1) : Math.max(0.1, e.weight - 0.1);
          store.link(e.src, e.dst, e.kind, { props: e.props, weight: Math.round(w * 100) / 100, actor: 'kg' });
          moved++;
        }
        store.record(s.project, null, 'kg.search', { query: s.query, steps: s.steps, useful: [...good], irrelevant: [...bad], conclusion }, { actor: 'kg' });
        if (lesson) {
          const file = store.getNode(idOf(s, lesson.h));
          if (file?.kind !== 'file') throw new Error('a lesson goes on a file node');
          const n = store.edgesTo(file.id, 'lesson_of').length + 1;
          const l = store.putNode({ project: s.project, kind: 'lesson', key: `${file.key}#s${Date.now()}`, props: { text: lesson.text, file: file.key, source: 'search', n } }, { actor: 'kg' });
          store.link(l.id, file.id, 'lesson_of', { actor: 'kg' });
        }
        for (const { from, to, kind } of link) {
          if (!LINKS.includes(kind)) throw new Error(`link kind must be one of ${LINKS.join(', ')}`);
          const [a, b] = [idOf(s, from), idOf(s, to)];
          if (!a || !b) throw new Error(`unknown handle ${a ? to : from}`);
          store.link(a, b, kind, { actor: 'kg' });
        }
      });
      sessions.delete(sid);
      return { closed: sid, edgesMoved: moved, wrote: (lesson ? 1 : 0) + link.length };
    },
  };
}
