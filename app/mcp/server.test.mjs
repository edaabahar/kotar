// node app/mcp/server.test.mjs : starts the server on a temporary db and talks JSON-RPC to it.
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kotar-mcp-'));
const server = path.join(path.dirname(fileURLToPath(import.meta.url)), 'server.mjs');
const p = spawn(process.execPath, ['--experimental-sqlite', '--no-warnings', server], { env: { ...process.env, KOTAR_DB: path.join(dir, 'k.db') }, cwd: dir });
const pending = new Map();
let buf = '';
p.stdout.on('data', (d) => {
  buf += d;
  for (let i; (i = buf.indexOf('\n')) >= 0; ) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    pending.get(msg.id)?.(msg);
  }
});
let n = 0;
const rpc = (method, params) => new Promise((res) => {
  const id = ++n;
  pending.set(id, res);
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
const call = async (name, args = {}) => {
  const r = (await rpc('tools/call', { name, arguments: args })).result;
  return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
};

const init = await rpc('initialize', { protocolVersion: '2025-06-18' });
assert.equal(init.result.serverInfo.name, 'kotar-board');
const tools = (await rpc('tools/list')).result.tools.map((t) => t.name);
assert.ok(tools.includes('startable') && tools.includes('kg_steer'));
for (const t of ['task_claim', 'task_release', 'land_lock', 'land_unlock']) assert.ok(tools.includes(t), t);

assert.match((await call('board')).error, /no kotar project/); // the temp folder is no project
assert.deepEqual(await call('project_list'), []);
const exited = new Promise((r) => p.on('exit', r));
p.kill();
await exited; // Windows keeps the folder locked until the process is gone
fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
console.log('mcp ok');
