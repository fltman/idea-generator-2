import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { ChatGPT } from '../server/chatgpt.ts';
import { fileStore } from '../server/chatgpt-store.ts';
import { createHandler } from '../server/app.ts';
import { openDb } from '../server/db.ts';
import { createEngine } from '../server/engine.ts';
import { createAutopilot } from '../server/autopilot.ts';
import { DEFAULT_APP_SETTINGS, makeChat, usesUsdBudget, PROVIDERS, type AppSettings } from '../server/providers.ts';
import { PROVIDER_IDS } from '../public/js/settings.js';

function lockChild(directory: string) {
  const child = fork(join(import.meta.dirname, 'fixtures/chatgpt-lock-child.ts'), [directory], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  return { child, ready: once(child, 'message').then(([message]) => message) };
}
async function stop(child: ChildProcess, crash = false) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  if (!child.connected && !crash) { await exited; return; }
  if (crash) child.kill('SIGKILL'); else child.send('close');
  await exited;
}

test('credential store is lazy, a failed open is retryable, and unused close never opens it', () => {
  let opens = 0, closes = 0, unavailable = true;
  const app = new ChatGPT(() => {
    opens++; if (unavailable) throw new Error('test store unavailable');
    return { load: () => ({ hostId: 'mock-host', accounts: [] }), save() {}, close() { closes++; } };
  });
  assert.equal(opens, 0); assert.throws(() => app.status(), /unavailable/);
  unavailable = false; assert.deepEqual(app.status().accounts, []); app.status();
  assert.equal(opens, 2); app.close(); assert.equal(closes, 1);
  const unused = new ChatGPT(() => { throw new Error('must not open'); }); unused.close();
});

test('actual server starts with an unavailable ChatGPT store without opening it', { timeout: 10000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ideagen-review-startup-'));
  const credentials = join(directory, 'mock-store'); mkdirSync(credentials, { mode: 0o700 });
  writeFileSync(join(credentials, 'lock'), String(process.pid), { mode: 0o600 });
  const child = fork(join(import.meta.dirname, '../server/index.ts'), [], {
    stdio: ['ignore', 'pipe', 'ignore', 'ipc'], execArgv: [],
    env: { PATH: process.env.PATH, HOST: '127.0.0.1', PORT: '0', DB_FILE: join(directory, 'test.db'), IDEAGEN_CHATGPT_DIR: credentials },
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Server startup timed out')), 5000);
      child.once('exit', () => { clearTimeout(timeout); reject(new Error('Server exited before ready')); });
      child.once('error', e => { clearTimeout(timeout); reject(e); });
      child.stdout!.once('data', data => { clearTimeout(timeout); assert.match(String(data), /Idégeneratorn: http/); resolve(); });
    });
    assert.equal(existsSync(join(credentials, 'lock.sqlite')), false);
    assert.equal(existsSync(join(credentials, 'credentials.json')), false);
    assert.equal(readFileSync(join(credentials, 'lock'), 'utf8'), String(process.pid));
  } finally {
    if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited; }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('crashed SQLite lock recovers, while a live holder and simultaneous contenders remain exclusive', { timeout: 10000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ideagen-review-lock-'));
  const children: ChildProcess[] = [];
  try {
    const first = lockChild(directory); children.push(first.child); assert.equal(await first.ready, 'locked');
    assert.throws(() => fileStore(directory), /locked/);
    await stop(first.child, true); assert.ok(existsSync(join(directory, 'lock.sqlite')));
    const a = lockChild(directory), b = lockChild(directory); children.push(a.child, b.child);
    const results = await Promise.all([a.ready, b.ready]); assert.deepEqual([...results].sort(), ['busy', 'locked']);
    const holder = results[0] === 'locked' ? a.child : b.child;
    assert.throws(() => fileStore(directory), /locked/);
    await stop(holder); assert.equal(existsSync(join(directory, 'lock')), false);
    const reopened = fileStore(directory); reopened.close(); reopened.close();
  } finally { for (const child of children) await stop(child, true); rmSync(directory, { recursive: true, force: true }); }
});

test('unrelated PID markers cannot prevent SQLite-guarded credential storage reopening', () => {
  const directory = mkdtempSync(join(tmpdir(), 'ideagen-review-legacy-'));
  try {
    for (const owner of [String(process.pid), '1', 'incomplete-pid']) {
      writeFileSync(join(directory, 'lock'), owner, { mode: 0o600 });
      const s = fileStore(directory); s.save(s.load());
      assert.throws(() => fileStore(directory), /locked/);
      s.close();
      assert.equal(readFileSync(join(directory, 'lock'), 'utf8'), owner);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

async function fixture(enabled = true) {
  const repo = openDb(':memory:'); let settings: AppSettings = structuredClone(DEFAULT_APP_SETTINGS);
  let opens = 0, calls = 0, limit = false;
  const chatgpt = new ChatGPT(() => {
    opens++;
    return { load: () => ({ hostId: 'mock-host', active: 'mock', accounts: [{ id: 'mock', clientId: 'oaiapp_mock', subject: 'mock', email: 'mock@example.test', accessToken: 'MOCK-only', expiresAt: Date.now() + 3600000, scopes: ['resource.invoke', 'chatgpt.tokens.use.direct'] }] }), save() {}, close() {} };
  }, { fetcher: (async (url, options) => {
    calls++;
    if (String(url).endsWith('/models')) return Response.json({ models: [{ slug: 'mock', display_name: 'Mock', visibility: 'list' }] });
    const request = JSON.parse(String(options?.body)); assert.equal(request.model, 'mock');
    const value = request.text.format.name === 'judgement' ? { originality: 1, feasibility: 1, impact: 1, reason: 'mock', keywords: [] } : { ideas: [{ title: 'Mock idea', pitch: 'Only test data' }] };
    const events = limit ? [{ type: 'error', code: 'subscription_sharing_usage_limit_exceeded' }] : [{ type: 'response.output_text.delta', delta: JSON.stringify(value) }, { type: 'response.completed', response: { status: 'completed' } }];
    return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''), { headers: { 'Content-Type': 'text/event-stream' } });
  }) as typeof fetch });
  const runtime = { get: () => settings, set: (s: AppSettings) => { settings = s; }, received: () => true };
  const provider = makeChat(runtime.get, enabled ? chatgpt : undefined);
  const engine = createEngine({ repo, chat: r => r.model.startsWith('chatgpt:') ? provider(r) : Promise.resolve({ value: { originality: 1, feasibility: 1, impact: 1, reason: 'mock', keywords: [] }, costUsd: 0 }), settings: runtime.get });
  const autopilot = createAutopilot({ repo, engine, settings: runtime.get });
  const handler = createHandler({ repo, engine, autopilot, runtime, chatgpt: enabled ? chatgpt : undefined, allowedHosts: ['lan.example'], publicDir: join(import.meta.dirname, '..', 'public') });
  // Mock peer addresses to exercise LAN vs loopback policy without external traffic.
  const server = createServer((req, res) => { Object.defineProperty(req.socket, 'remoteAddress', { value: req.headers['x-fixture-peer'] ?? '127.0.0.1', configurable: true }); void handler(req, res); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as any).port;
  const request = (method: string, path: string, body: any = {}, headers: Record<string, string | undefined> = {}) => new Promise<{ status: number; body: any }>((resolve, reject) => {
    const all: Record<string, string | undefined> = { Host: `127.0.0.1:${port}`, ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }), ...headers };
    const req = httpRequest({ hostname: '127.0.0.1', port, path, method, headers: Object.fromEntries(Object.entries(all).filter(([,v]) => v !== undefined)), agent: false }, res => {
      let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk; }); res.on('end', () => { let data; try { data = JSON.parse(text); } catch { data = text; } resolve({ status: res.statusCode!, body: data }); });
    }); req.on('error', reject); req.end(method === 'GET' || body === null ? undefined : JSON.stringify(body));
  });
  return { repo, engine, autopilot, chatgpt, runtime, request, port, opens: () => opens, calls: () => calls, limit: () => { limit = true; }, close: async () => { await engine.idle(); chatgpt.close(); await new Promise<void>(r => server.close(() => r())); repo.close(); } };
}

test('configured LAN ordinary routes work without opening ChatGPT; credential routes and scheduling changes require loopback', async () => {
  const f = await fixture(); const lan = { Host: `lan.example:${f.port}`, Origin: `http://lan.example:${f.port}`, 'x-fixture-peer': '192.0.2.10' };
  try {
    assert.equal((await f.request('GET', '/', {}, lan)).status, 200);
    assert.equal((await f.request('POST', '/api/boards', { title: 'LAN board' }, lan)).status, 200);
    assert.equal((await f.request('GET', '/api/providers', {}, lan)).status, 200);
    assert.equal(f.opens(), 0);
    for (const [method, path] of [['GET','/api/chatgpt/status'],['POST','/api/chatgpt/start'],['GET','/auth/chatgpt/done'],['GET','/auth/callback'],['POST','/api/providers/chatgpt/models']]) assert.equal((await f.request(method, path, {}, lan)).status, 403);
    const models = { models: { expand: 'chatgpt:mock' } };
    assert.equal((await f.request('PUT', '/api/runtime-settings', models, lan)).status, 403);
    assert.equal((await f.request('PATCH', '/api/boards/1', { config: models }, lan)).status, 403);
    assert.equal(f.opens(), 0); assert.equal(f.calls(), 0);
    assert.equal((await f.request('PUT', '/api/runtime-settings', models)).status, 200);
    // Ordinary writes can enqueue a ChatGPT judge or affect a running autopilot.
    assert.equal((await f.request('POST', '/api/boards/1/seed', { text: 'mock seed' }, lan)).status, 403);
    assert.equal((await f.request('PUT', '/api/runtime-settings', {}, lan)).status, 403);
    assert.equal((await f.request('GET', '/api/boards', {}, lan)).status, 200);
    assert.equal((await f.request('POST', '/api/providers/chatgpt/models')).status, 200);
    assert.equal(f.calls(), 1); assert.equal(f.opens(), 1);
  } finally { await f.close(); }
});

test('authorized JSON routes report 415 for missing/wrong MIME; foreign Origin still reports 403 first', async () => {
  const f = await fixture();
  try {
    for (const type of [undefined, 'text/plain', 'application/jsonp']) {
      for (const path of ['/api/boards','/api/chatgpt/start']) {
        const result = await f.request('POST', path, {}, { 'Content-Type': type });
        assert.equal(result.status, 415); assert.equal(result.body.code, 'unsupported_media_type');
        assert.equal((await f.request('POST', path, {}, { 'Content-Type': type, Origin: 'https://foreign.example' })).status, 403);
      }
    }
    assert.equal((await f.request('POST','/api/boards',{}, {'Content-Type':'Application/JSON; charset=utf-8'})).status,200);
    assert.equal(f.opens(), 0);
  } finally { await f.close(); }
});

test('exhausted USD cap blocks metered calls but permits mocked eligible ChatGPT and preserves plan-limit pause', async () => {
  const f = await fixture();
  try {
    const b = f.repo.createBoard({ title: 'Budget mock', config: { autoProjectOnGold: false } });
    const seeded = await f.engine.seed(b.id, { text: 'Tiny seed' }); await f.engine.idle();
    f.repo.addSpend(b.id, 10); f.runtime.set({ ...f.runtime.get(), maxUsdPerDay: 1 });
    await assert.rejects(f.engine.expand(seeded.idea.id), { code: 'global_budget' }); assert.equal(f.calls(), 0);
    f.repo.updateBoard(b.id, { config: { models: { expand: 'chatgpt:mock', judge: 'chatgpt:mock' } } });
    assert.equal((await f.engine.expand(seeded.idea.id)).ideas.length, 1); await f.engine.idle();
    assert.ok(f.calls() > 0); assert.equal(f.repo.spentOn(null), 10);
    f.limit(); await assert.rejects(f.engine.expand(seeded.idea.id), { code: 'subscription_sharing_usage_limit_exceeded' });
    const calls = f.calls(); await assert.rejects(f.engine.expand(seeded.idea.id), { code: 'subscription_sharing_usage_limit_exceeded' }); assert.equal(f.calls(), calls);
  } finally { await f.close(); }
});

test('ChatGPT-only autopilot bypasses dollar caps while mixed paid roles retain them', async () => {
  const f = await fixture();
  try {
    const b = f.repo.createBoard({ title: 'Auto mock', config: { mode: 'auto', autopilotSeconds: 0, autoProjectOnGold: false,
      rate: { usdPerDay: 1, stepsPerHour: 10 }, models: { expand: 'chatgpt:mock', combine: 'chatgpt:mock', judge: 'chatgpt:mock' } } });
    await f.engine.seed(b.id, { text: 'Tiny seed' }); await f.engine.idle();
    f.repo.addSpend(b.id, 10); f.runtime.set({ ...f.runtime.get(), maxUsdPerDay: 1 });
    const before = f.calls(); await f.autopilot.tick(); await new Promise(r => setImmediate(r)); await f.engine.idle();
    assert.ok(f.calls() > before); assert.notEqual(f.autopilot.status(b.id).state, 'global_budget'); assert.equal(f.repo.spentOn(null), 10);
    f.repo.updateBoard(b.id, { config: { models: { combine: 'openrouter:mock' } } });
    const after = f.calls(); await f.autopilot.tick(); await new Promise(r => setImmediate(r));
    assert.equal(f.autopilot.status(b.id).state, 'global_budget'); assert.equal(f.calls(), after);
  } finally { await f.close(); }
});

test('LAN writes and model recovery work when OAuth is disabled, even with configured ChatGPT roles', async () => {
  const f = await fixture(false);
  const lan = { Host: `lan.example:${f.port}`, Origin: `http://lan.example:${f.port}`, 'x-fixture-peer': '192.0.2.10' };
  const models = { models: { expand: 'chatgpt:mock' } };
  try {
    assert.equal((await f.request('PUT', '/api/runtime-settings', models)).status, 200);
    const board = await f.request('POST', '/api/boards', { title: 'LAN board', config: models }, lan);
    assert.equal(board.status, 200);
    assert.equal((await f.request('PUT', '/api/runtime-settings', { models: { expand: 'ollama:mock' } }, lan)).status, 200);
    assert.equal((await f.request('PATCH', '/api/boards/1', { config: { models: { expand: 'ollama:mock' } } }, lan)).status, 200);
    for (const [method, path] of [['GET','/api/chatgpt/status'],['POST','/api/chatgpt/start'],['POST','/api/providers/chatgpt/models']]) {
      assert.equal((await f.request(method, path, {}, lan)).status, 403);
    }
    assert.equal((await f.request('POST', '/api/boards', {}, { ...lan, Origin: 'https://foreign.example' })).status, 403);
    assert.equal(f.opens(), 0); assert.equal(f.calls(), 0);
  } finally { await f.close(); }
});

test('bodyless POST works without Content-Type, but Origin and nonempty MIME checks remain', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.request('POST', '/api/boards', null, { 'Content-Type': undefined })).status, 200);
    assert.equal((await f.request('POST', '/api/chatgpt/welcome', null, { 'Content-Type': undefined })).status, 200);
    assert.equal((await f.request('POST', '/api/boards', null, { 'Content-Type': undefined, Origin: 'https://foreign.example' })).status, 403);
    assert.equal((await f.request('POST', '/api/boards', {}, { 'Content-Type': undefined })).status, 415);
  } finally { await f.close(); }
});

test('both account-based providers remain available and only ChatGPT bypasses dollar caps', () => {
  assert.deepEqual([...PROVIDER_IDS].sort(), Object.keys(PROVIDERS).sort());
  assert.equal(usesUsdBudget('chatgpt:mock'), false);
  assert.equal(usesUsdBudget('claude-code:sonnet'), true);
});
