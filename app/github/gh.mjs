// Store: github, the transport: GitHub's REST API through the `gh` CLI (the user's own login; no token here, no
// dependency). A transport is `async (method, path, body) => {status, headers, data}`; `ghCli` runs `gh api`, tests
// pass app/github/fake.mjs. The client on top paginates, waits out rate limits (403/429 with retry-after or
// x-ratelimit-reset, secondary limits) and paces issue creation; time is injected (sleep, now).
import { execFile } from 'child_process';

export class GhError extends Error {
  constructor(method, path, status, data) {
    super(`gh ${method} ${path}: ${status} ${data?.message ?? (typeof data === 'string' ? data.slice(0, 200) : '')}`.trim());
    this.status = status;
    this.data = data;
  }
}

// `gh api --include` prints the status line and headers, a blank line, then the body.
export function parseInclude(out) {
  const text = String(out ?? '');
  const sep = text.search(/\r?\n\r?\n/);
  const head = sep < 0 ? text : text.slice(0, sep);
  const rest = sep < 0 ? '' : text.slice(sep).replace(/^\r?\n\r?\n/, '');
  const [statusLine, ...lines] = head.split(/\r?\n/);
  const status = Number(statusLine.match(/^HTTP\/[\d.]+ (\d{3})/)?.[1] ?? 0);
  const headers = {};
  for (const l of lines) {
    const i = l.indexOf(':');
    if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
  }
  let data = rest;
  try { data = rest.trim() ? JSON.parse(rest) : null; } catch { /* not JSON */ }
  return { status, headers, data };
}

// The real transport: one `gh api` per request, JSON body on stdin.
export const ghCli = ({ bin = 'gh', timeout = 60_000 } = {}) => (method, path, body) => new Promise((resolve, reject) => {
  const args = ['api', '-X', method, '--include', '-H', 'Accept: application/vnd.github+json', path];
  if (body !== undefined) args.push('--input', '-');
  const child = execFile(bin, args, { maxBuffer: 1 << 28, encoding: 'utf8', timeout }, (err, stdout) => {
    const r = parseInclude(stdout);
    if (r.status) return resolve(r);
    reject(new Error(`gh ${method} ${path}: ${err?.message ?? 'no response'}`));
  });
  // gh may exit before reading a large body (EPIPE): the exit callback above answers, the pipe error must not throw
  child.stdin.on('error', () => {});
  if (body !== undefined) child.stdin.end(JSON.stringify(body));
});

const nextLink = (link) => link?.split(',').map((s) => s.match(/<([^>]+)>;\s*rel="next"/)).find(Boolean)?.[1] ?? null;
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The client: api (one request, rate limits waited out), paginate (all pages of a list), paced creates.
export function ghClient({ transport = ghCli(), sleep = realSleep, now = Date.now, pace = 1000, tries = 8, log = () => {} } = {}) {
  let lastCreate = -Infinity;
  let gap = pace;
  // How long a refusal asks us to wait, or null when it is not a rate limit.
  const waitOf = (r, attempt) => {
    if (r.status !== 403 && r.status !== 429) return null;
    const h = r.headers ?? {};
    if (h['retry-after']) return Number(h['retry-after']) * 1000;
    if (h['x-ratelimit-remaining'] === '0' && h['x-ratelimit-reset']) return Math.max(0, Number(h['x-ratelimit-reset']) * 1000 - now()) + 1000;
    if (/rate limit/i.test(r.data?.message ?? '')) return 60_000 * 2 ** attempt; // secondary limit without a header
    return null;
  };
  const api = async (method, path, body) => {
    const isCreate = method === 'POST' && /\/issues$/.test(path.split('?')[0]);
    for (let attempt = 0; ; attempt++) {
      if (isCreate) {
        const wait = lastCreate + gap - now();
        if (wait > 0) await sleep(wait);
        lastCreate = now();
      }
      const r = await transport(method, path, body);
      if (r.status >= 200 && r.status < 300) {
        if (isCreate) gap = Math.max(pace, gap * 0.9); // back towards the base pace
        return r;
      }
      const wait = waitOf(r, attempt);
      if (wait === null || attempt + 1 >= tries) throw new GhError(method, path, r.status, r.data);
      if (isCreate) gap = Math.min(gap * 2, 60_000); // slower after a refusal
      log(`GitHub rate limit (${r.status}): waiting ${Math.ceil(wait / 1000)} s`);
      await sleep(wait);
    }
  };
  return {
    api,
    get: async (path) => (await api('GET', path)).data,
    send: async (method, path, body) => (await api(method, path, body)).data,
    async paginate(path) {
      const out = [];
      let next = path;
      while (next) {
        const r = await api('GET', next);
        if (!Array.isArray(r.data)) throw new GhError('GET', next, r.status, { message: 'expected a list' });
        out.push(...r.data);
        const link = nextLink(r.headers?.link);
        next = link ? link.replace(/^https:\/\/api\.github\.com\//, '') : null;
      }
      return out;
    },
  };
}
