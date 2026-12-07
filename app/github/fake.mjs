// A fake GitHub for tests: one repo's issues, labels, comments, sub-issues and dependencies in memory, as a
// transport for app/github/gh.mjs. It never touches the network. `refuse(n, {status, headers})` makes the next n
// requests fail (rate-limit tests); `noDeps()` refuses the dependency endpoints like a repo or plan without them.
// The `user*` helpers act as a person on github.com.
export function fakeGitHub({ repo = 'o/r', clock = { t: Date.parse('2026-12-07T10:00:00Z') } } = {}) {
  const issues = new Map(); // number -> issue
  const labels = new Map(); // name -> {name, color}
  const comments = new Map(); // number -> [{id, body, user, created_at}]
  const subs = new Map(); // parent number -> Set(child id)
  const deps = new Map(); // number -> Set(blocker id)
  const calls = [];
  const refusals = [];
  let nextNum = 1;
  let nextId = 1000;
  let depsOn = true;
  const iso = () => new Date(clock.t).toISOString();
  const tick = () => { clock.t += 1000; return iso(); };
  const view = (i) => ({ ...i, labels: i.labels.map((n) => ({ name: n })), comments: (comments.get(i.number) ?? []).length });
  const byId = (id) => [...issues.values()].find((i) => i.id === id);
  const ok = (data, status = 200, headers = {}) => ({ status, headers, data });
  const err = (status, message) => ({ status, headers: {}, data: { message } });
  const addLabels = (names) => { for (const n of names) if (!labels.has(n)) labels.set(n, { name: n, color: 'ededed' }); };

  const PAGE = 100;
  function page(list, path, q) {
    const per = Number(q.get('per_page') ?? 30) || PAGE;
    const p = Number(q.get('page') ?? 1);
    const items = list.slice((p - 1) * per, p * per);
    const headers = {};
    if (p * per < list.length) {
      q.set('page', String(p + 1));
      headers.link = `<https://api.github.com/${path}?${q}>; rel="next"`;
    }
    return ok(items, 200, headers);
  }

  async function transport(method, full, body) {
    calls.push({ method, path: full, body });
    if (fake.failWhen?.(method, full, body)) return { status: 500, headers: {}, data: { message: 'Server Error' } };
    if (refusals.length) {
      const r = refusals.shift();
      return { status: r.status ?? 403, headers: r.headers ?? {}, data: { message: r.message ?? 'API rate limit exceeded' } };
    }
    const [path, qs = ''] = full.split('?');
    const q = new URLSearchParams(qs);
    const base = `repos/${repo}`;
    if (!path.startsWith(base)) return err(404, 'Not Found');
    const rest = path.slice(base.length).split('/').filter(Boolean); // ['issues', '12', 'comments']
    if (rest.length === 0 && method === 'GET') return ok({ full_name: repo, has_issues: true });
    if (rest[0] === 'labels') {
      if (method === 'GET') return page([...labels.values()], path, q);
      if (method === 'POST') {
        if (labels.has(body.name)) return err(422, 'Validation Failed');
        labels.set(body.name, { name: body.name, color: body.color });
        return ok(labels.get(body.name), 201);
      }
    }
    if (rest[0] !== 'issues') return err(404, 'Not Found');
    if (rest.length === 1 && method === 'POST') {
      const at = tick();
      const i = { id: nextId++, number: nextNum++, title: body.title, body: body.body ?? '', labels: [...(body.labels ?? [])], state: 'open',
        state_reason: null, created_at: at, updated_at: at };
      addLabels(i.labels);
      issues.set(i.number, i);
      return ok(view(i), 201);
    }
    if (rest.length === 1 && method === 'GET') {
      const since = q.get('since');
      const state = q.get('state') ?? 'open';
      const list = [...issues.values()].filter((i) => (state === 'all' || i.state === state) && (!since || i.updated_at >= since))
        .sort((a, b) => a.number - b.number).map(view);
      return page(list, path, q);
    }
    if (rest[1] === 'comments' && rest[2]) {
      const id = Number(rest[2]);
      for (const [n, list] of comments) {
        const c = list.find((x) => x.id === id);
        if (!c) continue;
        if (method === 'PATCH') { c.body = body.body; issues.get(n).updated_at = tick(); return ok(c); }
        if (method === 'DELETE') { comments.set(n, list.filter((x) => x !== c)); issues.get(n).updated_at = tick(); return ok(null, 204); }
      }
      return err(404, 'Not Found');
    }
    const i = issues.get(Number(rest[1]));
    if (!i) return err(404, 'Not Found');
    if (rest.length === 2 && method === 'GET') return ok(view(i));
    if (rest.length === 2 && method === 'PATCH') {
      for (const k of ['title', 'body', 'state', 'state_reason']) if (body[k] !== undefined) i[k] = body[k];
      if (body.labels) { i.labels = [...body.labels]; addLabels(i.labels); }
      i.updated_at = tick();
      return ok(view(i));
    }
    if (rest[2] === 'comments') {
      if (method === 'GET') return page(comments.get(i.number) ?? [], path, q);
      if (method === 'POST') return ok(fake.comment(i.number, body.body, 'kotar-user'), 201);
    }
    if (rest[2] === 'sub_issues') {
      const set = subs.get(i.number) ?? new Set();
      subs.set(i.number, set);
      if (method === 'GET') return ok([...set].map((id) => view(byId(id))));
      if (method === 'POST') {
        if (!byId(body.sub_issue_id) || set.has(body.sub_issue_id)) return err(422, 'Validation Failed');
        set.add(body.sub_issue_id);
        return ok(view(i), 201);
      }
    }
    if (rest[2] === 'sub_issue' && method === 'DELETE') {
      subs.get(i.number)?.delete(body.sub_issue_id);
      return ok(view(i));
    }
    if (rest[2] === 'dependencies' && rest[3] === 'blocked_by') {
      if (!depsOn) return err(404, 'Not Found');
      const set = deps.get(i.number) ?? new Set();
      deps.set(i.number, set);
      if (method === 'GET') return ok([...set].map((id) => view(byId(id))));
      if (method === 'POST') {
        if (set.has(body.issue_id)) return err(422, 'Validation Failed: already a dependency');
        set.add(body.issue_id);
        return ok(view(i), 201);
      }
      if (method === 'DELETE') { set.delete(Number(rest[4])); return ok(view(i)); }
    }
    return err(404, 'Not Found');
  }

  const fake = {
    transport, calls, clock, issues, labels,
    failWhen: null, // (method, path, body) => true makes that request fail with 500
    writes: () => calls.filter((c) => c.method !== 'GET'),
    refuse(n, r = {}) { for (let k = 0; k < n; k++) refusals.push(r); },
    noDeps() { depsOn = false; },
    issue: (n) => issues.get(n) && view(issues.get(n)),
    subIssues: (n) => [...(subs.get(n) ?? [])].map((id) => byId(id).number),
    blockedBy: (n) => [...(deps.get(n) ?? [])].map((id) => byId(id).number),
    comments: (n) => comments.get(n) ?? [],
    // as a person on github.com
    userEdit(n, patch) {
      const i = issues.get(n);
      Object.assign(i, patch);
      if (patch.labels) addLabels(patch.labels);
      i.updated_at = tick();
      return view(i);
    },
    userDeleteComment(id) {
      for (const [n, list] of comments) if (list.some((c) => c.id === id)) { comments.set(n, list.filter((c) => c.id !== id)); issues.get(n).updated_at = tick(); }
    },
    comment(n, text, login = 'someone') {
      const c = { id: nextId++, body: text, user: { login }, created_at: tick() };
      comments.set(n, [...(comments.get(n) ?? []), c]);
      issues.get(n).updated_at = c.created_at;
      return c;
    },
    userCreate({ title, body = '', labels: ls = [] }) {
      const at = tick();
      const i = { id: nextId++, number: nextNum++, title, body, labels: ls, state: 'open', state_reason: null, created_at: at, updated_at: at };
      addLabels(ls);
      issues.set(i.number, i);
      return view(i);
    },
    pullRequest({ title }) {
      const at = tick();
      const i = { id: nextId++, number: nextNum++, title, body: '', labels: [], state: 'open', created_at: at, updated_at: at, pull_request: { url: 'x' } };
      issues.set(i.number, i);
      return view(i);
    },
  };
  return fake;
}
