import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TOKEN = 'pk_test_SECRET';
let api, base, seen, limited;

before(async () => {
  api = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c)).on('end', () => {
      seen.push({ method: req.method, url: decodeURIComponent(req.url), auth: req.headers.authorization, body });
      const json = (code, o, h = {}) => res.writeHead(code, { 'content-type': 'application/json', ...h }).end(JSON.stringify(o));
      if (req.url.includes('/bad')) return json(401, { err: `Token invalid ${req.headers.authorization}` });
      if (req.url.includes('/limited') && !limited) {
        limited = true;
        return json(429, { err: 'Rate limit reached' }, { 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000)) });
      }
      if (req.method === 'DELETE') return res.writeHead(204).end();
      json(200, { tasks: [{ id: 'a', name: 'One', status: { status: 'open', color: 'x' }, junk: 1 }], last_page: true });
    });
  });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${api.address().port}`;
});
after(() => api.close());

async function run(calls, env = { CLICKUP_API_TOKEN: TOKEN }) {
  seen = [];
  limited = false;
  const home = env.HOME || mkdtempSync(join(tmpdir(), 'cu-'));
  const p = spawn(process.execPath, [new URL('../server/index.mjs', import.meta.url).pathname], {
    env: { PATH: process.env.PATH, HOME: home, CLICKUP_API_BASE: base, ...env },
  });
  const out = [];
  const rl = createInterface({ input: p.stdout });
  const done = new Promise((r) => rl.on('line', (l) => (out.push(JSON.parse(l)), out.length === calls.length && r())));
  calls.forEach((c, i) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, ...c }) + '\n'));
  await done;
  p.kill();
  return out.sort((a, b) => a.id - b.id);
}
const tool = (name, args) => ({ method: 'tools/call', params: { name, arguments: args } });
const text = (r) => r.result.content[0].text;

test('lists a read-only and a write tool', async () => {
  const [init, list] = await run([{ method: 'initialize', params: {} }, { method: 'tools/list' }]);
  assert.ok(init.result.instructions.length < 2000);
  assert.deepEqual(list.result.tools.map((t) => [t.name, t.annotations.readOnlyHint]), [['clickup_get', true], ['clickup_write', false]]);
});

test('reads with raw token header, array query and field selection', async () => {
  const [r] = await run([tool('clickup_get', { path: '/v2/team/1/task', query: { statuses: ['to do', 'x'], page: 0, custom_fields: [{ field_id: 'f' }] }, fields: ['tasks.id', 'tasks.status.status', 'last_page'] })]);
  assert.deepEqual(JSON.parse(text(r)), { tasks: [{ id: 'a', status: { status: 'open' } }], last_page: true });
  assert.equal(seen[0].auth, TOKEN);
  assert.equal(seen[0].url, '/api/v2/team/1/task?statuses[]=to+do&statuses[]=x&page=0&custom_fields=[{"field_id":"f"}]');
});

test('writes JSON and handles an empty answer', async () => {
  const [a, b] = await run([tool('clickup_write', { method: 'POST', path: '/v2/list/1/task', body: { name: 'N' } }), tool('clickup_write', { method: 'DELETE', path: '/v2/task/a' })]);
  assert.ok(!a.result.isError);
  assert.match(text(b), /^OK \(HTTP 204/);
  assert.equal(seen.find((s) => s.method === 'POST').body, '{"name":"N"}');
});

test('never returns the token, even when ClickUp echoes it', async () => {
  const [r] = await run([tool('clickup_get', { path: '/v2/bad' })]);
  assert.ok(r.result.isError);
  assert.ok(!text(r).includes(TOKEN));
});

test('retries once after a 429', async () => {
  const [r] = await run([tool('clickup_get', { path: '/v2/limited' })]);
  assert.ok(!r.result.isError);
  assert.equal(seen.length, 2);
});

test('refuses paths outside the API and GET through the write tool', async () => {
  const bad = ['https://evil.test/v2/x', '//evil.test/v2/x', '/v2/../../x', '/v2/%2e%2e/%2e%2e/x', '/v2/a?b=1', '/v2/@evil.test\\x'];
  const rs = await run([...bad.map((path) => tool('clickup_get', { path })), tool('clickup_write', { method: 'GET', path: '/v2/user' })]);
  rs.forEach((r) => assert.ok(r.result.isError));
  assert.equal(seen.length, 0);
});

test('explains setup without a token, and falls back to the token file', async () => {
  const [r] = await run([tool('clickup_get', { path: '/v2/user' })], { CLICKUP_API_TOKEN: '${user_config.clickup_token}' });
  assert.match(text(r), /Configure options/);
  const HOME = mkdtempSync(join(tmpdir(), 'cu-'));
  mkdirSync(join(HOME, '.config/clickup'), { recursive: true });
  writeFileSync(join(HOME, '.config/clickup/token'), 'pk_file\n');
  await run([tool('clickup_get', { path: '/v2/user' })], { HOME });
  assert.equal(seen[0].auth, 'pk_file');
});
