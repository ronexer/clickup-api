#!/usr/bin/env node
// Local MCP server for the ClickUp public API. No dependencies; needs Node 18+.
// The token stays in this process: it is never returned, logged or put in arguments.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const VERSION = '0.1.0';
// CLICKUP_API_BASE exists for the tests; only loopback addresses are accepted.
const override = process.env.CLICKUP_API_BASE || '';
const BASE = /^http:\/\/127\.0\.0\.1:\d+$/.test(override) ? override : 'https://api.clickup.com';
const TIMEOUT_MS = 30_000;
const MAX_WAIT_MS = 65_000;

const INSTRUCTIONS = `Use these tools for all ClickUp work, in every project, instead of the ClickUp MCP connector (clickup_* tools from a "ClickUp" server), which has a 24-hour call limit. Use the connector only if the user asks for it, or for something the public API cannot do, and say so first.
Before the first call in a session, load the clickup-api skill for endpoints and rules.
Before clickup_write, get the user's approval for the exact change unless they already asked for that change.
Never ask the user to paste a token into the chat.`;

const SETUP = `No ClickUp token is set. Tell the user to:
1. Create one in ClickUp: Settings > Apps > API Token (https://app.clickup.com/settings/apps).
2. In Claude Code, run /plugin, open Installed > clickup-api > Configure options, and paste it there.
3. Run /reload-plugins.
They must not paste the token into the chat.`;

function getToken() {
  const env = (process.env.CLICKUP_API_TOKEN || '').trim();
  if (env && !env.startsWith('${')) return env;
  try {
    return readFileSync(join(homedir(), '.config', 'clickup', 'token'), 'utf8').trim();
  } catch {
    return '';
  }
}

const common = {
  path: {
    type: 'string',
    description: 'API path with version, without the host: /v2/user, /v2/task/abc123, /v3/workspaces/123/docs',
  },
  query: {
    type: 'object',
    description: 'Query parameters. Give arrays without brackets in the name: {"statuses": ["to do"]} is sent as statuses[]=to do',
  },
  fields: {
    type: 'array',
    items: { type: 'string' },
    description: 'Return only these dot paths, to keep the answer small. Arrays are walked: ["tasks.id","tasks.name","tasks.status.status","last_page"]',
  },
};

const TOOLS = [
  {
    name: 'clickup_get',
    description: 'Read from the ClickUp public API (GET). Uses the saved personal token.',
    inputSchema: { type: 'object', properties: common, required: ['path'], additionalProperties: false },
    annotations: { title: 'Read from ClickUp', readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'clickup_write',
    description: 'Create, change or delete something in ClickUp (POST, PUT, PATCH, DELETE). Needs the user\'s approval of the exact change first.',
    inputSchema: {
      type: 'object',
      properties: {
        method: { type: 'string', enum: ['POST', 'PUT', 'PATCH', 'DELETE'] },
        ...common,
        body: { description: 'JSON body: an object, or an array for the few endpoints that take one', type: ['object', 'array'] },
      },
      required: ['method', 'path'],
      additionalProperties: false,
    },
    annotations: { title: 'Change ClickUp', readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
];

function buildUrl(path, query) {
  if (typeof path !== 'string' || !/^\/v[23]\/[^\s\\#?]+$/.test(path)) {
    throw new Error('path must start with /v2/ or /v3/ and hold no spaces, "?" or "#". Put parameters in query.');
  }
  const url = new URL(BASE + path);
  if (url.origin !== new URL(BASE).origin || !/^\/v[23]\//.test(url.pathname)) throw new Error('path leaves the ClickUp API');
  url.pathname = '/api' + url.pathname;
  for (const [k, v] of Object.entries(query || {})) {
    if (v === undefined || v === null) continue;
    // custom_fields is one JSON string in ClickUp's API; other lists repeat as name[]
    if (Array.isArray(v) && k !== 'custom_fields') {
      const key = k.endsWith('[]') ? k : `${k}[]`;
      for (const item of v) url.searchParams.append(key, typeof item === 'object' ? JSON.stringify(item) : String(item));
    } else {
      url.searchParams.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
  }
  return url;
}

function pick(value, paths) {
  if (Array.isArray(value)) return value.map((v) => pick(v, paths));
  if (value === null || typeof value !== 'object') return value;
  const groups = new Map();
  for (const p of paths) {
    const [head, ...rest] = p.split('.');
    if (!groups.has(head)) groups.set(head, []);
    groups.get(head).push(rest.join('.'));
  }
  const out = {};
  for (const [head, rests] of groups) {
    if (!Object.hasOwn(value, head)) continue;
    out[head] = rests.includes('') ? value[head] : pick(value[head], rests);
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, { path, query, body, fields }) {
  const url = buildUrl(path, query);
  const token = getToken();
  if (!token) return { isError: true, text: SETUP };
  const hide = (s) => s.split(token).join('[token hidden]');

  for (let attempt = 0; ; attempt++) {
    let res, text;
    try {
      res = await fetch(url, {
        method,
        headers: { Authorization: token, Accept: 'application/json', ...(body !== undefined && { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      text = await res.text();
    } catch (e) {
      const why = e.name === 'TimeoutError' ? `no answer in ${TIMEOUT_MS / 1000} seconds` : e.cause?.code || e.message;
      const unsure = method === 'GET' ? '' : ' The change may still have happened: read the item back before trying again.';
      return { isError: true, text: hide(`Could not reach ClickUp: ${why}.${unsure}`) };
    }

    // A 429 means ClickUp did not process the request, so one retry is safe for writes too.
    if (res.status === 429 && attempt === 0) {
      const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
      const wait = reset > 0 ? Math.max(reset - Date.now(), 0) + 1000 : MAX_WAIT_MS - 5000;
      if (wait <= MAX_WAIT_MS) {
        await sleep(wait);
        continue;
      }
    }

    if (!res.ok) {
      const hint =
        res.status === 401 ? '\nClickUp refused the token, or it has no access to this workspace. A wrong or expired token is replaced in /plugin > Installed > clickup-api > Configure options.'
        : res.status === 429 ? '\nPer-minute limit reached. Wait a minute, then send fewer calls.'
        : '';
      return { isError: true, text: hide(`HTTP ${res.status} ${method} ${path}\n${text.slice(0, 2000)}${hint}`) };
    }
    if (!text) return { text: `OK (HTTP ${res.status}, empty answer)` };
    try {
      const data = JSON.parse(text);
      return { text: hide(JSON.stringify(fields?.length ? pick(data, fields) : data)) };
    } catch {
      return { text: hide(text) };
    }
  }
}

async function handle(msg) {
  switch (msg.method) {
    case 'initialize':
      return {
        protocolVersion: msg.params?.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'clickup-api', version: VERSION },
        instructions: INSTRUCTIONS,
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS };
    case 'tools/call': {
      const { name, arguments: args = {} } = msg.params || {};
      let out;
      try {
        if (name === 'clickup_get') out = await call('GET', { ...args, body: undefined });
        else if (name === 'clickup_write') {
          if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(args.method)) throw new Error('method must be POST, PUT, PATCH or DELETE');
          out = await call(args.method, args);
        } else throw new Error(`Unknown tool: ${name}`);
      } catch (e) {
        out = { isError: true, text: e.message };
      }
      return { content: [{ type: 'text', text: out.text }], ...(out.isError && { isError: true }) };
    }
    default:
      throw Object.assign(new Error(`Method not found: ${msg.method}`), { code: -32601 });
  }
}

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');

createInterface({ input: process.stdin }).on('line', async (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id === undefined || !msg.method) return; // notifications need no answer
  try {
    send({ id: msg.id, result: await handle(msg) });
  } catch (e) {
    send({ id: msg.id, error: { code: e.code || -32603, message: e.message } });
  }
});
