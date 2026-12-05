// kotar dashboard: plain ES module, no build. Views by hash route; a WebSocket keeps them live (every event for the
// open project re-renders the view; commands go over the socket and come back as ack or reject).
// Shell: #side (sidebar), #app (the list view) and #panel (the task view, for #/<p>/task/<KEY>).
const $side = document.getElementById('side');
const $app = document.getElementById('app');
const $panel = document.getElementById('panel');
const $menu = document.getElementById('menu');
const VIEW_NAMES = ['board', 'inbox', 'sessions', 'time', 'graph', 'settings'];
const COLS = ['new', 'queued', 'hold', 'running', 'merge-pending', 'stuck'];

// h('div.card', {onclick}, ...children): elements only through textContent, never HTML from data.
function h(tag, attrs = {}, ...kids) {
  const [name, ...cls] = tag.split('.');
  const el = document.createElement(name);
  if (cls.length) el.className = cls.join(' ');
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(Infinity)) if (k !== null && k !== undefined && k !== false) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
}
const toast = (text, ms = 4000) => {
  const t = h('div', {}, text);
  document.getElementById('toast').append(t);
  setTimeout(() => t.remove(), ms);
};
const get = async (p) => {
  const r = await fetch(p);
  const j = await r.json();
  if (!r.ok) throw new Error(j.error);
  return j;
};

// Socket with reconnect: hello{since} gets only the missed events.
let ws, seq = 0, nextId = 1;
const pending = new Map();
const derived = new Map();
let projectList = null; // the snapshot's `projects` (same shape as /api/projects)
// One status node, moved into each new sidebar, so the socket can update it without a render.
const $status = h('div.status', {}, h('span.dot', { 'aria-hidden': 'true' }), h('span', {}, 'connecting'));
const setStatus = (s, text) => { $status.className = `status ${s}`; $status.lastChild.textContent = text; };
function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws${location.search}`);
  ws.onopen = () => { setStatus('live', 'live'); ws.send(JSON.stringify({ type: 'hello', since: seq })); };
  ws.onclose = () => { setStatus('down', 'reconnecting'); setTimeout(connect, 1500); };
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.type === 'snapshot') { seq = Math.max(seq, msg.seq); projectList = msg.projects ?? projectList; msg.derived.forEach((d) => derived.set(d.project, d)); rerender(); }
    if (msg.type === 'event') { seq = Math.max(seq, msg.seq); if (!route().p || msg.project === route().p) rerender(); }
    if (msg.type === 'derived') { derived.set(msg.project, msg); if (!route().p || msg.project === route().p) rerender(); }
    if (msg.type === 'ack' || msg.type === 'reject') {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.type === 'ack') p?.resolve(msg.result); else { toast(`Refused: ${msg.why}`); p?.reject(new Error(msg.why)); rerender(); }
    }
  };
}
const cmd = (op, args) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ type: 'cmd', id, op, args }));
});

const route = () => {
  const [, p, view = 'board', key] = location.hash.replace(/^#\/?/, '/').split('/').map(decodeURIComponent);
  return { p: p || null, view, key };
};
let timer = null;
const rerender = () => { clearTimeout(timer); timer = setTimeout(render, 120); };
const setSide = (on) => { document.body.classList.toggle('side-open', on); $menu.setAttribute('aria-expanded', String(on)); };
$menu.addEventListener('click', () => setSide(!document.body.classList.contains('side-open')));
window.addEventListener('hashchange', () => { setSide(false); render(); });
// A click outside an open ⋯ menu closes it (its toggle then catches up on the renders it held back).
document.addEventListener('click', (e) => document.querySelectorAll('details.menu[open]').forEach((m) => m.contains(e.target) || m.removeAttribute('open')));
// Esc: closes an open menu, then the narrow-screen sidebar, then the task panel. Never while a dialog (ask() has its
// own Esc) is open or a text field has focus.
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || document.querySelector('dialog[open]')) return;
  const menu = document.querySelector('details.menu[open]');
  if (menu) { menu.removeAttribute('open'); menu.querySelector('summary').focus(); return; }
  if (['TEXTAREA', 'INPUT', 'SELECT'].includes(document.activeElement?.tagName)) return;
  if (document.body.classList.contains('side-open')) { setSide(false); $menu.focus(); return; }
  const r = route();
  if (r.p && r.view === 'task') location.hash = `#/${r.p}/${lastView}`;
});

// The task route shows the last list view (board by default) in #app and the task in #panel.
let lastView = 'board';
async function render() {
  if (document.querySelector('details.menu[open]')) return; // a live event must not close the menu in use
  const r = route();
  if (r.view !== 'task') lastView = VIEWS[r.view] ? r.view : 'board';
  try {
    const d = r.p ? derived.get(r.p) : null;
    const [main, panel, side] = await Promise.all([
      r.p ? VIEWS[lastView](r.p) : projects(),
      r.p && r.view === 'task' ? VIEWS.task(r.p, r.key) : null,
      renderSide(r, d)]);
    const focus = document.activeElement?.id;
    if (document.activeElement?.tagName === 'TEXTAREA' || document.activeElement?.tagName === 'INPUT') return; // don't wipe typing
    const was = $panel.dataset.k;
    swap($side, 'side', side);
    swap($app, `${r.p}/${lastView}`, [pageHead(r.p, lastView, d), main]);
    $panel.hidden = !panel;
    swap($panel, panel ? r.key : '', panel ? [panel] : []);
    if (focus) document.getElementById(focus)?.focus();
    if (panel && was !== r.key) document.getElementById('panel-h')?.focus();
    else if (!panel && was) [...$app.querySelectorAll('a')].find((a) => a.getAttribute('href') === `#/${r.p}/task/${was}`)?.focus();
  } catch (e) {
    $app.replaceChildren(h('p.bad', {}, e.message));
  }
}
// Replace a pane's content; when it shows the same thing as before (key), keep its scroll and that of its board columns.
function swap(el, key, kids) {
  const boxes = () => [el, ...el.querySelectorAll('.cols, .col')];
  const kept = el.dataset.k === key ? boxes().map((b) => [b.scrollTop, b.scrollLeft]) : [];
  el.replaceChildren(...kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false));
  el.dataset.k = key;
  boxes().forEach((b, i) => { if (kept[i]) [b.scrollTop, b.scrollLeft] = kept[i]; });
}

async function renderSide(r, d) {
  projectList ??= await get('/api/projects');
  const open = (id) => Object.entries(derived.get(id)?.counts ?? {}).reduce((n, [s, c]) => n + (s === 'done' ? 0 : c), 0);
  const here = (on) => (on ? 'page' : null);
  return [
    h('a.brand', { href: '#/' }, h('span.logo', { 'aria-hidden': 'true' }, 'k'), 'kotar'),
    r.p ? h('button.primary.wide', { onclick: () => newTask(r.p) }, '+ New task') : null,
    h('div.side-h', { id: 'side-projects' }, 'Projects'),
    h('nav', { 'aria-labelledby': 'side-projects' }, projectList.map((p) => h('a', { href: `#/${p.id}/board`, 'aria-current': here(p.id === r.p) },
      p.id, h('span.pill', { title: 'open tasks' }, open(p.id))))),
    r.p ? [h('div.side-h', { id: 'side-views' }, r.p),
      h('nav.views', { 'aria-labelledby': 'side-views' }, VIEW_NAMES.map((v) => h('a', { href: `#/${r.p}/${v}`, 'aria-current': here(v === lastView) },
        v, v === 'inbox' && inboxCount(r.p) ? h('span.pill.hot', { title: 'wait on you' }, inboxCount(r.p)) : null)))] : null,
    h('div.side-foot', {}, $status, r.p ? [leaseLine(d), checkpointLine(d)] : null),
  ];
}
function pageHead(p, view, d) {
  return h('header.page-h', {},
    h('div', {}, p ? h('div.crumb', {}, p) : null, h('h1', {}, p ? view : 'Projects')),
    p && d?.checkpoint?.due ? h('button.primary', { onclick: () => cmd('intent', { project: p, op: 'checkpoint' }) }, 'Run checkpoint') : null);
}
const inboxCount = (p) => { const i = derived.get(p)?.inbox; return i ? i.questions + i.plans + i.stuck : 0; };

function leaseLine(d) {
  if (!d?.lease) return h('span.muted', {}, 'no kotar session');
  if (!d.lease.live) return h('span.warn', {}, `kotar session gone (last ${d.lease.host})`);
  return h('span.ok', {}, `managed on ${d.lease.host}`);
}
function checkpointLine(d) {
  const c = d?.checkpoint;
  if (!c) return null;
  return c.due ? h('span.warn', {}, `checkpoint due: ${c.why}`) : c.waiting ? h('span.muted', {}, `${c.waiting} merges wait for the checkpoint`) : null;
}

async function projects() {
  const list = projectList = await get('/api/projects');
  return h('div', {}, h('div.grid', {}, list.map((p) => {
    const d = derived.get(p.id);
    return h('div.card', {},
      h('a', { href: `#/${p.id}/board` }, h('strong', {}, p.id)), h('div.muted.key', {}, p.root ?? ''),
      h('div.row', {}, Object.entries(p.counts).map(([s, n]) => h('span.badge', {}, `${s} ${n}`))),
      h('div.row', {}, leaseLine(d), inboxCount(p.id) ? h('a.warn', { href: `#/${p.id}/inbox` }, `${inboxCount(p.id)} wait on you`) : null, checkpointLine(d)));
  })), list.length ? null : h('p.muted', {}, 'No projects yet: import one with app/store/import.mjs.'));
}

function taskCard(p, t, d) {
  const ok = d?.startable.includes(t.key);
  const why = d?.waiting.find((w) => w.key === t.key)?.why;
  // A menu item closes its menu first, so the render it held back runs (see render()).
  const act = (label, fn, primary) => h(`button${primary ? '.primary' : ''}`, { onclick: (e) => { e.stopPropagation(); e.currentTarget.closest('details')?.removeAttribute('open'); fn().catch(() => {}); } }, label);
  const tr = (to) => () => cmd('transition', { project: p, key: t.key, to, ver: t.ver });
  // One visible action (Start or Plan); the rest sit in the ⋯ menu.
  const main = ['new', 'queued'].includes(t.status) && ok ? act('Start', () => cmd('intent', { project: p, op: 'start', task: t.key }), true)
    : why === 'plan not approved' ? act('Plan', async () => { location.hash = `#/${p}/task/${t.key}`; }) : null;
  const more = [
    t.status === 'new' ? act('Queue', tr('queued')) : null,
    ['new', 'queued', 'running'].includes(t.status) ? act('Hold', tr('hold')) : null,
    ['hold', 'stuck'].includes(t.status) ? act('Queue again', tr('queued')) : null].filter(Boolean);
  return h(`div.card.task${route().key === t.key ? '.sel' : ''}`, { draggable: 'true', ondragstart: (e) => e.dataTransfer.setData('text/plain', JSON.stringify({ key: t.key, ver: t.ver })) },
    h('a.open', { href: `#/${p}/task/${t.key}`, id: `card-${t.key}` }, h('span.key', {}, t.key), h('span.title', {}, t.title)),
    h('div.row', {}, h(`span.badge.${t.priority}`, {}, t.priority), t.area ? h('span.badge', {}, t.area) : null, t.risk ? h('span.badge', {}, `risk ${t.risk}`) : null, t.size ? h('span.badge', {}, t.size) : null),
    ['new', 'queued'].includes(t.status) ? h('div.why.muted', {}, ok ? h('span.ok', {}, 'can start') : why) : null,
    main || more.length ? h('div.row.acts', {}, main, h('span.grow'), more.length ? h('details.menu', { ontoggle: (e) => e.target.open || rerender() },
      h('summary', { id: `more-${t.key}`, 'aria-label': `More actions for ${t.key}`, title: 'More actions' }, '⋯'), h('div.menu-list', {}, more)) : null) : null);
}

const VIEWS = {
  async board(p) {
    const [tasks, d] = [await get(`/api/p/${p}/board`), derived.get(p) ?? await get(`/api/p/${p}/derived`)];
    const cols = COLS.map((s) => {
      const col = h(`div.col.st-${s}`, {
        ondragover: (e) => { e.preventDefault(); col.classList.add('over'); },
        ondragleave: () => col.classList.remove('over'),
        ondrop: (e) => {
          e.preventDefault();
          col.classList.remove('over');
          const { key, ver } = JSON.parse(e.dataTransfer.getData('text/plain'));
          // optimistic: move the card now; a reject re-renders from the server
          const card = [...document.querySelectorAll('.task')].find((c) => c.querySelector('.key')?.textContent === key);
          if (card) col.append(card);
          (s === 'running' ? cmd('intent', { project: p, op: 'start', task: key }) : cmd('transition', { project: p, key, to: s, ver })).catch(() => {});
        },
      }, h('div.col-h', {}, h('h2', {}, s), h('span.pill', {}, tasks.filter((t) => t.status === s).length)), tasks.filter((t) => t.status === s).map((t) => taskCard(p, t, d)));
      return col;
    });
    return h('div.cols', {}, cols);
  },

  async inbox(p) {
    const i = await get(`/api/p/${p}/inbox`);
    const answer = (q, a) => cmd('answer', { project: p, id: q.id, answer: a });
    return h('div', {},
      h('h2', {}, `Questions ${i.questions.length}`),
      i.questions.map((q) => {
        const free = h('input', { id: `ans-${q.id}`, 'aria-label': `Answer ${q.id}`, placeholder: 'Or write an answer' });
        return h('div.card', {}, h('div', {}, q.task ? h('a', { href: `#/${p}/task/${q.task}` }, q.task) : null, ' ', q.text),
          h('div.row', {}, (q.options ?? []).map((o, n) => h(`button${n === 0 ? '.primary' : ''}`, { title: o.description ?? '', onclick: () => answer(q, o.label) }, o.label))),
          h('div.row', {}, free, h('button', { onclick: () => free.value && answer(q, free.value) }, 'Send')));
      }),
      h('h2', {}, `Plans to approve ${i.plans.length}`),
      i.plans.map((t) => h('div.card', {}, h('a', { href: `#/${p}/task/${t.key}` }, h('strong', {}, t.key), ' ', t.title),
        t.short ? h('pre', {}, t.short) : h('div.muted', {}, 'no short plan'),
        h('div.row', {}, h('button.primary', { onclick: () => cmd('approve', { project: p, key: t.key }) }, 'Approve'),
          h('button', { onclick: () => change(p, t.key) }, 'Change')))),
      h('h2', {}, `Stuck ${i.stuck.length}`),
      i.stuck.map((t) => h('div.card', {}, h('a', { href: `#/${p}/task/${t.key}` }, h('strong', {}, t.key), ' ', t.title), h('div.bad', {}, t.reason),
        h('div.row', {}, h('button', { onclick: () => cmd('transition', { project: p, key: t.key, to: 'queued', reason: 'requeued from the UI' }) }, 'Queue again')))));
  },

  async task(p, key) {
    const t = await get(`/api/p/${p}/task/${key}`);
    const pr = t.props;
    const guidance = h('textarea', { id: 'guidance', 'aria-label': 'Guidance' }, pr.sections?.Guidance ?? '');
    const save = () => cmd('update', { project: p, key, ver: t.ver, patch: { sections: { Guidance: guidance.value } } }).then(() => { guidance.blur(); toast('Saved'); rerender(); });
    // Rendered only into #panel: one stacked column under a sticky header (key, title, ×).
    return h('div', {},
      h('div.panel-h', {},
        h('div', {}, h('span.key', {}, key), h('h2', { id: 'panel-h', tabindex: '-1' }, pr.title)),
        h('button.icon', { id: 'panel-x', 'aria-label': 'Close', title: 'Close (Esc)', onclick: () => { location.hash = `#/${p}/${lastView}`; } }, '×')),
      h('div.row', {}, h('span.badge', {}, pr.status), h(`span.badge.${pr.priority}`, {}, pr.priority), pr.area ? h('span.badge', {}, pr.area) : null,
        pr.size ? h('span.badge', {}, pr.size) : null, pr.risk ? h('span.badge', {}, `risk ${pr.risk}`) : null,
        pr.approved ? h('span.badge.ok', {}, `approved ${String(pr.approved).slice(0, 16)}`) : null, pr.session ? h('span.badge', {}, pr.session) : null),
      pr.short ? [h('h3', {}, 'Short plan'), h('pre', {}, pr.short)] : null,
      pr.sections?.Plan && !pr.approved ? h('div.row', {}, h('button.primary', { onclick: () => cmd('approve', { project: p, key }) }, 'Approve plan'), h('button', { onclick: () => change(p, key) }, 'Change')) : null,
      h('h3', {}, 'Guidance'), guidance, h('div.row', {}, h('button.primary', { onclick: save }, 'Save guidance')),
      Object.entries(pr.sections ?? {}).filter(([k]) => k !== 'Guidance').map(([k, v]) => [h('h3', {}, k), h('pre', {}, v)]),
      h('h3', {}, 'Files'), t.files.length ? h('ul', {}, t.files.map((f) => h('li', {}, f))) : h('div.muted', {}, 'none'),
      t.blockedBy.length ? [h('h3', {}, 'Blocked by'), h('div.row', {}, t.blockedBy.map((k) => h('a', { href: `#/${p}/task/${k}` }, k)))] : null,
      t.blocks.length ? [h('h3', {}, 'Blocks'), h('div.row', {}, t.blocks.map((k) => h('a', { href: `#/${p}/task/${k}` }, k)))] : null,
      h('h3', {}, 'Time'), h('pre', {}, t.time),
      h('h3', {}, 'History'), h('table', {}, t.history.slice().reverse().map((e) => h('tr', {}, h('td.muted', {}, e.at.slice(5, 16).replace('T', ' ')), h('td', {}, e.op), h('td', {}, e.actor), h('td', {}, JSON.stringify(e.patch).slice(0, 80))))));
  },

  async sessions(p) {
    const [list, d] = [await get(`/api/p/${p}/sessions`), derived.get(p)];
    const running = (await get(`/api/p/${p}/board`)).filter((t) => ['running', 'merge-pending'].includes(t.status));
    return h('div', {}, h('div.row', {}, leaseLine(d)),
      h('h2', {}, 'Running'), h('table', {}, running.map((t) => {
        const hb = list.find((s) => s.task === t.key);
        const age = hb ? Math.round((Date.now() - Date.parse(hb.at)) / 60000) : null;
        return h('tr', {}, h('td', {}, h('a', { href: `#/${p}/task/${t.key}` }, t.key)), h('td', {}, t.status), h('td', {}, t.session ?? ''),
          h('td', {}, hb ? `${hb.state}${hb.note ? `: ${hb.note}` : ''}` : h('span.muted', {}, 'no heartbeat')), h('td', { class: age > 15 ? 'bad' : 'muted' }, age === null ? '' : `${age} min ago`));
      })),
      h('h2', {}, 'Last heartbeats'), h('table', {}, list.slice(0, 30).map((s) => h('tr', {}, h('td', {}, s.session), h('td', {}, s.task ?? ''), h('td', {}, s.state), h('td.muted', {}, s.at.slice(5, 16).replace('T', ' '))))));
  },

  async time(p) {
    const t = await get(`/api/p/${p}/time`);
    return h('div', {}, h('h2', {}, 'Open now'), h('pre', {}, t.now), h('h2', {}, 'Report'), h('pre', {}, t.report.replace(/```mermaid[\s\S]*?```/, '')));
  },

  graph: (p) => graphView(p),

  async settings(p) {
    const pr = await get(`/api/p/${p}/settings`);
    const c = pr.config ?? {};
    const sync = h('select', { id: 'sync', 'aria-label': 'Sync' }, ['manual', 'hourly', 'off'].map((v) => h('option', { value: v, ...(c.sync === v && { selected: true }) }, v)));
    return h('div', {}, h('div.muted.key', {}, pr.root),
      h('h3', {}, 'Sync (refs/kotar/state)'), sync,
      h('div.row', {}, h('button.primary', { onclick: () => cmd('settings', { project: p, config: { sync: sync.value } }).then(() => toast('Saved')) }, 'Save'),
        h('button', { onclick: () => cmd('sync', { project: p, push: true }).then((r) => toast(`Synced: ${r.imported} imported${r.pushed ? ', pushed' : ''}`)) }, 'Sync now')),
      h('h3', {}, 'Network'), h('p.muted', {}, 'Other machines: start the daemon with --lan (or put ngrok in front) and add http://<host>:4747/mcp with the token from ~/.kotar/token as an MCP server.'),
      h('h3', {}, 'Board config'), h('pre', {}, JSON.stringify(c, null, 2)));
  },
};

// A popup with one text box and a button per choice (the first is the default, Ctrl+Enter). Resolves
// { text, choice }, or text '' when closed with Esc or Cancel.
function ask(title, placeholder, choices = [['send', 'Send']]) {
  return new Promise((resolve) => {
    const text = h('textarea', { placeholder, 'aria-label': title, rows: 6 });
    const dlg = h('dialog.ask', {}, h('form', { method: 'dialog' },
      h('h2', {}, title), text,
      h('div.row', {}, choices.map(([v, label], i) => h(i ? 'button' : 'button.primary', { value: v }, label)),
        h('button', { value: '' }, 'Cancel'), h('span.muted', {}, `Ctrl+Enter: ${choices[0][1]}`))));
    text.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) dlg.close(choices[0][0]); });
    dlg.addEventListener('close', () => { dlg.remove(); const choice = dlg.returnValue; resolve({ text: choice ? text.value.trim() : '', choice }); });
    document.body.append(dlg);
    dlg.showModal();
    text.focus();
  });
}
// The user describes it in their own words; the kotar session sorts it (bug, enhancement, experiment), titles it and
// records it. Enqueue: the session also plans, approves and queues it; Create: it stays new for the user to look at.
async function newTask(p) {
  const { text, choice } = await ask('New task', 'What is wrong or what should change? One item or several, in your own words.',
    [['queue', 'Enqueue'], ['create', 'Create']]);
  if (!text) return;
  await cmd('intent', { project: p, op: 'report', args: { text, queue: choice === 'queue' } });
  toast(`Sent to the kotar session: it sorts it and ${choice === 'queue' ? 'queues it' : 'adds it as new'}`);
}
async function change(p, key) {
  const { text: what } = await ask(`Change the plan of ${key}`, 'What should change in the plan?');
  if (!what) return;
  const t = await get(`/api/p/${p}/task/${key}`);
  await cmd('update', { project: p, key, ver: t.ver, patch: { sections: { Guidance: `${t.props.sections?.Guidance ?? ''}\nPlan change (UI): ${what}`.trim() } } });
  await cmd('intent', { project: p, op: 'replan', task: key, args: { what } });
  toast('Sent to the kotar session');
}

// Steered graph search in the UI: open, then keep / drop / expand by click; close tells the graph what helped.
let search = null;
async function graphView(p) {
  const box = h('input', { id: 'kgq', placeholder: 'Search the project graph: words, a task key, a file', 'aria-label': 'Graph search', value: search?.query ?? '' });
  const go = async () => {
    const r = await cmd('kg_open', { project: p, query: box.value });
    search = { id: r.search, query: box.value, nodes: new Map(r.seeds.map((n) => [n.h, n])), edges: [], useful: new Set() };
    box.blur();
    rerender();
  };
  box.addEventListener('keydown', (e) => e.key === 'Enter' && go());
  const parts = [h('div.row', {}, box, h('button.primary', { onclick: go }, 'Search'))];
  if (search) {
    const expand = async (n, kind) => {
      const r = await cmd('kg_steer', { search: search.id, expand: { [n.h]: [kind] } });
      for (const f of r.frontier) { search.nodes.set(f.h, f); search.edges.push([n.h, f.h, kind]); }
      if (r.stop) toast('Search budget used: best results kept');
      rerender();
    };
    const finish = async () => {
      const r = await cmd('kg_close', { search: search.id, useful: [...search.useful], conclusion: 'from the dashboard' });
      toast(`Closed: ${r.edgesMoved} edge weights moved`);
      search = null;
      rerender();
    };
    const nodes = [...search.nodes.values()];
    parts.push(svgGraph(nodes, search.edges), h('div.row', {}, h('button', { onclick: finish }, 'Close search (teach the graph)')),
      h('table', {}, nodes.map((n) => h('tr', {},
        h('td', {}, h('label', {}, h('input', { type: 'checkbox', 'aria-label': `useful ${n.label}`, ...(search.useful.has(n.h) && { checked: true }), onchange: (e) => (e.target.checked ? search.useful.add(n.h) : search.useful.delete(n.h)) }), ' useful')),
        h('td', {}, h('span.badge', {}, n.kind), n.kind === 'task' ? h('a', { href: `#/${p}/task/${n.label.split(' ')[0]}` }, n.label) : n.label, n.via ? h('div.muted', {}, `via ${n.via}`) : null),
        h('td', {}, Object.entries(n.hops ?? {}).map(([k, c]) => h('button', { onclick: () => expand(n, k) }, `${k} ${c}`)))))));
  }
  return h('div', {}, parts);
}
function svgGraph(nodes, edges) {
  const W = 760, H = 320, R = 130;
  const pos = new Map(nodes.map((n, i) => [n.h, [W / 2 + R * 2.2 * Math.cos((2 * Math.PI * i) / nodes.length), H / 2 + R * Math.sin((2 * Math.PI * i) / nodes.length)]]));
  const ns = 'http://www.w3.org/2000/svg';
  const s = (tag, attrs, text) => { const el = document.createElementNS(ns, tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); if (text) el.textContent = text; return el; };
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', role: 'img', 'aria-label': 'Search graph' });
  for (const [a, b] of edges) { const [x1, y1] = pos.get(a), [x2, y2] = pos.get(b); svg.append(s('line', { x1, y1, x2, y2 })); }
  for (const n of nodes) {
    const [x, y] = pos.get(n.h);
    svg.append(s('circle', { cx: x, cy: y, r: 6, class: `node k-${n.kind}` }), s('text', { x: x + 9, y: y + 4 }, n.label.slice(0, 34)));
  }
  return svg;
}

connect();
render();
