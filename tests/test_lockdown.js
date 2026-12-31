'use strict';
// Lockdown: credentialed history/unsubscribe/selftest, closed enrollment,
// Host allowlist, header-only /send token.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('node:child_process');

const SERVER = path.join(__dirname, '..', 'server.js');
const tok = () => crypto.randomBytes(32).toString('base64url');

function sub(n) {
  const k = crypto.createECDH('prime256v1'); k.generateKeys();
  return { endpoint: `https://web.push.apple.com/${n}`, expirationTime: null,
    keys: { p256dh: k.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
}

async function boot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webpush-lock-'));
  const sender = tok(); const admin = tok();
  const existing = sub('existing');
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ sendToken: sender, dashboardToken: admin }), { mode: 0o600 });
  fs.writeFileSync(path.join(root, 'vapid.json'), JSON.stringify(require('web-push').generateVAPIDKeys()), { mode: 0o600 });
  fs.writeFileSync(path.join(root, 'subscriptions.json'), JSON.stringify([existing]), { mode: 0o600 });
  const port = await new Promise((resolve) => { const l = require('net').createServer().listen(0, '127.0.0.1', () => { const p = l.address().port; l.close(() => resolve(p)); }); });
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, PORT: String(port), DATA_DIR: root,
    FQDN: 'box.example.invalid', WEBPUSH_DELIVERY_MODE: 'disabled' }, stdio: 'ignore' });
  for (let i = 0; i < 100; i += 1) {
    try { if ((await req(port, 'GET', '/health')).status === 200) break; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  t.after(() => { child.kill(); fs.rmSync(root, { recursive: true, force: true }); });
  return { port, sender, admin, existing };
}

function req(port, method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: {
      ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
      let b = ''; res.on('data', (d) => { b += d; });
      res.on('end', () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(b); } catch { return null; } })() }));
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

test('history, delete, unsubscribe and selftest need the dashboard credential', async (t) => {
  const s = await boot(t);
  assert.ok(s.port);
  for (const [m, p, body] of [['GET', '/api/messages'], ['DELETE', '/api/messages'], ['POST', '/api/unsubscribe', {}], ['POST', '/api/selftest', {}]]) {
    assert.equal((await req(s.port, m, p, { body })).status, 401, `${m} ${p}`);
    assert.equal((await req(s.port, m, p, { body, headers: { 'X-Token': s.sender } })).status, 401, `${m} ${p} send token`);
  }
  assert.equal((await req(s.port, 'GET', '/api/messages', { headers: { 'X-Dashboard-Token': s.admin } })).status, 200);
});

test('enrollment is closed by default; reconcile works; a window admits exactly one new device', async (t) => {
  const s = await boot(t);
  const a = { 'X-Dashboard-Token': s.admin };
  assert.equal((await req(s.port, 'POST', '/api/subscribe', { body: sub('rogue') })).status, 403);
  assert.equal((await req(s.port, 'POST', '/api/subscribe', { body: {} })).status, 400);
  assert.equal((await req(s.port, 'POST', '/api/subscribe', { body: s.existing })).status, 201);
  assert.equal((await req(s.port, 'POST', '/api/enroll', { body: { minutes: 5 } })).status, 401);
  assert.equal((await req(s.port, 'POST', '/api/enroll', { body: { minutes: 999 }, headers: a })).status, 400);
  assert.equal((await req(s.port, 'POST', '/api/enroll', { body: { minutes: 5 }, headers: a })).json.open, true);
  assert.equal((await req(s.port, 'POST', '/api/subscribe', { body: sub('new1') })).status, 201);
  assert.equal((await req(s.port, 'GET', '/api/enroll', { headers: a })).json.open, false);
  assert.equal((await req(s.port, 'POST', '/api/subscribe', { body: sub('new2') })).status, 403);
});

test('enrollment control refuses proxied requests', async (t) => {
  const s = await boot(t);
  const a = { 'X-Dashboard-Token': s.admin };
  assert.equal((await req(s.port, 'POST', '/api/enroll', { body: { minutes: 1 }, headers: { ...a, 'X-Forwarded-For': '203.0.113.9' } })).status, 403);
  assert.equal((await req(s.port, 'POST', '/api/enroll', { body: { minutes: 1 }, headers: { ...a, Forwarded: 'for=203.0.113.9' } })).status, 403);
  assert.equal((await req(s.port, 'POST', '/api/enroll', { body: { minutes: 1 }, headers: { ...a, Host: 'box.example.invalid:8093' } })).status, 403);
});

test('Host allowlist and header-only send token', async (t) => {
  const s = await boot(t);
  assert.equal((await req(s.port, 'GET', '/health', { headers: { Host: 'evil.example:8093' } })).status, 403);
  assert.equal((await req(s.port, 'GET', '/health', { headers: { Host: 'box.example.invalid:8093' } })).status, 200);
  assert.equal((await req(s.port, 'GET', '/health', { headers: { Host: 'localhost:8093' } })).status, 200);
  assert.equal((await req(s.port, 'POST', `/send?token=${s.sender}`, { body: { title: 't' } })).status, 401);
  assert.equal((await req(s.port, 'POST', '/send', { body: { title: 't' }, headers: { 'X-Token': s.sender } })).status, 200);
});

test('an enrolled phone reads its own history with its push subscription and nothing else', async (t) => {
  const s = await boot(t);
  const a = { 'X-Dashboard-Token': s.admin };
  const send = async (body) => (await req(s.port, 'POST', '/send', { body, headers: { 'X-Token': s.sender } })).json.id;
  const read = (sub, over = {}) => req(s.port, 'POST', '/api/device/messages', { body: { endpoint: sub.endpoint, auth: sub.keys.auth, ...over } });
  const titles = async (sub) => (await read(sub)).json.map((m) => m.title);

  await send({ title: 'before the second phone' });
  assert.equal((await req(s.port, 'POST', '/api/enroll', { body: { minutes: 5 }, headers: a })).status, 200);
  const second = sub('second');
  await new Promise((r) => setTimeout(r, 5));
  assert.equal((await req(s.port, 'POST', '/api/subscribe', { body: second })).status, 201);
  await send({ title: 'to everyone', body: 'full text' });
  await send({ title: 'logged only', silent: true });
  await send({ title: 'native only', channels: ['native'] });
  const roster = (await req(s.port, 'GET', '/api/dashboard', { headers: a })).json;
  const idOf = (x) => crypto.createHash('sha256').update(x.endpoint).digest('hex');
  assert.equal((await req(s.port, 'POST', `/api/destinations/${idOf(second)}/test`, { body: {}, headers: a })).status, 200);
  // A muted event stays in the hub.
  assert.equal((await req(s.port, 'PATCH', '/api/forwarding', { body: { revision: roster.forwarding.revision, paused: true }, headers: a })).status, 200);
  await send({ title: 'muted' });

  assert.deepEqual(await titles(second), ['Test notification', 'logged only', 'to everyone']);
  assert.deepEqual(await titles(s.existing), ['logged only', 'to everyone', 'before the second phone']);
  const row = (await read(second)).json[2];
  assert.equal(row.body, 'full text');
  assert.deepEqual(Object.keys(row).sort(), ['body', 'id', 'time', 'title', 'url']);

  for (const bad of [{ auth: undefined }, { auth: sub('x').keys.auth }, { auth: '' }, { auth: [second.keys.auth] },
    { endpoint: undefined }, { endpoint: sub('unknown').endpoint }, { endpoint: s.existing.endpoint }]) {
    assert.equal((await read(second, bad)).status, 401, JSON.stringify(Object.keys(bad)));
  }
  assert.equal((await req(s.port, 'POST', '/api/device/messages')).status, 401);
  assert.equal((await req(s.port, 'GET', `/api/device/messages?auth=${second.keys.auth}`)).status, 404);
  // The subscription reads history. It does not open anything the dashboard guards.
  assert.equal((await req(s.port, 'DELETE', '/api/messages', { body: { endpoint: second.endpoint, auth: second.keys.auth } })).status, 401);

  assert.equal((await req(s.port, 'PATCH', `/api/destinations/${idOf(second)}`, { body: { enabled: false }, headers: a })).status, 200);
  assert.equal((await read(second)).status, 401, 'a disabled phone loses access');
  assert.equal((await req(s.port, 'DELETE', `/api/destinations/${idOf(s.existing)}`, { headers: a })).status, 200);
  assert.equal((await read(s.existing)).status, 401, 'a removed phone loses access');
});
