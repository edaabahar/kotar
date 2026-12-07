// Store: github, the board side: a project whose `.claude/kotar.md` says `Store: github` keeps its tasks as the
// repo's issues (docs/github-store.md). Creates go to GitHub first (the issue number is the key, #123); every other
// write lands in the local db as today and is pushed after it; a pull applies what changed on GitHub (actor
// `github`, which wakes the orchestrator). The local db stays the cache and the log; the rules stay in board.mjs.
//
// Bookkeeping lives in the store's meta table, per project p:
//   gh:sync:p:#n   {h, status, r}: the canonical issue hash and status last agreed with GitHub, and GitHub's raw hash
//   gh:id:p:n      the issue's id (sub-issue and dependency calls take ids)
//   gh:links:p:#n  {parent, blocked}: the links pushed
//   gh:over:p:#n   {h, ids}: overflow comments of a body past GitHub's limit
//   gh:cc:p:n, gh:clast:p:n   the comment count and the last comment id applied
//   gh:since:p, gh:pulled:p, gh:pushed:p, gh:fail:p:#n, gh:nodeps:p, gh:nosub:p
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { nodeId } from '../store/store.mjs';
import { transitionError } from '../rules.mjs';
import { ghClient, GhError } from './gh.mjs';
import { toIssue, fromIssue, issueHash, isIssueKey, numOf, labelColour, LINK_KINDS, overflowComments, overflowOf, isOverflowComment, OVERFLOW, markerOf } from './map.mjs';

// `Store:` and `GitHub:` from a project's .claude/kotar.md (the Board section's lines).
export function readKotarMd(root) {
  try {
    const t = fs.readFileSync(path.join(root, '.claude', 'kotar.md'), 'utf8');
    return { store: t.match(/^[\s-]*Store:\s*(\w+)/m)?.[1] ?? null, github: t.match(/^[\s-]*GitHub:\s*`?([\w.-]+\/[\w.-]+)`?/m)?.[1] ?? null };
  } catch { return { store: null, github: null }; }
}

// owner/repo of a git remote URL (https or ssh), or null.
export const repoOfUrl = (url) => String(url ?? '').trim().match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/)?.[1] ?? null;
export function repoFromRemote(root) {
  try { return repoOfUrl(execFileSync('git', ['-C', root, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })); } catch { return null; }
}

const rateLimited = (e) => e instanceof GhError && (e.status === 429 || (e.status === 403 && /rate limit/i.test(e.message)));
// A repo or plan without the endpoint (the whole project falls back to the hidden block); a 422 is about one link
// (it exists already, or GitHub refuses that pair) and is skipped alone.
const unsupported = (e) => e instanceof GhError && [404, 410].includes(e.status);
// Comment ids applied to Guidance, kept in the hidden block (props.cids): the newest this many.
const CIDS_MAX = 200;
const oneLink = (e) => e instanceof GhError && e.status === 422;

export function githubStore(store, svc, { client, staleMs = 60_000, clock = Date.now, log = () => {} } = {}) {
  let gh = client ?? null;
  const api = () => (gh ??= ghClient({ log }));
  const tid = (project, key) => nodeId(project, 'task', key);
  const keyOf = (id) => id.split(':').slice(2).join(':');
  const meta = store.meta;
  const getJ = (k) => { try { return JSON.parse(meta.get(k) ?? 'null'); } catch { return null; } };
  const setJ = (k, v) => meta.set(k, JSON.stringify(v));
  const iso = () => new Date(clock()).toISOString();

  // kotar.md is read again when it changes (the migration flips it while the daemon runs).
  const mdCache = new Map();
  const md = (root) => {
    if (!root) return { store: null, github: null };
    const f = path.join(root, '.claude', 'kotar.md');
    let m = 0;
    try { m = fs.statSync(f).mtimeMs; } catch { /* none */ }
    const hit = mdCache.get(root);
    if (hit?.m === m) return hit.v;
    const v = readKotarMd(root);
    mdCache.set(root, { m, v });
    return v;
  };
  const remotes = new Map();
  const cfg = (project) => {
    const p = store.project(project);
    if (!p) return { store: null, github: null, root: null };
    const m = md(p.root);
    return { store: p.config?.store ?? m.store, github: p.config?.github ?? m.github, root: p.root };
  };
  const on = (project) => cfg(project).store === 'github';
  const repoOf = (project) => {
    const c = cfg(project);
    if (c.github) return c.github;
    if (!c.root) return null;
    if (!remotes.has(c.root)) remotes.set(c.root, repoFromRemote(c.root));
    return remotes.get(c.root);
  };
  const repoOrThrow = (project) => {
    const r = repoOf(project);
    if (!r) throw new Error(`${project}: no GitHub repo (add "- GitHub: owner/repo" to .claude/kotar.md)`);
    return r;
  };

  // The task as toIssue reads it: props plus its links from the graph.
  const recordOf = (n) => ({ key: n.key, props: n.props,
    links: Object.fromEntries(LINK_KINDS.map((k) => [k, store.edgesFrom(n.id, k).map((e) => keyOf(e.dst))])) });
  const canonical = (n) => toIssue(recordOf(n));
  const rawHash = (i) => issueHash({ title: i.title, body: i.body, labels: i.labels, state: i.state });
  const synced = (project, key) => getJ(`gh:sync:${project}:${key}`);
  const tasks = (project) => store.nodes(project, 'task').filter((n) => isIssueKey(n.key));
  const dirtyKeys = (project) => tasks(project).filter((n) => issueHash(canonical(n)) !== synced(project, n.key)?.h).map((n) => n.key);

  // Labels exist before an issue names them (a family's colour); the repo's labels are read once per process.
  const known = new Map();
  async function ensureLabels(repo, names) {
    if (!known.has(repo)) known.set(repo, new Set((await api().paginate(`repos/${repo}/labels?per_page=100`)).map((l) => l.name)));
    const have = known.get(repo);
    for (const name of names) {
      if (have.has(name)) continue;
      try {
        await api().send('POST', `repos/${repo}/labels`, { name, color: labelColour(name) ?? 'ededed' });
      } catch (e) { if (!(e instanceof GhError && e.status === 422)) throw e; } // made meanwhile
      have.add(name);
    }
  }
  const labelsNeeded = (issues) => [...new Set(issues.flatMap((i) => i.labels))].sort();

  // An issue's id; a missing issue (404/410) is that link's problem only (`missing`), never the endpoint's.
  async function idOf(project, repo, n) {
    const k = `gh:id:${project}:${n}`;
    if (!meta.get(k)) {
      try { meta.set(k, (await api().get(`repos/${repo}/issues/${n}`)).id); } catch (e) {
        if (e instanceof GhError && [404, 410].includes(e.status)) e.missing = n;
        throw e;
      }
    }
    return Number(meta.get(k));
  }

  // Overflow comments: one set per issue, rewritten only when the overflow text changed.
  async function pushOverflow(project, repo, key, overflow) {
    const k = `gh:over:${project}:${key}`;
    const cur = getJ(k) ?? { h: null, ids: [] };
    const h = JSON.stringify(overflow ?? null);
    if (cur.h === h) return;
    const bodies = overflowComments(overflow ?? {});
    const ids = [];
    for (let i = 0; i < bodies.length; i++) {
      if (cur.ids[i]) { await api().send('PATCH', `repos/${repo}/issues/comments/${cur.ids[i]}`, { body: bodies[i] }); ids.push(cur.ids[i]); }
      else ids.push((await api().send('POST', `repos/${repo}/issues/${numOf(key)}/comments`, { body: bodies[i] })).id);
    }
    for (const id of cur.ids.slice(bodies.length)) await api().send('DELETE', `repos/${repo}/issues/comments/${id}`);
    setJ(k, { h, ids });
  }

  // Sub-issue and dependency links; a repo or plan without the endpoint falls back to the hidden block (which
  // always has them).
  async function pushLinks(project, repo, n) {
    const k = `gh:links:${project}:${n.key}`;
    const was = getJ(k) ?? { parent: null, blocked: [] };
    const parent = isIssueKey(n.props.parent ?? '') ? n.props.parent : null;
    const blocked = store.edgesFrom(n.id, 'blocked_by').map((e) => keyOf(e.dst)).filter(isIssueKey).sort();
    if (was.parent === parent && JSON.stringify(was.blocked) === JSON.stringify(blocked)) return false;
    const self = numOf(n.key);
    // one call per link: 404/410 turn the family off for the project, 422 skips that link, anything else throws
    const link = async (family, call) => {
      if (meta.get(`gh:${family}:${project}`)) return;
      try { await call(); } catch (e) {
        if (oneLink(e) || e.missing) return log(`${n.key}: GitHub refused one link (${e.message}); it stays in the hidden block`);
        if (!unsupported(e)) throw e;
        // the endpoint said 404: unsupported only if this issue itself exists
        try { await api().get(`repos/${repo}/issues/${self}`); } catch (x) {
          if (x instanceof GhError && [404, 410].includes(x.status)) return log(`${n.key}: issue not found on GitHub; its links stay in the hidden block`);
          throw x;
        }
        meta.set(`gh:${family}:${project}`, e.message);
        log(`${family === 'nosub' ? 'sub-issues' : 'dependencies'} unavailable, kept in the hidden block: ${e.message}`);
      }
    };
    if (was.parent !== parent) {
      if (was.parent) await link('nosub', async () => api().send('DELETE', `repos/${repo}/issues/${numOf(was.parent)}/sub_issue`, { sub_issue_id: await idOf(project, repo, self) }));
      if (parent) await link('nosub', async () => api().send('POST', `repos/${repo}/issues/${numOf(parent)}/sub_issues`, { sub_issue_id: await idOf(project, repo, self) }));
    }
    for (const b of blocked.filter((x) => !was.blocked.includes(x)))
      await link('nodeps', async () => api().send('POST', `repos/${repo}/issues/${self}/dependencies/blocked_by`, { issue_id: await idOf(project, repo, numOf(b)) }));
    for (const b of was.blocked.filter((x) => !blocked.includes(x)))
      await link('nodeps', async () => api().send('DELETE', `repos/${repo}/issues/${self}/dependencies/blocked_by/${await idOf(project, repo, numOf(b))}`));
    setJ(k, { parent, blocked });
    return true;
  }

  // One task to GitHub: title, body, labels and state in one PATCH when they changed, then links. The issue is read
  // first: changed on GitHub since the last agreement, it goes through the pull's conflict path before the PATCH.
  async function pushTask(project, repo, n, out) {
    let issue = canonical(n);
    let h = issueHash(issue);
    let syn = synced(project, n.key);
    let changed = false;
    if (syn?.h !== h && syn?.r) {
      const remote = await api().get(`repos/${repo}/issues/${numOf(n.key)}`);
      if (rawHash(remote) !== syn.r) {
        await applyIssue(project, repo, remote, out);
        n = store.getNode(n.id);
        issue = canonical(n);
        h = issueHash(issue);
        syn = synced(project, n.key);
      }
    }
    if (syn?.h !== h) {
      await ensureLabels(repo, issue.labels);
      const r = await api().send('PATCH', `repos/${repo}/issues/${numOf(n.key)}`,
        { title: issue.title, body: issue.body, labels: issue.labels, state: issue.state, ...(issue.state_reason && { state_reason: issue.state_reason }) });
      if (issue.overflow || meta.get(`gh:over:${project}:${n.key}`)) await pushOverflow(project, repo, n.key, issue.overflow);
      setJ(`gh:sync:${project}:${n.key}`, { h, status: n.props.status, r: rawHash(r) });
      if (r?.updated_at) meta.set(`gh:upd:${project}:${r.number}`, r.updated_at); // our own change: no comment fetch for it
      if (r?.id) meta.set(`gh:id:${project}:${r.number}`, r.id);
      changed = true;
    }
    return (await pushLinks(project, repo, n)) || changed;
  }

  // One push or pull at a time per project (the MCP, the UI and the daemon may all ask).
  const chains = new Map();
  const serial = (project, fn) => {
    const run = (chains.get(project) ?? Promise.resolve()).then(fn, fn);
    chains.set(project, run.catch(() => {}));
    return run;
  };

  // The sub-issue parent and blockers GitHub has for issue num, as gh:links holds them. The last confirmed links
  // stand where the hidden block agrees with them, for a family that is off, and when a read fails (a push then
  // sends the difference; a link GitHub has already answers 422 and is skipped).
  async function actualLinks(project, repo, num, parsed) {
    const was = getJ(`gh:links:${project}:#${num}`) ?? { parent: null, blocked: [] };
    const parent = isIssueKey(parsed.props.parent ?? '') ? parsed.props.parent : null;
    const blocked = parsed.links.blocked_by.filter(isIssueKey).sort();
    const out = { parent: was.parent, blocked: was.blocked };
    try {
      if (parent !== was.parent && !meta.get(`gh:nosub:${project}`)) {
        // the hidden block's parent holds this issue, or the last confirmed parent stands
        const kids = parent ? await api().paginate(`repos/${repo}/issues/${numOf(parent)}/sub_issues?per_page=100`) : [];
        if (kids.some((k) => k.number === num)) out.parent = parent;
      }
      if (JSON.stringify(blocked) !== JSON.stringify(was.blocked) && !meta.get(`gh:nodeps:${project}`))
        out.blocked = (await api().paginate(`repos/${repo}/issues/${num}/dependencies/blocked_by?per_page=100`)).map((i) => `#${i.number}`).sort();
    } catch (e) { log(`#${num}: links not read (${e.message}); the next push sends them again`); }
    return out;
  }

  // Applies one issue from GitHub to the db (actor github). GitHub wins for what changed there; a task also changed
  // here keeps GitHub's fields and gets its local status change back when the flow allows it, else stuck: user.
  async function applyIssue(project, repo, issue, out) {
    const num = issue.number;
    const key = `#${num}`;
    meta.set(`gh:id:${project}:${num}`, issue.id);
    let cur = store.getNode(tid(project, key));
    // A machine that still has the board under its old keys: the task named by the issue's marker or aliases takes
    // its #N key (aliases kept), and GitHub's version is applied to it, so no task exists twice.
    let adopted = false;
    if (!cur) {
      // old key or alias -> the local task still under an old key (built once per pull)
      out.oldKeys ??= new Map(store.nodes(project, 'task').filter((t) => !isIssueKey(t.key))
        .flatMap((t) => [t.key, ...(t.props.alias ?? [])].map((k) => [k, t.key])));
      const olds = out.oldKeys.size ? [markerOf(issue.body), ...(fromIssue(issue).props.alias ?? [])].filter((k) => k && !isIssueKey(k)) : [];
      const hit = olds.map((k) => out.oldKeys.get(k)).find((k) => k && store.getNode(tid(project, k)));
      // a subtask its parent's adoption renamed (BUG-001.1 -> #5.1) is found by its aliases
      const old = hit ? store.getNode(tid(project, hit)) : olds.length
        ? store.nodes(project, 'task').find((t) => !isIssueKey(t.key) && [t.key, ...(t.props.alias ?? [])].some((k) => olds.includes(k))) : null;
      if (old) {
        svc.renameTask(project, old.key, key, { actor: 'github', reason: `on GitHub as ${key}` });
        cur = store.getNode(tid(project, key));
        adopted = true;
      }
    }
    const syn = synced(project, key);
    // Never agreed with GitHub (moved here but its push failed): what is here is newer; the push writes it.
    if (cur && !syn && !adopted) return;
    const rawChanged = !cur || adopted || rawHash(issue) !== syn?.r;
    // comments, fetched when the issue changed on GitHub (updated_at not our own push's) or its count moved: new ones
    // (by id, not kotar's overflow parts, not already in Guidance) go to Guidance; overflow parts fill placeholders
    let fresh = [];
    let overflow = {};
    const ccount = Number(meta.get(`gh:cc:${project}:${num}`) ?? 0);
    const needOverflow = rawChanged && String(issue.body ?? '').includes(OVERFLOW);
    const touched = issue.updated_at && issue.updated_at !== meta.get(`gh:upd:${project}:${num}`);
    if ((issue.comments ?? 0) !== ccount || needOverflow || (touched && (issue.comments ?? 0) > 0)) {
      const all = await api().paginate(`repos/${repo}/issues/${num}/comments?per_page=100`);
      const last = Number(meta.get(`gh:clast:${project}:${num}`) ?? 0);
      overflow = overflowOf(all.filter((c) => isOverflowComment(c.body)));
      // an issue new to this db (fill, adoption) only records the cursor: its body already carries what other
      // machines added to Guidance; a task known here takes the new ones (deduped below)
      if (cur && !adopted) fresh = all.filter((c) => !isOverflowComment(c.body) && c.id > last);
      meta.set(`gh:cc:${project}:${num}`, issue.comments ?? all.length);
      if (all.length) meta.set(`gh:clast:${project}:${num}`, Math.max(last, ...all.map((c) => c.id)));
    }
    if (issue.updated_at) meta.set(`gh:upd:${project}:${num}`, issue.updated_at);
    if (!rawChanged && !fresh.length) return;
    const actor = out.fill ? 'github:fill' : 'github'; // the first fill of a machine's db wakes nobody
    const parsed = rawChanged ? fromIssue(issue, cur?.props ?? null, overflow, { agreed: syn ? { status: syn.status } : null }) : null;
    // the links GitHub has, so a push still sends what never went up (a failed POST) and not what another machine
    // already sent or removed: read only when the hidden block differs from the last links confirmed here
    const links = parsed ? await actualLinks(project, repo, num, parsed) : null;
    store.tx(() => {
      if (rawChanged) {
        const props = { ...parsed.props, ...(cur?.props.claim && { claim: cur.props.claim }) };
        // agreed: what GitHub holds. A task that differs from it (a local status put back below, or an issue not in
        // kotar's form, e.g. made on the web without a status label) is dirty, and the next push writes kotar's form.
        const agreed = issueHash({ title: issue.title, body: issue.body, labels: issue.labels, state: issue.state,
          overflow: toIssue({ key, props: structuredClone(props), links: parsed.links }).overflow });
        const theirs = props.status;
        if (cur && syn && !adopted && issueHash(canonical(cur)) !== syn.h) {
          // changed on both sides
          const mine = cur.props.status;
          if (mine !== syn.status && mine !== theirs) {
            const subtasks = store.edgesTo(cur.id, 'subtask_of').map((e) => store.getNode(e.src)).filter(Boolean).map((c) => ({ key: c.key, status: c.props.status }));
            const err = transitionError({ key, props, subtasks }, mine, { stuck: cur.props.stuck });
            if (!err) {
              props.status = mine;
              if (mine === 'stuck') props.stuck = cur.props.stuck ?? 'user'; else delete props.stuck;
            } else {
              const g = props.sections.Guidance ?? '';
              const line = `kotar ${iso().slice(0, 10)}: changed here and on GitHub. GitHub: ${theirs}, "${props.title}". Here: ${mine}, "${cur.props.title}" (${err}).`;
              props.sections = { ...props.sections, Guidance: g ? `${g}\n${line}` : line };
              Object.assign(props, { status: 'stuck', stuck: 'user', lastReason: 'conflict with GitHub' });
            }
          }
          out.conflicts.push(key);
        }
        const n = store.putNode({ project, kind: 'task', key, props }, { actor });
        svc.setFiles(project, key, parsed.links.touches, actor);
        for (const k of ['blocked_by', 'relates', 'grouped_with']) store.setLinks(n.id, k, parsed.links[k].map((x) => tid(project, x)), { actor });
        store.setLinks(n.id, 'subtask_of', props.parent ? [tid(project, props.parent)] : [], { actor });
        store.setLinks(n.id, 'in_area', props.area ? [nodeId(project, 'area', props.area)] : [], { actor });
        setJ(`gh:sync:${project}:${key}`, { h: agreed, status: theirs, r: rawHash(issue) });
        setJ(`gh:links:${project}:${key}`, links);
        out[cur && !adopted ? 'applied' : 'created'].push(key);
      }
      if (fresh.length) {
        const n = store.getNode(tid(project, key));
        const g = n.props.sections?.Guidance ?? '';
        // by id: the ids applied (here or on another machine, which pushed them in the hidden block) are skipped
        const seen = new Set(n.props.cids ?? []);
        const take = fresh.filter((c) => !seen.has(c.id));
        const lines = take.map((c) => `${c.user?.login ?? 'someone'} ${String(c.created_at).slice(0, 10)}: ${String(c.body).replace(/\r\n?/g, '\n').trim()}`);
        const cids = [...seen, ...take.map((c) => c.id)].sort((x, y) => x - y).slice(-CIDS_MAX);
        if (take.length) store.patchNode(n.id, { cids, sections: { ...(n.props.sections ?? {}), Guidance: [g, ...lines].filter(Boolean).join('\n') } }, { actor });
        out.comments += lines.length;
      }
    });
  }

  const gs = {
    on,
    repoOf,
    dirty: dirtyKeys,
    ensureLabels,

    // A new task's issue: created first, so its number is the key. Returns {key, issue} for the caller's local write.
    async create(project, props, links = {}) {
      const repo = repoOrThrow(project);
      const issue = toIssue({ key: '#0', props, links });
      await ensureLabels(repo, issue.labels);
      const made = await api().send('POST', `repos/${repo}/issues`, { title: issue.title, body: issue.body, labels: issue.labels });
      meta.set(`gh:id:${project}:${made.number}`, made.id);
      return { key: `#${made.number}`, made };
    },
    // After the local write of a created task: what GitHub holds is agreed, then links and overflow go up.
    async created(project, key, made) {
      const repo = repoOrThrow(project);
      const n = store.getNode(tid(project, key));
      const issue = canonical(n);
      if (issue.overflow) await pushOverflow(project, repo, key, issue.overflow);
      setJ(`gh:sync:${project}:${key}`, { h: issueHash(issue), status: n.props.status, r: rawHash(made) });
      return gs.push(project, { keys: [key] });
    },

    // Pushes dirty tasks (all, or `keys`); a failure is kept per task for the daemon's retry and `status`.
    push(project, { keys } = {}) {
      return serial(project, async () => {
        const repo = repoOrThrow(project);
        const out = { pushed: [], failed: [], conflicts: [], applied: [], created: [], comments: 0 };
        const want = keys ? new Set(keys) : null;
        for (const n of tasks(project)) {
          if (want && !want.has(n.key)) continue;
          try {
            if (await pushTask(project, repo, n, out)) out.pushed.push(n.key);
            meta.del(`gh:fail:${project}:${n.key}`);
          } catch (e) {
            meta.set(`gh:fail:${project}:${n.key}`, `${iso()} ${e.message}`);
            out.failed.push({ key: n.key, error: e.message });
          }
        }
        meta.set(`gh:pushed:${project}`, iso());
        return out;
      });
    },

    // Issues changed on GitHub since the last pull (pull requests skipped), applied in update order.
    pull(project) {
      return serial(project, async () => {
        const repo = repoOrThrow(project);
        const since = meta.get(`gh:since:${project}`);
        const list = (await api().paginate(`repos/${repo}/issues?state=all&sort=updated&direction=asc&per_page=100${since ? `&since=${encodeURIComponent(since)}` : ''}`))
          .filter((i) => !i.pull_request);
        const out = { applied: [], created: [], comments: 0, conflicts: [], ...(!since && { fill: true }) };
        let max = since ?? '';
        for (const issue of list) {
          await applyIssue(project, repo, issue, out);
          if (issue.updated_at > max) max = issue.updated_at;
        }
        if (max) meta.set(`gh:since:${project}`, max);
        meta.set(`gh:pulled:${project}`, clock());
        return out;
      });
    },
    // A read's pull: only when the last one is older than staleMs; offline or refused, the local copy answers.
    async pullIfStale(project) {
      if (!on(project) || clock() - Number(meta.get(`gh:pulled:${project}`) ?? 0) < staleMs) return null;
      try { return await gs.pull(project); } catch (e) { log(`pull failed: ${e.message}`); return null; }
    },

    // Turns sub-issues and dependencies back on after an endpoint was found missing, and sends every link again
    // (one GitHub already has answers 422 and is skipped).
    retryLinks(project) {
      meta.del(`gh:nodeps:${project}`);
      meta.del(`gh:nosub:${project}`);
      for (const r of meta.list(`gh:links:${project}:`)) meta.del(r.k);
      return gs.push(project);
    },

    status(project) {
      const fails = meta.list(`gh:fail:${project}:`).map((r) => ({ key: r.k.split(':').pop(), error: r.v }));
      const pulled = Number(meta.get(`gh:pulled:${project}`) ?? 0);
      return { store: on(project) ? 'github' : cfg(project).store ?? 'db', repo: repoOf(project), lastPull: pulled ? new Date(pulled).toISOString() : null,
        lastPush: meta.get(`gh:pushed:${project}`) ?? null, dirty: dirtyKeys(project), failed: fails,
        ...(meta.get(`gh:nodeps:${project}`) && { dependencies: 'hidden block only' }), ...(meta.get(`gh:nosub:${project}`) && { subIssues: 'hidden block only' }) };
    },
  };
  return gs;
}
