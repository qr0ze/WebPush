'use strict';
// Private synthetic state, recorded Web Push, and local synthetic WebSockets.
// No production file, endpoint, receiver or notification is used.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const { createForwarding, eventMetadata, LIMITS } = require('../forwarding');

const SERVER = path.join(__dirname, '..', 'server.js');
const token = () => crypto.randomBytes(32).toString('base64url');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const document = (over = {}) => ({ schema: 1, revision: 0, paused: false, rules: [], ...over });
const rule = (over = {}) => ({ id: crypto.randomBytes(16).toString('hex'), kind: 'category',
  category: 'usage', createdAt: '2026-10-07T12:00:00.000Z', ...over });
const eventInput = (over = {}) => ({ revision: 0, kind: 'event', source: 'sub-hub',
  eventType: 'claude.usage.reset.weekly.example', label: 'Claude · Example weekly reset', ...over });
const eventRule = (over = {}) => { const { revision, ...fields } = eventInput(over); return { ...fields,
  id: crypto.randomBytes(16).toString('hex'), createdAt: '2026-10-07T12:00:00.000Z' }; };
const example = (over = {}) => ({ title: 'sub-hub · tokenreset',
  body: '🔄 Claude week · Example usage window reset — cleared (was 84%)', category: 'usage', ...over });
function policy(initial) {
  let stored = initial;
  let fail = false;
  let writes = 0;
  const controller = createForwarding({ read: (_name, fallback) => stored === undefined ? fallback : structuredClone(stored),
    write: (name, value) => { assert.equal(name, 'forwarding.json'); if (fail) throw new Error('private fixture failure'); stored = structuredClone(value); writes++; } });
  return { controller, stored: () => stored, writes: () => writes, fail: () => { fail = true; } };
}

test('missing policy defaults to unchanged forwarding and snapshots cannot mutate it', () => {
  const p = policy();
  assert.deepEqual(p.controller.snapshot(), { revision: 0, paused: false, rules: [] });
  assert.deepEqual(p.controller.decide({ category: 'usage', title: 'Notice' }), { blocked: false });
  p.controller.snapshot().paused = true;
  assert.equal(p.controller.snapshot().paused, false);
  assert.equal(p.writes(), 0);
});

test('persistent event rules match source and stable type independently of title, category and label', () => {
  const p = policy();
  const result = p.controller.add(eventInput());
  assert.equal(result.status, 200);
  const entry = result.forwarding.rules[0];
  assert.equal(entry.eventType, 'claude.usage.reset.weekly.example');
  assert.match(entry.id, /^[a-f0-9]{32}$/);
  assert.deepEqual(p.controller.decide(example()), { blocked: true, reason: 'event', ruleId: entry.id });
  assert.equal(p.controller.decide({ source: 'sub-hub', eventType: entry.eventType, eventLabel: 'Renamed',
    title: 'Different title', category: 'other' }).blocked, true);
  for (const frame of [example({ body: '🔄 Claude week · all models usage window reset — cleared (was 62%)' }),
    example({ body: '🔄 Claude session · 5h usage window reset — cleared (was 27%)' }),
    example({ body: '🔄 Codex GPT-5.6 Sol / general subscription · 1w reset — quota restored' }),
    example({ source: 'another-producer', eventType: entry.eventType, eventLabel: entry.label })]) {
    assert.deepEqual(p.controller.decide(frame), { blocked: false });
  }
  const restarted = policy(p.stored());
  assert.deepEqual(restarted.controller.snapshot(), p.controller.snapshot());
  assert.equal(restarted.controller.decide(example()).blocked, true);
  assert.equal(p.controller.patch({ revision: 1, paused: true }).forwarding.revision, 2);
  assert.deepEqual(p.controller.decide({ title: 'Anything' }), { blocked: true, reason: 'paused' });
});

test('duplicate identity ignores cosmetic labels; stale revisions cannot lose updates', () => {
  const p = policy();
  const first = p.controller.add(eventInput());
  assert.deepEqual(p.controller.add(eventInput({ revision: 1, label: 'A new display label' })), first);
  assert.equal(p.writes(), 1);
  assert.equal(p.controller.patch({ revision: 1, paused: false }).forwarding.revision, 1);
  assert.equal(p.writes(), 1);
  assert.equal(p.controller.patch({ revision: 0, paused: true }).status, 409);
  assert.equal(p.controller.add(eventInput({ eventType: 'claude.usage.reset.session' })).status, 409);
  assert.equal(p.controller.remove(first.forwarding.rules[0].id, { revision: 0 }).status, 409);
  assert.equal(p.controller.remove(first.forwarding.rules[0].id, { revision: 1 }).forwarding.revision, 2);
  assert.equal(p.controller.snapshot().rules.length, 0);
});

test('legacy inference is exact, conservative and never overrides explicit producer identity', () => {
  assert.equal(eventMetadata(example()).eventType, 'claude.usage.reset.weekly.example');
  assert.equal(eventMetadata(example({ title: '⏰ UNCONFIRMED — sub-hub · tokenreset' })).eventType, 'claude.usage.reset.weekly.example');
  for (const input of [example({ title: 'tokenreset' }), example({ body: 'Example usage window reset' }),
    example({ body: example().body + ' extra' }), example({ sanitized: true }), example({ source: 'sub-hub' }),
    example({ body: example().body.replace('Example', 'Unknown model') })]) assert.equal(eventMetadata(input), null);
  assert.equal(eventMetadata(example({ source: 'sub-hub', eventType: 'claude.usage.reset.weekly.all',
    eventLabel: 'Producer knows best' })).eventType, 'claude.usage.reset.weekly.all');
});

test('malformed or ambiguous retained policy never silently unmutes', () => {
  const duplicate = rule();
  for (const state of [null, [], {}, document({ schema: 2 }), document({ paused: 'yes' }), document({ revision: -1 }),
    document({ revision: Number.MAX_SAFE_INTEGER + 1 }), document({ extra: true }), document({ rules: [rule({ category: null })] }),
    document({ rules: [rule({ category: ' Usage ' })] }), document({ rules: [rule({ id: [duplicate.id] })] }),
    document({ rules: [rule({ kind: 'title' })] }), document({ rules: [rule({ title: 'ignored' })] }),
    document({ rules: [rule({ createdAt: 'invalid' })] }), document({ rules: [duplicate, duplicate] }),
    document({ rules: [duplicate, { ...duplicate, id: crypto.randomBytes(16).toString('hex') }] }),
    document({ rules: Array.from({ length: LIMITS.rules + 1 }, (_, i) => rule({ category: String(i) })) })]) {
    assert.throws(() => policy(state), /forwarding.json is invalid/);
  }
});

test('policy API text, shapes, limits and failed persistence preserve management state', () => {
  const p = policy();
  for (const input of [null, [], {}, { revision: '0', paused: true }, { revision: 0, paused: 'true' },
    { revision: 0, paused: true, token: 'private' }]) assert.equal(p.controller.patch(input).status, 400);
  for (const over of [{ source: '' }, { source: 'a'.repeat(33) }, { source: 'Sub-hub' }, { source: '1source' },
    { eventType: 'a'.repeat(97) }, { eventType: 'type/with/slash' }, { eventType: '' }, { eventType: null },
    { kind: 'category', category: 'usage' }, { kind: 'title', title: 'Notice', category: 'usage' },
    { label: '' }, { label: ' ' }, { label: '\uD800' }, { label: 'a\u202eb' },
    { label: '\u0080hidden' }, { label: '😀'.repeat(61) }, { label: 'line\nbreak' }]) {
    assert.equal(p.controller.add(eventInput(over)).status, 400);
  }
  assert.equal(p.writes(), 0);
  p.fail();
  assert.throws(() => p.controller.patch({ revision: 0, paused: true }));
  assert.deepEqual(p.controller.snapshot(), { revision: 0, paused: false, rules: [] });
  const full = policy(document({ rules: Array.from({ length: LIMITS.rules }, (_, i) => eventRule({ eventType: 'type.' + i })) }));
  assert.equal(full.controller.add(eventInput({ eventType: 'extra' })).status, 409);
  assert.equal(full.controller.add(eventInput({ eventType: 'type.0' })).status, 200);
  const emoji = policy();
  assert.equal(emoji.controller.add(eventInput({ label: 'Build done 👩‍💻' })).status, 200);
  assert.equal(emoji.controller.decide(example()).blocked, true);
});

async function running(t, { initialPolicy, initialMessages = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webpush-forwarding-'));
  const sender = token(), admin = token(), receiver = token();
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ sendToken: sender, dashboardToken: admin }), { mode: 0o600 });
  fs.writeFileSync(path.join(root, 'subscriptions.json'), JSON.stringify([{ endpoint: 'https://web.push.apple.com/private-never-sent', keys: {} }]), { mode: 0o600 });
  fs.writeFileSync(path.join(root, 'native-receivers.json'), JSON.stringify({ schema: 1, receivers: [{ id: crypto.randomBytes(8).toString('hex'),
    token_sha256: crypto.createHash('sha256').update(receiver).digest('hex'), enabled: true }] }), { mode: 0o600 });
  fs.writeFileSync(path.join(root, 'messages.json'), JSON.stringify(initialMessages), { mode: 0o600 });
  if (initialPolicy !== undefined) fs.writeFileSync(path.join(root, 'forwarding.json'), typeof initialPolicy === 'string' ? initialPolicy : JSON.stringify(initialPolicy), { mode: 0o600 });
  const record = path.join(root, 'calls.jsonl');
  fs.writeFileSync(record, '');
  const preload = path.join(root, 'preload.cjs');
  fs.writeFileSync(preload, `
const fs=require('node:fs'),http=require('node:http'),Module=require('node:module');
const listen=http.Server.prototype.listen;
http.Server.prototype.listen=function(port,host,callback){const self=this;return listen.call(this,port,'127.0.0.1',function(){process.stdout.write('SCRATCH_PORT='+self.address().port+'\\n');callback();});};
const real=require(${JSON.stringify(require.resolve('web-push'))}),stub={...real};
stub.sendNotification=async(sub,frame)=>{fs.appendFileSync(process.env.FORWARDING_RECORD,frame+'\\n');return{statusCode:201};};
const load=Module._load;Module._load=function(name){return name==='web-push'?stub:load.apply(this,arguments);};
`);
  let child, exited, output = '', base;
  async function start() {
    output = ''; base = null;
    child = spawn(process.execPath, ['--require', preload, SERVER], { env: { ...process.env, PORT: '0', DATA_DIR: root,
      SEND_TOKEN: sender, FORWARDING_RECORD: record, WEBPUSH_DELIVERY_MODE: 'live' }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (bytes) => { output += bytes; });
    child.stderr.on('data', (bytes) => { output += bytes; });
    exited = once(child, 'exit');
    for (let i = 0; i < 200 && !output.includes('SCRATCH_PORT=') && child.exitCode === null; i++) await sleep(10);
    const port = /SCRATCH_PORT=(\d+)/.exec(output)?.[1];
    if (port) base = `http://127.0.0.1:${port}`;
  }
  async function stop() { if (child.exitCode === null) child.kill('SIGTERM'); await exited; }
  t.after(async () => { await stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await start();
  async function request(route, { method = 'GET', body, headers = {} } = {}) {
    const response = await fetch(base + route, { method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(4000) });
    return { status: response.status, headers: response.headers, body: await response.json() };
  }
  return { root, sender, admin, receiver, get base() { return base; }, get child() { return child; }, output: () => output,
    calls: () => fs.readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)),
    request, adminRequest: (route, options = {}) => request(route, { ...options, headers: { ...options.headers, 'X-Dashboard-Token': admin } }),
    send: (body) => request('/send', { method: 'POST', body, headers: { 'X-Token': sender } }),
    restart: async () => { await stop(); await start(); },
    socket: () => {
      const frames = [];
      const ws = new WebSocket(base.replace('http:', 'ws:') + '/api/native/stream', ['croze-push.v1'], { headers: { Authorization: 'Bearer ' + receiver } });
      ws.on('message', (bytes) => frames.push(JSON.parse(bytes.toString())));
      ws.on('error', () => {});
      t.after(() => ws.terminate());
      return { ws, frames, caughtUp: async () => {
        for (let i = 0; i < 200 && !frames.some((f) => f.type === 'caught-up'); i++) await sleep(10);
        assert.ok(frames.some((f) => f.type === 'caught-up'));
        return frames;
      } };
    },
  };
}

test('forwarding routes require exactly the independent dashboard header and optimistic revision', async (t) => {
  const s = await running(t);
  for (const [route, method, body] of [['/api/forwarding', 'PATCH', { revision: 0, paused: true }],
    ['/api/forwarding/rules', 'POST', { revision: 0, kind: 'category', category: 'usage' }],
    ['/api/forwarding/rules/' + 'a'.repeat(32), 'DELETE', { revision: 0 }]]) {
    for (const headers of [{}, { 'X-Token': s.sender }, { 'X-Dashboard-Token': s.sender }, { 'X-Dashboard-Token': s.receiver }]) {
      const result = await s.request(route, { method, body, headers });
      assert.equal(result.status, 401);
      assert.equal(result.headers.get('cache-control'), 'no-store');
    }
  }
  const duplicate = await new Promise((resolve, reject) => {
    const request = http.request(s.base + '/api/forwarding', { method: 'PATCH', headers: ['Host', new URL(s.base).host,
      'X-Dashboard-Token', s.admin, 'X-Dashboard-Token', s.admin, 'Content-Type', 'application/json'] }, (response) => {
      response.resume(); response.on('end', () => resolve(response.statusCode));
    });
    request.on('error', reject); request.end(JSON.stringify({ revision: 0, paused: true }));
  });
  assert.equal(duplicate, 401);
  const paused = await s.adminRequest('/api/forwarding', { method: 'PATCH', body: { revision: 0, paused: true } });
  assert.deepEqual(paused.body, { ok: true, forwarding: { revision: 1, paused: true, rules: [] } });
  assert.equal((await s.adminRequest('/api/forwarding', { method: 'PATCH', body: { revision: 0, paused: false } })).status, 409);
  assert.equal((await s.adminRequest('/api/dashboard')).body.forwarding.paused, true);
  assert.equal(fs.statSync(path.join(s.root, 'forwarding.json')).mode & 0o777, 0o600);
  assert.equal((await s.request('/send', { method: 'POST', body: {}, headers: { 'X-Token': s.admin } })).status, 401);
});

test('muted arrivals stay in history, bypass both lanes, and remain ineligible after unmute and restart', async (t) => {
  const s = await running(t);
  const live = s.socket(); await live.caughtUp();
  const first = await s.send({ title: 'Before pause', category: 'usage' });
  assert.equal(first.body.delivered, 1);
  await sleep(20);
  assert.ok(live.frames.some((f) => f.id === first.body.id));
  await s.adminRequest('/api/forwarding', { method: 'PATCH', body: { revision: 0, paused: true } });
  const muted = await s.send({ title: 'During pause', category: 'usage' });
  assert.deepEqual({ delivered: muted.body.delivered, total: muted.body.total, blocked: muted.body.blocked }, { delivered: 0, total: 0, blocked: true });
  const selftest = await s.adminRequest('/api/selftest', { method: 'POST' });
  assert.equal(selftest.body.blocked, true);
  await sleep(30);
  assert.equal(s.calls().length, 1);
  assert.equal(live.frames.filter((f) => f.type === undefined).length, 1);
  const dashboard = (await s.adminRequest('/api/dashboard')).body;
  const row = dashboard.messages.find((entry) => entry.id === muted.body.id);
  assert.equal(row.title, 'During pause');
  assert.equal(row.silent, true); assert.equal(row.forwardingBlocked, true); assert.equal(row.forwardingReason, 'paused');
  assert.equal(row.delivered, 0); assert.equal(row.total, 0); assert.equal(row.pending, undefined);
  const mutedConnect = s.socket();
  assert.equal((await mutedConnect.caughtUp()).filter((f) => f.type === undefined).length, 0);
  assert.equal(mutedConnect.frames.some((f) => f.type === 'gap'), false);
  live.ws.terminate(); mutedConnect.ws.terminate();
  await s.adminRequest('/api/forwarding', { method: 'PATCH', body: { revision: 1, paused: false } });
  await s.restart();
  const resumed = s.socket();
  const replay = await resumed.caughtUp();
  assert.deepEqual(replay.filter((f) => f.type === undefined).map((f) => f.id), [first.body.id]);
  assert.equal(replay.at(-1).cursor, first.body.id);
  const after = await s.send({ title: 'After pause', category: 'usage' });
  assert.equal(after.body.delivered, 1);
  await sleep(20);
  assert.ok(resumed.frames.some((f) => f.id === after.body.id));
  assert.equal(s.calls().length, 2);
});

test('Example event rule isolates shared-title arrivals and retained replay without rewriting outcomes', async (t) => {
  const s = await running(t);
  const old = await s.send(example());
  const added = await s.adminRequest('/api/forwarding/rules', { method: 'POST', body: eventInput() });
  const matched = await s.send(example({ source: 'sub-hub', eventType: 'claude.usage.reset.weekly.example',
    eventLabel: 'Example quota restored', body: 'New wording with the same stable producer identity' }));
  assert.equal(matched.body.blocked, true);
  const all = await s.send(example({ body: '🔄 Claude week · all models usage window reset — cleared (was 62%)' }));
  const session = await s.send(example({ body: '🔄 Claude session · 5h usage window reset — cleared (was 27%)' }));
  const explicitWins = await s.send(example({ source: 'sub-hub', eventType: 'claude.usage.reset.weekly.all', eventLabel: 'All models' }));
  const client = s.socket();
  const replay = (await client.caughtUp()).filter((f) => f.type === undefined);
  const expected = [all.body.id, session.body.id, explicitWins.body.id];
  assert.deepEqual(replay.map((f) => f.id), expected);
  const data = (await s.adminRequest('/api/dashboard')).body;
  const blockedRow = data.messages.find((entry) => entry.id === matched.body.id);
  assert.equal(blockedRow.forwardingReason, 'event');
  assert.equal(blockedRow.forwardingRuleId, added.body.forwarding.rules[0].id);
  const previous = data.messages.find((entry) => entry.id === old.body.id);
  assert.equal(previous.delivered, 1); assert.equal(previous.silent, undefined); assert.equal(previous.forwardingBlocked, undefined);
  assert.equal(previous.eventType, 'claude.usage.reset.weekly.example');
  const duplicate = await s.adminRequest('/api/forwarding/rules', { method: 'POST', body: eventInput({ revision: 1 }) });
  assert.equal(duplicate.body.forwarding.revision, 1);
  const removed = await s.adminRequest('/api/forwarding/rules/' + added.body.forwarding.rules[0].id, { method: 'DELETE', body: { revision: 1 } });
  assert.equal(removed.body.forwarding.revision, 2);
  const after = s.socket();
  assert.deepEqual((await after.caughtUp()).filter((f) => f.type === undefined).map((f) => f.id), [old.body.id, ...expected]);
  assert.equal(s.calls().length, 4);
});

test('older broad/title rules remain removable and enforced; new broad rules are refused', async (t) => {
  const broad = rule(), titled = rule({ kind: 'title', category: 'other', title: 'Crozen Push' });
  const s = await running(t, { initialPolicy: document({ rules: [broad, titled] }) });
  for (const body of [{ revision: 0, kind: 'category', category: 'usage' },
    { revision: 0, kind: 'title', category: 'other', title: 'Another' }]) {
    assert.equal((await s.adminRequest('/api/forwarding/rules', { method: 'POST', body })).status, 400);
  }
  const category = await s.send({ title: 'Any usage title', category: 'usage' });
  assert.equal(category.body.blocked, true);
  assert.equal((await s.adminRequest('/api/selftest', { method: 'POST' })).body.blocked, true);
  const silent = await s.send({ title: 'Outcome', category: 'other', silent: true });
  assert.equal(silent.body.blocked, undefined);
  const rows = (await s.adminRequest('/api/dashboard')).body.messages;
  const producer = rows.find((row) => row.id === silent.body.id);
  assert.equal(producer.silent, true); assert.equal(producer.forwardingBlocked, undefined);
  assert.equal(rows.find((row) => row.id === category.body.id).forwardingRuleId, broad.id);
  assert.equal((await s.adminRequest('/api/forwarding/rules/' + broad.id, { method: 'DELETE', body: { revision: 0 } })).status, 200);
  await s.adminRequest('/api/forwarding', { method: 'PATCH', body: { revision: 1, paused: true } });
  const silentWhilePaused = await s.send({ title: 'Producer outcome while muted', category: 'usage', silent: true });
  assert.equal(silentWhilePaused.body.blocked, undefined);
  assert.equal(s.calls().length, 0);
});

test('event metadata is bounded, retained for management and absent from both transport envelopes', async (t) => {
  const s = await running(t);
  const live = s.socket(); await live.caughtUp();
  const valid = { source: 'sub-hub', eventType: 'claude.usage.reset.weekly.example', eventLabel: 'Claude · Example weekly reset' };
  for (const fields of [{ source: 'sub-hub' }, { ...valid, eventType: 'UPPER' }, { ...valid, source: 'x'.repeat(33) },
    { ...valid, eventLabel: 'bad\nlabel' }, { ...valid, eventLabel: 'x'.repeat(121) }, { ...valid, eventLabel: '\uD800' }]) {
    assert.equal((await s.send({ title: 'Invalid metadata', ...fields })).status, 400);
  }
  assert.equal(s.calls().length, 0);
  const sent = await s.send({ title: 'New structured event', ...valid });
  assert.equal(sent.status, 200);
  await sleep(30);
  const nativeFrame = live.frames.find((f) => f.id === sent.body.id);
  assert.ok(nativeFrame);
  for (const frame of [s.calls()[0], nativeFrame]) {
    for (const key of Object.keys(valid)) assert.equal(Object.hasOwn(frame, key), false);
  }
  const row = (await s.adminRequest('/api/dashboard')).body.messages.find((m) => m.id === sent.body.id);
  for (const [key, value] of Object.entries(valid)) assert.equal(row[key], value);
});

test('corrupt retained forwarding state prevents startup without exposing its bytes', async (t) => {
  const s = await running(t, { initialPolicy: '{private-corrupt-policy-token' });
  assert.equal(s.base, null);
  assert.equal(s.child.exitCode, 1);
  assert.match(s.output(), /forwarding.json/);
  assert.equal(s.output().includes('private-corrupt-policy-token'), false);
  assert.equal(fs.readFileSync(path.join(s.root, 'forwarding.json'), 'utf8'), '{private-corrupt-policy-token');
});
