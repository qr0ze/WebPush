'use strict';
// Real server, disposable state and a recording Web Push implementation. The
// harness never uses production data or connects to a real provider/device.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const { destinationId } = require('../destinations');
const SERVER = path.join(__dirname, '..', 'server.js');
const token = () => crypto.randomBytes(32).toString('base64url');

function subscription(suffix) {
  const key = crypto.createECDH('prime256v1');
  key.generateKeys();
  return { endpoint: `https://web.push.apple.com/${suffix}`, expirationTime: null,
    keys: { p256dh: key.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
}

async function running(t, { corrupt = false, seeded = [], nativeEnabled = true, deliveryMode = 'live', extraReceiver = false, controlledClock = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webpush-dashboard-'));
  const sendToken = token();
  const dashboardToken = token();
  const receiveToken = token();
  const nativeId = crypto.randomBytes(8).toString('hex');
  const adminReceiverId = crypto.randomBytes(8).toString('hex');
  const otherReceiveToken = token();
  const otherNativeId = crypto.randomBytes(8).toString('hex');
  const config = { sendToken, dashboardToken, preserve: 'existing setting' };
  const vapid = require('web-push').generateVAPIDKeys();
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config), { mode: 0o644 });
  fs.writeFileSync(path.join(root, 'vapid.json'), JSON.stringify(vapid), { mode: 0o644 });
  fs.writeFileSync(path.join(root, 'subscriptions.json'), JSON.stringify(seeded), { mode: 0o644 });
  const receiverState = { schema: 1, receivers: [
    { id: nativeId, token_sha256: crypto.createHash('sha256').update(receiveToken).digest('hex'), enabled: nativeEnabled },
    // Even an incorrectly enrolled dashboard credential cannot become a receiver.
    { id: adminReceiverId, token_sha256: crypto.createHash('sha256').update(dashboardToken).digest('hex'), enabled: nativeEnabled },
    ...(extraReceiver ? [{ id: otherNativeId, token_sha256: crypto.createHash('sha256').update(otherReceiveToken).digest('hex'), enabled: true }] : []),
  ] };
  fs.writeFileSync(path.join(root, 'native-receivers.json'), JSON.stringify(receiverState), { mode: 0o600 });
  if (corrupt) fs.writeFileSync(path.join(root, 'destinations.json'), '{bad-private-metadata', { mode: 0o600 });
  const sentPath = path.join(root, 'sent.jsonl');
  fs.writeFileSync(sentPath, '');
  const preload = path.join(root, 'preload.cjs');
  const clockPath = path.join(root, 'test-clock-offset');
  fs.writeFileSync(clockPath, '0');
  fs.writeFileSync(preload, `
const fs = require('node:fs');
const http = require('node:http');
const Module = require('node:module');
process.umask(0);
if (process.env.WEBPUSH_TEST_CLOCK) {
  const now = Date.now;
  Date.now = () => now() + Number(fs.readFileSync(process.env.WEBPUSH_TEST_CLOCK, 'utf8'));
}
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function(port, host, callback) {
  const self = this;
  return listen.call(this, port, '127.0.0.1', function() {
    process.stdout.write('SCRATCH_PORT=' + self.address().port + '\\n');
    callback();
  });
};
const real = require(${JSON.stringify(require.resolve('web-push'))});
const stub = {...real};
stub.sendNotification = async (sub, frame, opts) => {
  const message = JSON.parse(frame);
  fs.appendFileSync(process.env.WEBPUSH_RECORD, JSON.stringify({endpoint:sub.endpoint,frame,opts})+'\\n');
  if (message.title === 'race' && sub.endpoint.endsWith('/a')) {
    await new Promise(resolve => setTimeout(resolve,200));
    throw Object.assign(new Error('secret-provider-response-'+sub.endpoint), {statusCode:410});
  }
  if (message.title === 'failure' || sub.endpoint.endsWith('/test-fails')) throw new Error('secret-provider-response-'+sub.endpoint);
  return {statusCode:201};
};
const load = Module._load;
Module._load = function(request) {
  if (request === 'web-push') return stub;
  return load.apply(this,arguments);
};
`);
  const child = spawn(process.execPath, ['--require', preload, SERVER], {
    env: { ...process.env, PORT: '0', DATA_DIR: root, WEBPUSH_RECORD: sentPath, WEBPUSH_DELIVERY_MODE: deliveryMode, SEND_TOKEN: sendToken,
      WEBPUSH_TEST_CLOCK: controlledClock ? clockPath : '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  const ended = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGTERM');
    await ended;
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (let i = 0; i < 200 && !output.includes('SCRATCH_PORT=') && child.exitCode === null; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const port = /SCRATCH_PORT=(\d+)/.exec(output)?.[1];
  if (!corrupt) assert.ok(port, 'scratch server did not start');
  const base = port ? `http://127.0.0.1:${port}` : null;
  const calls = () => fs.readFileSync(sentPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  async function request(route, { method = 'GET', body, headers = {} } = {}) {
    const response = await fetch(base + route, { method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, headers: response.headers, body: await response.json() };
  }
  const admin = (route, options = {}) => request(route, { ...options, headers: { ...options.headers, 'X-Dashboard-Token': dashboardToken } });
  const send = (body) => request('/send', { method: 'POST', body, headers: { 'X-Token': sendToken } });
  const register = async (sub, deviceLabel) => {
    await admin('/api/enroll', { method: 'POST', body: { minutes: 5 } }); // enrollment is closed by default
    return request('/api/subscribe', { method: 'POST', body: { ...sub, ...(deviceLabel ? { deviceLabel } : {}) } });
  };
  return { root, child, base, config, vapid, sendToken, dashboardToken, receiveToken, nativeId, otherReceiveToken, otherNativeId, receiverState,
    advanceTime: (milliseconds) => fs.writeFileSync(clockPath, String(milliseconds)),
    request, admin, send, register, calls, output: () => output };
}

async function waitFor(predicate, description) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(description);
}

async function receiver(t, server, receiveToken = server.receiveToken) {
  const frames = [];
  const ws = new WebSocket(server.base.replace('http:', 'ws:') + '/api/native/stream', 'croze-push.v1', {
    headers: { Authorization: 'Bearer ' + receiveToken },
  });
  ws.on('message', (raw) => frames.push(JSON.parse(raw)));
  ws.on('error', () => {});
  t.after(() => ws.terminate());
  await once(ws, 'open');
  await waitFor(() => frames.some((frame) => frame.type === 'caught-up'), 'scratch receiver did not finish replay');
  return { ws, frames };
}

test('dashboard authentication requires one independent header and responses cannot be cached', async (t) => {
  const s = await running(t);
  for (const options of [{}, { headers: { 'X-Token': s.sendToken } },
    { headers: { 'X-Dashboard-Token': s.sendToken } }, { headers: { 'X-Dashboard-Token': s.receiveToken } }]) {
    const r = await s.request('/api/dashboard', options);
    assert.equal(r.status, 401);
    assert.equal(r.headers.get('cache-control'), 'no-store');
  }
  assert.equal((await s.request('/api/dashboard?token=' + s.dashboardToken)).status, 401);
  const duplicate = await new Promise((resolve, reject) => {
    const req = http.request(s.base + '/api/dashboard', { headers: ['Host', new URL(s.base).host,
      'X-Dashboard-Token', s.dashboardToken, 'X-Dashboard-Token', s.dashboardToken] }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject); req.end();
  });
  assert.equal(duplicate, 401);
  const good = await s.admin('/api/dashboard');
  assert.equal(good.status, 200);
  assert.equal(good.headers.get('cache-control'), 'no-store');
  assert.equal(good.body.ok, true);
  assert.ok(Array.isArray(good.body.native.receipts));
  assert.ok(Array.isArray(good.body.destinations));
  assert.ok(Array.isArray(good.body.messages));
  assert.equal(good.body.stats.native.receivers, 2);
});

test('registration exposes a redacted multi-device roster and persists only normalized subscription data', async (t) => {
  const s = await running(t);
  const a = subscription('a');
  const b = subscription('b');
  assert.equal((await s.register(a, 'First iPhone')).status, 201);
  assert.equal((await s.register(b, '<Second iPhone>')).status, 201);
  const r = await s.admin('/api/dashboard');
  assert.deepEqual(r.body.stats.webpush, { registered: 2, enabled: 2 });
  const web = r.body.destinations.filter((d) => d.kind === 'webpush');
  assert.deepEqual(web.map((d) => d.label), ['First iPhone', '<Second iPhone>']);
  assert.equal(r.body.destinations.filter((d) => d.kind === 'native').length, 2);
  const blob = JSON.stringify(r.body);
  for (const secret of [a.endpoint, b.endpoint, a.keys.p256dh, a.keys.auth,
    s.sendToken, s.dashboardToken, s.receiveToken, crypto.createHash('sha256').update(s.receiveToken).digest('hex')]) {
    assert.equal(blob.includes(secret), false);
  }
  const stored = JSON.parse(fs.readFileSync(path.join(s.root, 'subscriptions.json')));
  assert.deepEqual(stored, [a, b]);
  for (const filename of ['config.json', 'vapid.json', 'subscriptions.json', 'destinations.json']) {
    assert.equal(fs.statSync(path.join(s.root, filename)).mode & 0o777, 0o600);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.root, 'config.json'))), s.config);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.root, 'vapid.json'))), s.vapid);
});

test('dashboard native availability requires an enabled receiver without changing legacy diagnostics', async (t) => {
  const s = await running(t, { nativeEnabled: false });
  const snapshot = await s.admin('/api/dashboard');
  assert.equal(snapshot.body.stats.native.enabled, false);
  assert.equal(snapshot.body.stats.native.receivers, 2);
  assert.equal(snapshot.body.destinations.every((d) => d.enabled === false), true);
  const legacy = await s.request('/api/native/receipts', { headers: { 'X-Token': s.sendToken } });
  assert.equal(legacy.body.enabled, true, 'legacy enrolled-lane diagnostic semantics remain compatible');
});

test('invalid registrations cannot cause outbound requests or add transport credentials', async (t) => {
  const s = await running(t);
  const a = subscription('a');
  for (const body of [{ ...a, endpoint: 'https://127.0.0.1:9/private' }, { endpoint: a.endpoint },
    { ...a, keys: { ...a.keys, auth: 'bad' } }, { ...a, deviceLabel: 'x'.repeat(81) }]) {
    assert.equal((await s.request('/api/subscribe', { method: 'POST', body })).status, 400);
  }
  assert.equal((await s.send({ title: 'none' })).body.total, 0);
  assert.equal(s.calls().length, 0);
  assert.equal((await s.admin('/api/dashboard')).body.stats.webpush.registered, 0);
});

test('admin disable/rename survives PWA reconciliation and excludes only that device from fanout', async (t) => {
  const s = await running(t);
  const a = subscription('a');
  const b = subscription('b');
  await s.register(a, 'First'); await s.register(b, 'Second');
  const id = destinationId(a.endpoint);
  assert.equal((await s.request('/api/destinations/' + id, { method: 'PATCH', body: { enabled: false } })).status, 401);
  assert.equal((await s.admin('/api/destinations/' + id, { method: 'PATCH', body: { enabled: false, label: 'Renamed' } })).status, 200);
  await s.register(a, 'Old label');
  const sent = await s.send({ title: 'Selective', body: 'Complete content' });
  assert.equal(sent.body.delivered, 1); assert.equal(sent.body.total, 1);
  assert.deepEqual(s.calls().map((c) => c.endpoint), [b.endpoint]);
  assert.equal(s.calls()[0].opts.timeout, 15000);
  assert.equal(s.calls()[0].opts.contentEncoding, 'aes128gcm');
  const r = await s.admin('/api/dashboard');
  const row = r.body.destinations.find((d) => d.id === id);
  assert.equal(row.label, 'Renamed'); assert.equal(row.enabled, false);
  const accepted = r.body.destinations.find((d) => d.id === destinationId(b.endpoint)).lastDelivery;
  assert.equal(accepted.state, 'accepted'); assert.equal(accepted.statusCode, 201);
  assert.equal((await s.admin('/api/destinations/native:' + s.nativeId, { method: 'PATCH', body: { enabled: false } })).status, 404);
  assert.equal((await s.admin('/api/destinations/' + id, { method: 'DELETE' })).status, 200);
  assert.equal((await s.admin('/api/dashboard')).body.stats.webpush.registered, 1);
});

test('management token cannot send, approve or receive even if erroneously enrolled for receiving', async (t) => {
  const s = await running(t);
  assert.equal((await s.request('/send', { method: 'POST', body: { title: 'forbidden' }, headers: { 'X-Token': s.dashboardToken } })).status, 401);
  assert.equal((await s.request('/api/uac/arm', { method: 'POST', body: {}, headers: { 'X-Token': s.dashboardToken } })).status, 401);
  const status = await new Promise((resolve, reject) => {
    const ws = new WebSocket(s.base.replace('http:', 'ws:') + '/api/native/stream', 'croze-push.v1', {
      headers: { Authorization: 'Bearer ' + s.dashboardToken },
    });
    ws.on('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode); });
    ws.on('open', () => { ws.close(); reject(new Error('dashboard credential became a native credential')); });
    ws.on('error', () => {});
  });
  assert.equal(status, 401);
});

test('concurrent removal/enrollment cannot misattribute a slow result or prune another phone', async (t) => {
  const s = await running(t);
  const a = subscription('a'); const b = subscription('b'); const c = subscription('c');
  await s.register(a); await s.register(b);
  const pending = s.send({ title: 'race' });
  for (let i = 0; i < 100 && s.calls().length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(s.calls().length, 2);
  await s.admin('/api/destinations/' + destinationId(a.endpoint), { method: 'DELETE' });
  await s.register(c);
  const result = await pending;
  assert.equal(result.body.total, 2); assert.equal(result.body.delivered, 1);
  const r = await s.admin('/api/dashboard');
  const rows = r.body.destinations.filter((d) => d.kind === 'webpush');
  assert.deepEqual(rows.map((d) => d.id), [destinationId(b.endpoint), destinationId(c.endpoint)]);
  assert.equal(rows[0].lastDelivery.state, 'accepted');
  assert.equal(rows[1].lastDelivery, null);
  assert.equal(s.output().includes('secret-provider-response'), false);
});

test('Apple summary is visibly flagged while complete history and native frames remain intact', async (t) => {
  const s = await running(t);
  const a = subscription('a'); await s.register(a);
  const ws = new WebSocket(s.base.replace('http:', 'ws:') + '/api/native/stream', 'croze-push.v1', {
    headers: { Authorization: 'Bearer ' + s.receiveToken },
  });
  t.after(() => ws.terminate());
  const frames = [];
  ws.on('message', (raw) => frames.push(JSON.parse(raw)));
  await once(ws, 'open');
  const body = '一'.repeat(1500);
  const sent = await s.send({ title: 'Full notification', body });
  assert.equal(sent.body.summary, true);
  const apple = JSON.parse(s.calls()[0].frame);
  assert.match(apple.body, /Summary: Open Push/);
  assert.ok(Buffer.byteLength(s.calls()[0].frame) <= 3993);
  const r = await s.admin('/api/dashboard');
  assert.equal(r.body.messages[0].body, body);
  assert.equal(r.body.messages[0].webpushSummarized, true);
  assert.equal(r.body.destinations.find((d) => d.kind === 'webpush').lastDelivery.summary, true);
  for (let i = 0; i < 100 && !frames.some((f) => f.id === sent.body.id); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(frames.find((f) => f.id === sent.body.id).body, body);
  assert.equal(fs.statSync(path.join(s.root, 'messages.json')).mode & 0o777, 0o600);
});

test('provider exception text and subscription paths never appear in logs or dashboard outcomes', async (t) => {
  const s = await running(t);
  const a = subscription('private-capability-path'); await s.register(a);
  const r = await s.send({ title: 'failure' });
  assert.equal(r.body.delivered, 0);
  const snapshot = await s.admin('/api/dashboard');
  assert.equal(snapshot.body.destinations.find((d) => d.kind === 'webpush').lastDelivery.state, 'failed');
  assert.equal(s.output().includes(a.endpoint), false);
  assert.equal(s.output().includes('secret-provider-response'), false);
  assert.equal(JSON.stringify(snapshot.body).includes('private-capability-path'), false);
});

test('corrupt destination state refuses startup without changing subscriptions or existing credential values', async (t) => {
  const a = subscription('preserved');
  const s = await running(t, { corrupt: true, seeded: [a] });
  assert.equal(s.child.exitCode, 1);
  assert.match(s.output(), /refusing to forget management state/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.root, 'subscriptions.json'))), [a]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.root, 'config.json'))), s.config);
  assert.equal(fs.readFileSync(path.join(s.root, 'destinations.json'), 'utf8'), '{bad-private-metadata');
  for (const secret of [s.sendToken, s.dashboardToken, a.endpoint]) assert.equal(s.output().includes(secret), false);
});

test('targeted tests require only the independent management header and a fixed empty body', async (t) => {
  const s = await running(t);
  const a = subscription('target'); await s.register(a, 'Selected phone');
  const route = '/api/destinations/' + destinationId(a.endpoint) + '/test';
  for (const headers of [{}, { 'X-Token': s.sendToken }, { 'X-Dashboard-Token': s.sendToken }, { 'X-Dashboard-Token': s.receiveToken }]) {
    const result = await s.request(route, { method: 'POST', body: {}, headers });
    assert.equal(result.status, 401); assert.equal(result.headers.get('cache-control'), 'no-store');
  }
  assert.equal((await s.request(route + '?token=' + s.dashboardToken, { method: 'POST', body: {} })).status, 401);
  const duplicate = await new Promise((resolve, reject) => {
    const req = http.request(s.base + route, { method: 'POST', headers: ['Host', new URL(s.base).host,
      'Content-Type', 'application/json', 'Content-Length', '2', 'X-Dashboard-Token', s.dashboardToken, 'X-Dashboard-Token', s.dashboardToken] }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject); req.end('{}');
  });
  assert.equal(duplicate, 401);
  for (const body of [undefined, [], { title: 'Caller-controlled payload' }, { target: 'another device' }, { token: s.sendToken }]) {
    assert.equal((await s.admin(route, { method: 'POST', body })).status, 400);
  }
  for (const [contentType, body] of [['text/plain', '{"ignored":"caller payload"}'], ['application/json', ''], ['application/json', 'null']]) {
    const result = await fetch(s.base + route, { method: 'POST', headers: { 'X-Dashboard-Token': s.dashboardToken, 'Content-Type': contentType }, body });
    assert.equal(result.status, 400); await result.arrayBuffer();
  }
  const chunkedEmpty = await new Promise((resolve, reject) => {
    const req = http.request(s.base + route, { method: 'POST', headers: { 'X-Dashboard-Token': s.dashboardToken,
      'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' } }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject); req.end();
  });
  assert.equal(chunkedEmpty, 400);
  assert.equal(s.calls().length, 0);
  assert.equal((await s.admin('/api/dashboard')).body.messages.length, 0);
  const good = await s.admin(route, { method: 'POST', body: {} });
  assert.equal(good.status, 200); assert.equal(good.headers.get('cache-control'), 'no-store');
  assert.equal(good.body.test.state, 'accepted');
  assert.equal(s.calls().length, 1, 'refused requests must not occupy the cooldown or send a push');
});

test('a paused Web Push destination test selects only that subscription and never broadcasts to native receivers', async (t) => {
  const s = await running(t, { extraReceiver: true });
  const a = subscription('selected'); const b = subscription('unselected');
  await s.register(a, 'Selected phone'); await s.register(b, 'Other phone');
  const first = await receiver(t, s); const other = await receiver(t, s, s.otherReceiveToken);
  const id = destinationId(a.endpoint);
  await s.admin('/api/destinations/' + id, { method: 'PATCH', body: { enabled: false } });
  await s.admin('/api/forwarding', { method: 'PATCH', body: { revision: 0, paused: true } });
  const result = await s.admin('/api/destinations/' + id + '/test', { method: 'POST', body: {} });
  assert.deepEqual(result.body.test, { id: result.body.test.id, channel: 'webpush', state: 'accepted', delivered: 1, total: 1 });
  assert.deepEqual(s.calls().map((entry) => entry.endpoint), [a.endpoint]);
  const sent = JSON.parse(s.calls()[0].frame);
  assert.equal(sent.id, result.body.test.id); assert.equal(sent.title, 'Test notification');
  assert.equal(sent.body, 'Test push for Selected phone.');
  assert.equal(s.calls()[0].opts.contentEncoding, 'aes128gcm'); assert.equal(s.calls()[0].opts.TTL, 60);
  const snapshot = (await s.admin('/api/dashboard')).body;
  assert.equal(snapshot.native.metrics.delivered, 0);
  assert.equal(snapshot.stats.native.connections, 2);
  assert.equal(first.frames.some((frame) => frame.id === sent.id), false);
  assert.equal(other.frames.some((frame) => frame.id === sent.id), false);
  assert.equal(snapshot.destinations.find((entry) => entry.id === id).enabled, false);
  assert.equal(snapshot.destinations.find((entry) => entry.id === destinationId(b.endpoint)).lastDelivery, null);
  const row = snapshot.messages.find((entry) => entry.id === sent.id);
  assert.equal(row.silent, true); assert.equal(row.test, true); assert.equal(row.testTargetId, id);
  assert.deepEqual(row.testResult, { channel: 'webpush', state: 'accepted', delivered: 1, total: 1 });
  assert.equal(row.forwardingBlocked, undefined);
});

test('native test targets only one receiver identity including its two connections and is permanently non-replayable', async (t) => {
  const s = await running(t, { extraReceiver: true });
  await s.register(subscription('must-not-receive'));
  const one = await receiver(t, s); const two = await receiver(t, s); const other = await receiver(t, s, s.otherReceiveToken);
  await s.admin('/api/forwarding', { method: 'PATCH', body: { revision: 0, paused: true } });
  const id = 'native:' + s.nativeId;
  const result = await s.admin('/api/destinations/' + encodeURIComponent(id) + '/test', { method: 'POST', body: {} });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.test, { id: result.body.test.id, channel: 'native', state: 'sent', delivered: 2, total: 2 });
  await waitFor(() => [one, two].every((connection) => connection.frames.some((frame) => frame.id === result.body.test.id)), 'selected receiver connections did not receive the test');
  assert.equal(other.frames.some((frame) => frame.id === result.body.test.id), false);
  assert.equal(s.calls().length, 0);
  const snapshot = (await s.admin('/api/dashboard')).body;
  assert.equal(snapshot.native.metrics.delivered, 2, 'native test must not reach the other active receiver');
  const row = snapshot.messages[0];
  assert.equal(row.testTargetId, id); assert.equal(row.test, true); assert.equal(row.silent, true);
  assert.deepEqual(row.testResult, { channel: 'native', state: 'sent', delivered: 2, total: 2 });
  assert.equal(row.total, 0, 'native client counts must not become Web Push provider counts');
  assert.equal(require('../native').isReplayable({ ...row, silent: false }, Date.now()), false, 'test identity permanently prevents replay even if silent is lost');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.root, 'messages.json')))[0].testResult, row.testResult);
  await s.admin('/api/forwarding', { method: 'PATCH', body: { revision: 1, paused: false } });
  for (const connection of [one, two, other]) {
    const closed = once(connection.ws, 'close'); connection.ws.close(); await closed;
  }
  const resumed = await receiver(t, s); const resumedOther = await receiver(t, s, s.otherReceiveToken);
  for (const connection of [resumed, resumedOther]) assert.equal(connection.frames.some((frame) => frame.id === row.id), false);
  assert.equal((await s.admin('/api/dashboard')).body.native.metrics.replayed, 0);
});

test('native tests report offline or disabled and never use revoked or rotated receive credentials', async (t) => {
  const s = await running(t, { controlledClock: true });
  const route = '/api/destinations/native%3A' + s.nativeId + '/test';
  const offline = await s.admin(route, { method: 'POST', body: {} });
  assert.deepEqual(offline.body.test, { id: offline.body.test.id, channel: 'native', state: 'offline', delivered: 0, total: 0 });
  const connected = await receiver(t, s);
  s.advanceTime(11000);
  const disabledState = structuredClone(s.receiverState); disabledState.receivers[0].enabled = false;
  const closed = once(connected.ws, 'close');
  fs.writeFileSync(path.join(s.root, 'native-receivers.json'), JSON.stringify(disabledState));
  const disabled = await s.admin(route, { method: 'POST', body: {} });
  assert.equal(disabled.body.test.state, 'disabled'); assert.equal(disabled.body.test.delivered, 0);
  assert.equal((await closed)[0], 1008);
  assert.equal(connected.frames.some((frame) => frame.id === disabled.body.test.id), false);
  s.advanceTime(22000);
  const rotated = structuredClone(s.receiverState);
  rotated.receivers[0].token_sha256 = crypto.createHash('sha256').update(token()).digest('hex');
  fs.writeFileSync(path.join(s.root, 'native-receivers.json'), JSON.stringify(rotated));
  const afterRotation = await s.admin(route, { method: 'POST', body: {} });
  assert.equal(afterRotation.body.test.state, 'offline'); assert.equal(afterRotation.body.test.delivered, 0);
  assert.equal(s.calls().length, 0);
  const snapshot = (await s.admin('/api/dashboard')).body;
  assert.equal(snapshot.native.metrics.delivered, 0);
  assert.equal(snapshot.messages.every((row) => row.test === true && row.silent === true), true);
  rotated.receivers = rotated.receivers.slice(1);
  fs.writeFileSync(path.join(s.root, 'native-receivers.json'), JSON.stringify(rotated));
  assert.equal((await s.admin(route, { method: 'POST', body: {} })).status, 404);
});

test('QA disabled mode prevents targeted Web Push and native delivery while retaining clearly marked test outcomes', async (t) => {
  const s = await running(t, { deliveryMode: 'disabled' });
  const a = subscription('disabled-one'); const b = subscription('disabled-two');
  await s.register(a); await s.register(b);
  const connected = await receiver(t, s);
  for (const id of [destinationId(a.endpoint), 'native:' + s.nativeId]) {
    const result = await s.admin('/api/destinations/' + encodeURIComponent(id) + '/test', { method: 'POST', body: {} });
    assert.equal(result.status, 200); assert.equal(result.body.test.state, 'disabled');
    assert.equal(result.body.test.delivered, 0); assert.equal(result.body.test.total, 0);
  }
  assert.equal(s.calls().length, 0);
  const snapshot = (await s.admin('/api/dashboard')).body;
  assert.equal(snapshot.native.metrics.delivered, 0);
  assert.equal(connected.frames.filter((frame) => !frame.type).length, 0);
  assert.equal(snapshot.messages.length, 2);
  assert.equal(snapshot.messages.every((row) => row.test === true && row.silent === true && row.testResult.state === 'disabled'), true);
});

test('test cooldown is per destination, fences concurrent clicks, expires, and refuses missing destinations', async (t) => {
  const s = await running(t, { controlledClock: true });
  const a = subscription('cooldown-a'); const b = subscription('cooldown-b');
  await s.register(a); await s.register(b);
  const route = (sub) => '/api/destinations/' + destinationId(sub.endpoint) + '/test';
  const results = await Promise.all([s.admin(route(a), { method: 'POST', body: {} }), s.admin(route(a), { method: 'POST', body: {} }), s.admin(route(b), { method: 'POST', body: {} })]);
  assert.deepEqual(results.slice(0, 2).map((result) => result.status).sort(), [200, 429]);
  assert.equal(results[2].status, 200);
  assert.deepEqual(s.calls().map((call) => call.endpoint).sort(), [a.endpoint, b.endpoint].sort());
  s.advanceTime(10000);
  assert.equal((await s.admin(route(a), { method: 'POST', body: {} })).status, 200);
  assert.equal(s.calls().length, 3);
  for (const id of ['0'.repeat(64), 'native:' + '0'.repeat(16), 'invalid', 'F'.repeat(64)]) {
    assert.equal((await s.admin('/api/destinations/' + encodeURIComponent(id) + '/test', { method: 'POST', body: {} })).status, 404);
  }
  assert.equal(s.calls().length, 3);
});

test('failed targeted provider tests retain failure state without exposing provider secrets or reaching another device', async (t) => {
  const s = await running(t);
  const failing = subscription('test-fails'); const other = subscription('untouched');
  await s.register(failing, 'Failing phone'); await s.register(other, 'Other phone');
  const route = '/api/destinations/' + destinationId(failing.endpoint) + '/test';
  const result = await s.admin(route, { method: 'POST', body: {} });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.test, { id: result.body.test.id, channel: 'webpush', state: 'failed', delivered: 0, total: 1 });
  assert.deepEqual(s.calls().map((call) => call.endpoint), [failing.endpoint]);
  assert.equal((await s.admin(route, { method: 'POST', body: {} })).status, 429);
  const snapshot = (await s.admin('/api/dashboard')).body;
  assert.equal(snapshot.messages[0].testResult.state, 'failed');
  assert.equal(snapshot.destinations.find((entry) => entry.id === destinationId(other.endpoint)).lastDelivery, null);
  for (const output of [s.output(), JSON.stringify(result.body), JSON.stringify(snapshot)]) {
    assert.equal(output.includes('secret-provider-response'), false);
    assert.equal(output.includes(failing.endpoint), false);
  }
});
