// node --experimental-sqlite --no-warnings app/github/gh.test.mjs : the gh client on the fake (no network).
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ghClient, ghCli, parseInclude, GhError } from './gh.mjs';
import { fakeGitHub } from './fake.mjs';

// `gh api --include` output
const r = parseInclude('HTTP/2.0 403 Forbidden\r\nRetry-After: 7\r\nLink: <https://api.github.com/x?page=2>; rel="next"\r\n\r\n{"message":"slow down"}');
assert.deepEqual([r.status, r.headers['retry-after'], r.data.message], [403, '7', 'slow down']);
assert.deepEqual(parseInclude('HTTP/2.0 204 No Content\n\n'), { status: 204, headers: {}, data: null });

// time is injected: sleep moves the clock
const setup = (opts = {}) => {
  const fake = fakeGitHub();
  const slept = [];
  const gh = ghClient({ transport: fake.transport, now: () => fake.clock.t, sleep: async (ms) => { slept.push(ms); fake.clock.t += ms; }, ...opts });
  return { fake, gh, slept };
};

// a 403 with retry-after waits that long, then succeeds
{
  const { fake, gh, slept } = setup();
  fake.refuse(2, { status: 403, headers: { 'retry-after': '3' } });
  const made = await gh.send('POST', 'repos/o/r/issues', { title: 'a' });
  assert.equal(made.number, 1);
  assert.deepEqual(slept.filter((ms) => ms === 3000).length, 2); // (plus the create pacing, slower after a refusal)
  assert.equal(fake.calls.length, 3);
}
// 429 / primary limit with x-ratelimit-reset waits until the reset
{
  const { fake, gh, slept } = setup();
  fake.refuse(1, { status: 429, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(fake.clock.t / 1000) + 20) } });
  await gh.get('repos/o/r');
  assert.ok(slept[0] >= 20_000 && slept[0] <= 22_000, String(slept));
}
// a secondary limit without headers waits a minute (doubling), a plain 403 or 404 is an error at once
{
  const { fake, gh, slept } = setup();
  fake.refuse(1, { status: 403, message: 'You have exceeded a secondary rate limit' });
  await gh.get('repos/o/r');
  assert.deepEqual(slept, [60_000]);
  fake.refuse(1, { status: 403, message: 'Resource not accessible by integration' });
  await assert.rejects(gh.get('repos/o/r'), (e) => e instanceof GhError && e.status === 403);
  await assert.rejects(gh.get('repos/o/other'), (e) => e instanceof GhError && e.status === 404);
}
// gives up after `tries`
{
  const { fake, gh } = setup({ tries: 3 });
  fake.refuse(5, { status: 403, headers: { 'retry-after': '1' } });
  await assert.rejects(gh.get('repos/o/r'), /403/);
}
// creates are paced (1 per second by default), slower after a refusal (a clock only sleep moves)
{
  const fake = fakeGitHub();
  const slept = [];
  let t = 0;
  const gh = ghClient({ transport: fake.transport, now: () => t, sleep: async (ms) => { slept.push(ms); t += ms; } });
  await gh.send('POST', 'repos/o/r/issues', { title: 'a' });
  await gh.send('POST', 'repos/o/r/issues', { title: 'b' });
  assert.deepEqual(slept, [1000]);
  await gh.send('PATCH', 'repos/o/r/issues/1', { title: 'a2' }); // other writes are not paced
  assert.equal(slept.length, 1);
  fake.refuse(1, { status: 403, headers: { 'retry-after': '1' } });
  await gh.send('POST', 'repos/o/r/issues', { title: 'c' });
  slept.length = 0;
  await gh.send('POST', 'repos/o/r/issues', { title: 'd' });
  assert.deepEqual(slept, [1800], 'the gap after a refusal (2 s, easing back by 10% per success)');
}
// pagination follows the Link header
{
  const { fake, gh } = setup();
  for (let i = 0; i < 230; i++) fake.userCreate({ title: `t${i}` });
  const all = await gh.paginate('repos/o/r/issues?state=all&per_page=100');
  assert.equal(all.length, 230);
  assert.equal(fake.calls.filter((c) => c.method === 'GET').length, 3);
}
// nit: a 200 that is not a list is an error, not an empty page
{
  const { gh } = setup();
  await assert.rejects(gh.paginate('repos/o/r'), /expected a list/);
}
// review 8: gh exits before reading a large body (EPIPE): the request answers, nothing is thrown at the process
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kotar-gh-'));
  const bin = path.join(dir, 'gh');
  fs.writeFileSync(bin, '#!/bin/sh\nprintf "HTTP/2.0 201 Created\\r\\n\\r\\n{\\"number\\": 7}"\nexit 0\n', { mode: 0o755 });
  let uncaught = null;
  const onErr = (e) => { uncaught = e; };
  process.on('uncaughtException', onErr);
  const r = await ghCli({ bin })('POST', 'repos/o/r/issues', { title: 't', body: 'x'.repeat(4 << 20) });
  await new Promise((res) => setTimeout(res, 50));
  process.off('uncaughtException', onErr);
  assert.deepEqual([r.status, r.data.number, uncaught], [201, 7, null]);
  const bad = path.join(dir, 'gh-bad');
  fs.writeFileSync(bad, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await assert.rejects(ghCli({ bin: bad })('POST', 'repos/o/r/issues', { body: 'x'.repeat(1 << 20) }), /no response|gh POST/);
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log('gh ok');
