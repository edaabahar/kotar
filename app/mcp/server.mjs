// kotar board MCP server (stdio, newline-delimited JSON-RPC, no dependencies): the board service and the steered
// knowledge-graph search as tools. Store: KOTAR_DB or ~/.kotar/kotar.db. Run with node --experimental-sqlite (22.12).
import readline from 'node:readline';
import { openStore, defaultDbPath } from '../store/store.mjs';
import { mcpHandler } from './tools.mjs';

const handle = mcpHandler(openStore(defaultDbPath()), { actor: process.env.KOTAR_ACTOR || 'claude' });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  const res = handle(req);
  if (res) send(res);
});
