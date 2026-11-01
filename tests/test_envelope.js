'use strict';
// Bounded-envelope tests (wp-xqk).
//
// Every case here goes over the wire, not into a helper: server.js is the whole
// deliverable (a second .js file cannot ship — the image and the release bundle
// allow-list source files by name), and the property that matters is what the
// push API is actually handed and what actually lands in messages.json.
//
// Each test spawns its own server.js child on a scratch loopback port with a
// scratch DATA_DIR, so no test can see another's history. Inside that child,
// `web-push` is replaced by a preloaded module stub that RECORDS every
// sendNotification(subscription, payload, options) instead of sending it, which
// is the only way to observe the outgoing frame. Two independent things keep
// this off the network: the stub, and the single seeded subscription pointing
// at a closed 127.0.0.1 port. Tests assert the stub recorded something, so a
// stub that failed to install fails loudly rather than quietly proving nothing.
//
// Run: node --test tests/test_envelope.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const SERVER = path.join(__dirname, '..', 'server.js');
const TOKEN = 'envelope-test-token-0123456789ab';
const STUB_ENDPOINT = 'https://127.0.0.1:9/stub-must-not-be-reached';

const rep = (ch, n) => ch.repeat(n);

const STUB_SOURCE = `'use strict';
const Module = require('module');
const fs = require('fs');
const real = require(${JSON.stringify(require.resolve('web-push'))});
const LOG = process.env.WEBPUSH_STUB_LOG;
const stub = {};
for (const k of Object.keys(real)) stub[k] = real[k];
// A title of "SLOW:<ms>" holds this delivery open for that long. Nothing but a
// test ever sends one, and it is the only way to make one send finish after a
// later one from outside the server.  The record is written AFTER the delay, so
// the recorded order is completion order — which is exactly what history must
// NOT copy.
stub.sendNotification = async (sub, payload, opts) => {
  let delay = 0;
  try {
    const p = JSON.parse(String(payload));
    if (typeof p.title === 'string' && p.title.startsWith('SLOW:')) delay = parseInt(p.title.slice(5), 10) || 0;
  } catch { /* not our marker */ }
  if (delay) await new Promise((r) => setTimeout(r, delay));
  fs.appendFileSync(LOG, JSON.stringify({
    endpoint: (sub && sub.endpoint) || null,
    payload: String(payload),
    opts: opts || null,
  }) + '\\n');
  return { statusCode: 201, body: '' };
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'web-push') return stub;
  return origLoad.apply(this, arguments);
};
`;

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const port = srv.address().port;
    srv.close(() => resolve(port));
  });
});

async function call(base, method, pathname, { headers = {}, body } = {}) {
  const res = await fetch(base + pathname, {
    method,
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  let json = null;
  try { json = await res.json(); } catch { /* not every route answers JSON */ }
  return { status: res.status, json };
}

// One disposable server, torn down (with its DATA_DIR) when the test ends.
async function server(t, { legacyMessages } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webpush-envelope-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'subscriptions.json'),
    JSON.stringify([{ endpoint: STUB_ENDPOINT, keys: { p256dh: 'stub', auth: 'stub' } }]));
  if (legacyMessages) {
    fs.writeFileSync(path.join(dataDir, 'messages.json'), JSON.stringify(legacyMessages, null, 2));
  }
  const stubPath = path.join(root, 'stub_webpush.js');
  const stubLog = path.join(root, 'sent.jsonl');
  fs.writeFileSync(stubPath, STUB_SOURCE);
  fs.writeFileSync(stubLog, '');

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--require', stubPath, SERVER], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      SEND_TOKEN: TOKEN,
      // live, so the real fanout path runs; the stub is what makes that safe.
      WEBPUSH_DELIVERY_MODE: 'live',
      WEBPUSH_STUB_LOG: stubLog,
    },
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  t.after(() => {
    child.kill('SIGTERM');
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  let up = false;
  for (let i = 0; i < 100 && !up; i += 1) {
    if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode}):\n${out}`);
    try { up = (await call(base, 'GET', '/health')).status === 200; } catch { /* not up yet */ }
    if (!up) await new Promise((r) => setTimeout(r, 100));
  }
  if (!up) throw new Error(`server never answered /health:\n${out}`);

  const messagesFile = path.join(dataDir, 'messages.json');
  const sent = () => fs.readFileSync(stubLog, 'utf8').trim().split('\n')
    .filter(Boolean).map((l) => JSON.parse(l));
  return {
    base,
    log: () => out,
    sent,
    // The exact JSON web-push was handed for send number `i` (default: the last).
    wire: (i = -1) => {
      const all = sent();
      assert.ok(all.length, `expected a recorded push; server said:\n${out}`);
      return JSON.parse(all.at(i).payload);
    },
    opts: (i = -1) => sent().at(i).opts,
    dash: () => ({ 'X-Dashboard-Token': JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')).dashboardToken }),
    history: async () => (await call(base, 'GET', '/api/messages',
      { headers: { 'X-Dashboard-Token': JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')).dashboardToken } })).json,
    storedExists: () => fs.existsSync(messagesFile),
    storedRaw: () => fs.readFileSync(messagesFile, 'utf8'),
    stored: () => JSON.parse(fs.readFileSync(messagesFile, 'utf8')),
    send: (body) => call(base, 'POST', '/send', { headers: { 'X-Token': TOKEN }, body }),
    sendRaw: (raw) => fetch(`${base}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Token': TOKEN },
      body: raw,
      signal: AbortSignal.timeout(5000),
    }).then(async (res) => ({ status: res.status, json: await res.json().catch(() => null) })),
    decide: (id, action) => call(base, 'POST', '/api/uac/decide',
      { headers: { 'X-Token': TOKEN }, body: { id, action } }),
    arm: async () => (await call(base, 'POST', '/api/uac/arm',
      { headers: { 'X-Token': TOKEN }, body: { requester: 'envelope-test' } })).json,
    clear: (id) => call(base, 'POST', '/api/uac/clear', { headers: { 'X-Token': TOKEN }, body: { id } }),
  };
}

// ---------------------------------------------------------------------------
// Identity: assigned before fanout, shared by the payload and the history row
// ---------------------------------------------------------------------------

test('the payload web-push receives and the history row share one envelope', async (t) => {
  const s = await server(t);

  const r = await s.send({ title: 'integration', body: 'one id', url: '/x?q=1', tag: 'grp' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.total, 1, `expected the seeded subscriber, got ${JSON.stringify(r.json)}`);
  assert.equal(r.json.delivered, 1);

  // The stub must actually have been used, or nothing below proves anything.
  assert.equal(s.sent().length, 1, `web-push stub recorded nothing:\n${s.log()}`);
  assert.equal(s.sent()[0].endpoint, STUB_ENDPOINT);

  const wire = s.wire();
  assert.match(wire.id, /^[A-Za-z0-9_-]{16}$/, 'opaque envelope id on the wire');
  assert.equal(typeof wire.t, 'number');
  assert.equal(wire.time, new Date(wire.t).toISOString(), 'the wire carries the ISO time too');
  assert.equal(wire.exp, wire.t + 3600 * 1000, 'default 3600s TTL, in milliseconds');
  assert.equal(s.opts().TTL, 3600, 'and the same window is what web-push is told');

  const history = await s.history();
  assert.equal(history.length, 1);
  assert.equal(history[0].id, wire.id, 'the wire id and the history id are one envelope');
  assert.equal(r.json.id, wire.id, 'and the sender is told that same id');
  assert.equal(history[0].t, wire.t);
  assert.equal(history[0].exp, wire.exp);
  assert.equal(history[0].time, new Date(wire.t).toISOString(), 'ISO time matches ms t');
  assert.equal(history[0].delivered, 1);
  assert.equal(s.stored()[0].id, wire.id, 'and that id is what reached the disk');
});

test('REGRESSION: concurrent sends keep the order they arrived in', async (t) => {
  // History used to be appended AFTER the awaited fanout, so the row order was
  // whatever order the push API answered in. A receiver that resumes from
  // history (wp-9pt) would then replay a slow send after a later fast one.
  const s = await server(t);

  const slow = s.send({ title: 'SLOW:500', body: 'first in' });
  await new Promise((r) => setTimeout(r, 150));
  const fast = await s.send({ title: 'fast', body: 'second in' });
  const slowRes = await slow;
  assert.equal(slowRes.status, 200, JSON.stringify(slowRes.json));
  assert.equal(fast.status, 200, JSON.stringify(fast.json));
  assert.notEqual(slowRes.json.id, fast.json.id);

  // The premise: delivery really did complete in the other order.
  assert.deepEqual(s.sent().map((x) => JSON.parse(x.payload).id), [fast.json.id, slowRes.json.id],
    'the fast send must have finished first, or this proves nothing');

  const history = await s.history(); // newest first
  assert.deepEqual(history.map((m) => m.id), [fast.json.id, slowRes.json.id],
    'history order is arrival order, not completion order');
  assert.deepEqual(s.stored().map((m) => m.id), [slowRes.json.id, fast.json.id],
    'and the disk agrees, oldest first');

  for (const m of history) {
    assert.equal(m.delivered, 1, `${m.id} outcome was filled in`);
    assert.equal(m.total, 1);
    assert.equal(m.pending, undefined, 'a settled row carries no pending marker');
  }
  assert.equal(history[1].body, 'first in', 'the outcome landed on the right row');
  assert.equal(history[0].body, 'second in');
});

test('every notification gets its own id', async (t) => {
  const s = await server(t);
  for (let i = 0; i < 5; i += 1) assert.equal((await s.send({ title: `n${i}` })).status, 200);
  const ids = s.sent().map((x) => JSON.parse(x.payload).id);
  assert.equal(new Set(ids).size, 5);
  const history = await s.history();
  assert.deepEqual([...history].reverse().map((m) => m.id), ids);
});

test('existing PWA fields, defaults and silent semantics are preserved', async (t) => {
  const s = await server(t);

  await s.send({ title: 'T', body: 'B', url: '/deep/link?a=1#f', tag: 'grp' });
  const wire = s.wire();
  assert.equal(wire.title, 'T');
  assert.equal(wire.body, 'B');
  assert.equal(wire.url, '/deep/link?a=1#f', 'a valid relative deep link is untouched');
  assert.equal(wire.tag, 'grp');

  await s.send({});
  const d = s.wire();
  assert.equal(d.title, 'Notification', 'unchanged fallback title');
  assert.equal(d.body, '');
  assert.equal(d.url, '/');
  assert.equal('tag' in d, false, 'no tag means no tag key, as the service worker expects');
  await s.send({ title: '' });
  assert.equal(s.wire().title, 'Notification');

  // silent still records without pushing anything.
  const before = s.sent().length;
  const r = await s.send({ title: 'quiet', silent: true });
  assert.equal(r.status, 200);
  assert.equal(r.json.total, 0);
  assert.equal(s.sent().length, before, 'a silent event must never fan out');
  assert.equal((await s.history())[0].silent, true);
  await s.send({ title: 'loud', silent: 'yes' });
  assert.equal((await s.history())[0].silent, undefined, 'only the boolean true is silent');
});

test('REGRESSION: a body that is not a JSON object is refused, not invented', async (t) => {
  // express.json() accepts a top-level array, and every field read off it came
  // back undefined — so `[1,2,3]` used to be delivered as a plain
  // "Notification" that no caller had asked for.
  const s = await server(t);
  for (const raw of ['[]', '[{"title":"x"}]', '[1,2,3]']) {
    const r = await s.sendRaw(raw);
    assert.equal(r.status, 400, `${raw} -> ${JSON.stringify(r.json)}`);
    assert.match(r.json.error, /request body must be a JSON object/);
  }
  // A non-container body never reaches the handler (express.json is strict),
  // but it must not be delivered either.
  for (const raw of ['"just a string"', '5', 'true', 'null']) {
    const r = await s.sendRaw(raw);
    assert.equal(r.status, 400, `${raw} -> ${r.status}`);
  }
  assert.equal(s.sent().length, 0, 'nothing was manufactured onto the wire');
  assert.equal(s.storedExists(), false, 'nor into history');

  // An empty object is still the ordinary "use every default" request.
  assert.equal((await s.sendRaw('{}')).status, 200);
  assert.equal(s.wire().title, 'Notification');
});

test('category inference and explicit normalization are unchanged', async (t) => {
  const s = await server(t);
  const cases = [
    [{ title: 'UAC: something' }, 'uac'],
    [{ title: 'Claude · tokenreset' }, 'usage'],
    [{ title: 'Claude · response' }, 'claude'],
    [{ title: 'anything else' }, 'other'],
    [{ title: 'x', body: 'Claude needs you' }, 'claude'],
    [{ title: 'x', category: '  ZeLLiJ ' }, 'zellij'],
    [{ title: 'UAC: x', category: '   ' }, 'uac'],
  ];
  for (const [body, expected] of cases) {
    assert.equal((await s.send({ ...body, silent: true })).status, 200, JSON.stringify(body));
    assert.equal((await s.history())[0].category, expected, JSON.stringify(body));
  }
});

// ---------------------------------------------------------------------------
// Bounds — refused, never coerced, and refused before send or write
// ---------------------------------------------------------------------------

test('boundary failures are refused before anything is sent or written', async (t) => {
  const s = await server(t);
  const refused = [
    [{ title: rep('a', 201) }, /^title exceeds 200 characters/],
    [{ title: 'x', body: rep('a', 2001) }, /^body exceeds 2000 characters/],
    [{ title: 'x', tag: rep('a', 201) }, /^tag exceeds 200 characters/],
    [{ title: 'x', category: rep('c', 25) }, /^category exceeds 24 characters/],
    [{ title: 'x', url: `/${rep('a', 2048)}` }, /^url exceeds 2048 characters/],
    [{ title: 7 }, /title must be a string/],
    [{ title: 'x', body: { a: 1 } }, /body must be a string/],
    [{ title: 'x', tag: 3 }, /tag must be a string/],
    [{ title: 'x', category: 5 }, /category must be a string/],
    [{ title: 'x', url: 5 }, /url must be a string/],
    [{ title: '\uD800' }, /title contains invalid Unicode/],
    [{ title: 'x', body: '\uDC00' }, /body contains invalid Unicode/],
    [{ title: 'x', tag: '\uD800' }, /tag contains invalid Unicode/],
    [{ title: 'x', category: '\uD800' }, /category contains invalid Unicode/],
    [{ title: 'x', url: '/\uD800' }, /url contains invalid Unicode/],
  ];
  for (const [body, re] of refused) {
    const r = await s.send(body);
    assert.equal(r.status, 400, `${JSON.stringify(body)} -> ${JSON.stringify(r.json)}`);
    assert.match(r.json.error, re);
  }
  assert.equal(s.sent().length, 0, 'no refused message may reach web-push');
  assert.equal(s.storedExists(), false,
    'a run of refusals must not have written a history file at all');

  // The limit itself is accepted — the refusal is one character past it.
  const ok = [
    { title: rep('a', 200) },
    { title: 'x', body: rep('a', 2000) },
    { title: 'x', tag: rep('a', 200) },
    { title: 'x', category: rep('c', 24) },
    { title: 'x', url: `/${rep('a', 2047)}` },
  ];
  for (const body of ok) assert.equal((await s.send(body)).status, 200, JSON.stringify(body).slice(0, 60));
  assert.equal(s.sent().length, ok.length);
});

test('the encoded frame bound catches what the per-field bounds allow', async (t) => {
  const s = await server(t);
  // Every field below is individually legal; three-byte characters push the
  // serialized frame past 8192 bytes anyway. This has to be checked on the
  // exact JSON handed to web-push, not on string lengths.
  const big = {
    title: rep('一', 200),
    body: rep('一', 2000),
    tag: rep('一', 200),
    url: `/${rep('a', 2047)}`,
  };
  const r = await s.send(big);
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.match(r.json.error, /exceeds 8192 bytes once encoded/);
  assert.equal(s.sent().length, 0);

  assert.equal((await s.send({ ...big, body: rep('一', 200) })).status, 200);
  assert.ok(Buffer.byteLength(s.sent()[0].payload, 'utf8') <= 8192);
});

test('ttl defaults to 3600 and otherwise must be an integer 1..86400', async (t) => {
  const s = await server(t);

  assert.equal((await s.send({ title: 'default' })).status, 200);
  assert.equal(s.opts().TTL, 3600);
  assert.equal(s.wire().exp - s.wire().t, 3600 * 1000);

  assert.equal((await s.send({ title: 'min', ttl: 1 })).status, 200);
  assert.equal(s.opts().TTL, 1);
  assert.equal(s.wire().exp - s.wire().t, 1000);

  assert.equal((await s.send({ title: 'max', ttl: 86400 })).status, 200);
  assert.equal(s.opts().TTL, 86400);

  const before = s.sent().length;
  for (const bad of [0, -1, 86401, 3.5, '3600', null, true, [], {}]) {
    const r = await s.send({ title: 'x', ttl: bad });
    assert.equal(r.status, 400, `ttl=${JSON.stringify(bad)} must be refused, not coerced`);
    assert.match(r.json.error, /ttl must be an integer between 1 and 86400 seconds/);
  }
  assert.equal(s.sent().length, before, 'a refused ttl must not have sent anything');
});

// ---------------------------------------------------------------------------
// URL safety — safe same-origin relative links only
// ---------------------------------------------------------------------------

test('safe same-origin relative links are kept verbatim', async (t) => {
  const s = await server(t);
  for (const url of ['/', '/index.html', '/a/b/c', '/x?y=1&z=2', '/x#frag', '/x?q=a%20b']) {
    assert.equal((await s.send({ title: 'x', url })).status, 200, url);
    assert.equal(s.wire().url, url, `${url} must survive to the wire`);
    assert.equal((await s.history())[0].url, url, `${url} must survive into history`);
  }
  for (const url of [undefined, null, '']) {
    assert.equal((await s.send({ title: 'x', url })).status, 200);
    assert.equal(s.wire().url, '/', 'an absent url still defaults to the app root');
  }
});

test('every way out of this origin is refused', async (t) => {
  const s = await server(t);
  const cases = [
    ['//evil.example/x', /protocol-relative/],
    ['///evil.example', /protocol-relative/],
    ['/\\evil.example', /backslash/],
    ['/\\/evil.example', /backslash/],
    ['https://evil.example/x', /same-origin path starting with/],
    ['http:/evil', /same-origin path starting with/],
    ['javascript:alert(1)', /same-origin path starting with/],
    ['relative/path', /same-origin path starting with/],
    [' /x', /same-origin path starting with/],
    ['/x\u000by', /control characters/],
    ['/x\ty', /control characters/],
    ['/\r\n/evil.example', /control characters/],
    ['/x\u0000y', /control characters/],
    ['/x%zz', /malformed percent-encoding/],
    ['/x?q=%e0%a4%a', /malformed percent-encoding/],
  ];
  for (const [url, re] of cases) {
    const r = await s.send({ title: 'x', url });
    assert.equal(r.status, 400, `${JSON.stringify(url)} -> ${JSON.stringify(r.json)}`);
    assert.match(r.json.error, re);
  }
  assert.equal(s.sent().length, 0);
});

// ---------------------------------------------------------------------------
// Approval capabilities — decided by the URL, never by the caller's category
// ---------------------------------------------------------------------------

const hasNo = (haystack, needle, what) => assert.equal(haystack.includes(needle), false, what);

test('a live capability rides live delivery and never reaches history', async (t) => {
  const s = await server(t);
  const arm = await s.arm();
  assert.equal(arm.ok, true);

  const r = await s.send({ title: 'Approve?', url: arm.path, category: 'uac' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(s.wire().url, arm.path, 'the phone must still get a working approve link');

  const row = (await s.history())[0];
  assert.equal(row.url, '/', 'a stripped capability link is not a replayable alert');
  assert.equal(row.sanitized, true, 'and it says so, rather than posing as a live link');
  assert.equal(row.id, s.wire().id);
  hasNo(JSON.stringify(await s.history()), arm.token, 'returned history must not carry the token');
  hasNo(JSON.stringify(await s.history()), arm.id, 'returned history must not carry the capability id');
  hasNo(s.storedRaw(), arm.token, 'messages.json must not carry the token');
});

test('REGRESSION: a spoofed category cannot smuggle a capability into history', async (t) => {
  // The pre-envelope server stripped the query only when category === 'uac'.
  // Any other category persisted the live one-time token into a log that the
  // whole network could GET without a token.
  const s = await server(t);
  const arm = await s.arm();
  for (const category of ['zellij', 'other', 'usage', 'claude', 'discord', undefined]) {
    const r = await s.send({ title: 'anything', url: arm.path, category });
    assert.equal(r.status, 200, `category=${category}: ${JSON.stringify(r.json)}`);
    const row = (await s.history())[0];
    assert.equal(row.url, '/', `category=${category}`);
    assert.equal(row.sanitized, true, `category=${category}`);
    if (category) assert.equal(row.category, category, 'the display bucket is still the caller\'s');
  }
  hasNo(JSON.stringify(await s.history()), arm.token, 'no spoofed category may leak the token');
  hasNo(s.storedRaw(), arm.token, 'and none may leak it to disk');
});

test('capability detection survives spelling, case and percent-encoding', async (t) => {
  const s = await server(t);
  const arm = await s.arm();
  const query = arm.path.slice(arm.path.indexOf('?'));
  const spellings = [
    '/approve', '/approve.html', '/APPROVE', '/Approve.HTML', '/approve/',
    '/approve%2F', '/appro%76e', '/%61pprove', '/approve/index.html',
    '/./approve', '/x/../approve',
  ];
  for (const base of spellings) {
    const r = await s.send({ title: 'x', url: base + query, category: 'zellij' });
    assert.equal(r.status, 200, `${base}: ${JSON.stringify(r.json)}`);
    const row = (await s.history())[0];
    assert.equal(row.url, '/', `${base} must be recognized as the approval page`);
    assert.equal(row.sanitized, true, base);
  }
  hasNo(JSON.stringify(await s.history()), arm.token, 'no spelling may leak the token');
  hasNo(s.storedRaw(), arm.token);
});

test('REGRESSION: an encoding chain that outruns the decoder fails closed', async (t) => {
  const s = await server(t);
  const arm = await s.arm();
  const query = arm.path.slice(arm.path.indexOf('?'));
  const wrap = (n) => {
    let p = '/approve';
    for (let i = 0; i < n; i += 1) p = encodeURIComponent(p);
    return `/${p}${query}`;
  };

  // Inside the decode budget: still recognized as the approval page.
  const deep = await s.send({ title: 'x', url: wrap(4), category: 'zellij' });
  assert.equal(deep.status, 200, JSON.stringify(deep.json));
  const row = (await s.history())[0];
  assert.equal(row.url, '/', 'four layers of encoding still resolve to the approval page');
  assert.equal(row.sanitized, true);

  // Past it: the old loop stopped after three decodes and reported the still
  // changing string as "not the approval page", which kept the query.
  const past = await s.send({ title: 'x', url: wrap(12), category: 'zellij' });
  assert.equal(past.status, 400, JSON.stringify(past.json));
  assert.match(past.json.error, /malformed percent-encoding/);

  hasNo(JSON.stringify(await s.history()), arm.token, 'no depth may leak the token');
  hasNo(s.storedRaw(), arm.token);
});

test('REGRESSION: decoded separators, control chars and folding cannot hide /approve', async (t) => {
  const s = await server(t);
  const arm = await s.arm();
  const query = arm.path.slice(arm.path.indexOf('?'));

  // Spellings that only become the approval page after decoding: each must be
  // recognized (200 + a scrubbed row), never treated as an ordinary deep link.
  const recognized = [
    '/%2fapprove',        // decoded separator
    '/x/%2e%2e/approve',  // encoded dot segments
    '/%5capprove',        // decoded backslash
    '/ａpprove',      // fullwidth a, folded by NFKC
    '/approve%2f',
  ];
  for (const base of recognized) {
    const r = await s.send({ title: 'x', url: base + query, category: 'zellij' });
    assert.equal(r.status, 200, `${base} -> ${JSON.stringify(r.json)}`);
    const row = (await s.history())[0];
    assert.equal(row.url, '/', `${base} must be recognized as the approval page`);
    assert.equal(row.sanitized, true, base);
  }

  // A control character that only exists once decoded means the URL parser,
  // the static handler and a human do not agree on the path: undecidable.
  const before = s.sent().length;
  for (const base of ['/appro%09ve', '/%0aapprove', '/approve%00']) {
    const r = await s.send({ title: 'x', url: base + query, category: 'zellij' });
    assert.equal(r.status, 400, `${base} -> ${JSON.stringify(r.json)}`);
    assert.match(r.json.error, /malformed percent-encoding/);
  }
  assert.equal(s.sent().length, before, 'an undecidable path must not reach web-push');

  hasNo(JSON.stringify(await s.history()), arm.token);
  hasNo(s.storedRaw(), arm.token);
});

test('REGRESSION: a decided approval no longer authorizes a capability push', async (t) => {
  // /api/uac/decide is single-use. A second push for the same prompt would put
  // a spent token back in transit for a tap target that can only answer
  // "already".
  const s = await server(t);
  const arm = await s.arm();
  assert.equal((await s.send({ title: 'Approve?', url: arm.path })).status, 200);

  assert.equal((await s.decide(arm.id, 'approve')).status, 200);

  const again = await s.send({ title: 'Approve?', url: arm.path });
  assert.equal(again.status, 400, JSON.stringify(again.json));
  assert.match(again.json.error, /not valid or no longer pending/);
  assert.equal(s.sent().length, 1, 'the spent capability must not reach web-push');
  hasNo(s.storedRaw(), arm.token);

  // A denied prompt is spent the same way.
  const arm2 = await s.arm();
  assert.equal((await s.decide(arm2.id, 'deny')).status, 200);
  const denied = await s.send({ title: 'Approve?', url: arm2.path });
  assert.equal(denied.status, 400, JSON.stringify(denied.json));
  assert.match(denied.json.error, /not valid or no longer pending/);
  hasNo(s.storedRaw(), arm2.token);
});

test('unrecognized or dead capability forms fail closed on live delivery', async (t) => {
  const s = await server(t);
  const arm = await s.arm();
  const bad = [
    [`/approve?id=${arm.id}`, /malformed/],
    [`/approve?t=${arm.token}`, /malformed/],
    [`/approve?id=${arm.id}&t=${arm.token}&extra=1`, /malformed/],
    [`/approve?id=${arm.id}&id=${arm.id}&t=${arm.token}`, /malformed/],
    [`/approve?id=${arm.id}&t=${arm.token}%20x`, /malformed/],
    [`/approve#id=${arm.id}&t=${arm.token}`, /malformed/],
    [`/approve?id=${arm.id}&t=${arm.token}#f`, /malformed/],
    ['/approve?id=nope&t=nope', /not valid or no longer pending/],
    [`/approve?id=${arm.id}&t=wrongtokenwrongtokenwrong`, /not valid or no longer pending/],
  ];
  for (const [url, re] of bad) {
    const r = await s.send({ title: 'x', url, category: 'uac' });
    assert.equal(r.status, 400, `${url} -> ${JSON.stringify(r.json)}`);
    assert.match(r.json.error, re);
  }
  assert.equal(s.sent().length, 0, 'a refused capability must not reach web-push');
  assert.equal(s.storedExists(), false, 'nor history');

  // The same link, once the prompt is gone, is refused rather than pushed dead.
  assert.equal((await s.send({ title: 'x', url: arm.path })).status, 200);
  await s.clear(arm.id);
  const dead = await s.send({ title: 'x', url: arm.path });
  assert.equal(dead.status, 400);
  assert.match(dead.json.error, /not valid or no longer pending/);
  assert.equal(s.sent().length, 1);
  assert.equal((await s.history()).length, 1);
});

test('a silent event keeps a stale capability out of everything and still logs', async (t) => {
  // The watcher logs the prompt's outcome after the prompt is gone, sometimes
  // with the original link. There is no wire for a silent event, so refusing
  // would only lose a harmless row: the row is kept, the capability is dropped.
  const s = await server(t);
  const arm = await s.arm();
  await s.clear(arm.id);

  const r = await s.send({ title: 'UAC · denied', url: arm.path, category: 'uac', silent: true });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(s.sent().length, 0, 'still no fanout');
  const row = (await s.history())[0];
  assert.equal(row.url, '/');
  assert.equal(row.sanitized, true);
  hasNo(s.storedRaw(), arm.token);

  // A bare approval path carries nothing to strip and stays useful.
  await s.send({ title: 'UAC · approved', url: '/approve', category: 'uac', silent: true });
  const bare = (await s.history())[0];
  assert.equal(bare.url, '/approve');
  assert.equal(bare.sanitized, undefined);
});

test('exp and the push TTL never outlive the pending approval', async (t) => {
  const s = await server(t);
  const arm = await s.arm();
  assert.equal(arm.ttlMs, 120000);

  // Default TTL is 3600s, but the prompt only lives for arm.ttlMs.
  assert.equal((await s.send({ title: 'x', url: arm.path })).status, 200);
  const w = s.wire();
  assert.ok(w.exp - w.t <= arm.ttlMs, `exp window ${w.exp - w.t}ms must be <= ${arm.ttlMs}ms`);
  assert.ok(w.exp - w.t > arm.ttlMs - 5000, `exp window ${w.exp - w.t}ms is implausibly short`);
  assert.ok(s.opts().TTL >= 1 && s.opts().TTL <= arm.ttlMs / 1000,
    `push TTL ${s.opts().TTL}s must be clamped to the pending window`);

  // A pending window longer than the requested TTL must not extend the envelope.
  assert.equal((await s.send({ title: 'x', url: arm.path, ttl: 5 })).status, 200);
  assert.equal(s.wire().exp - s.wire().t, 5000);
  assert.equal(s.opts().TTL, 5);
});

test('a live token in any other field is refused before send or write', async (t) => {
  const s = await server(t);
  const arm = await s.arm();
  for (const body of [
    { title: `UAC ${arm.token}` },
    { title: 'x', body: `tap /approve?id=${arm.id}&t=${arm.token}` },
    { title: 'x', tag: arm.token },
    { title: 'x', url: `/not-approve?id=${arm.id}&t=${arm.token}` },
  ]) {
    const r = await s.send(body);
    assert.equal(r.status, 400, `${JSON.stringify(body).slice(0, 60)} -> ${JSON.stringify(r.json)}`);
    assert.match(r.json.error, /carries live approval material/);
  }
  assert.equal(s.sent().length, 0);
  assert.equal(s.storedExists(), false);
});

// ---------------------------------------------------------------------------
// History already on disk
// ---------------------------------------------------------------------------

test('legacy history is scrubbed in memory and on the next ordinary write', async (t) => {
  const LEAKED = 'leakedTokenABC123';
  const legacy = [
    // written while the strip keyed on the caller's category
    { id: 'old1', time: '2026-01-01T00:00:00.000Z', title: 'Approve?', url: `/approve?id=OLD&t=${LEAKED}`, category: 'zellij' },
    { id: 'old2', time: '2026-01-01T00:00:01.000Z', title: 'Approve?', url: `/approve.html?id=OLD&t=${LEAKED}`, category: 'uac' },
    { id: 'old3', time: '2026-01-01T00:00:02.000Z', title: 'Relay', url: `https://croze.example:8093/approve?id=OLD&t=${LEAKED}`, category: 'other' },
    { id: 'old4', time: '2026-01-01T00:00:03.000Z', title: 'Deep link', url: '/zellij/x?name=work', category: 'other' },
    { id: 'old5', time: '2026-01-01T00:00:04.000Z', title: 'Outcome', url: '/approve', category: 'uac' },
    { id: 'old6', time: '2026-01-01T00:00:05.000Z', title: 'No url', category: 'other' },
  ];
  const s = await server(t, { legacyMessages: legacy });

  const before = await s.history();
  hasNo(JSON.stringify(before), LEAKED,
    'returned history must be scrubbed even though it predates this rule');
  const byId = Object.fromEntries(before.map((m) => [m.id, m]));
  assert.equal(byId.old1.url, '/');
  assert.equal(byId.old1.sanitized, true);
  assert.equal(byId.old1.category, 'zellij', 'nothing else about the row moves');
  assert.equal(byId.old1.title, 'Approve?');
  assert.equal(byId.old2.url, '/');
  assert.equal(byId.old3.url, '/', 'an absolute legacy approve link is scrubbed too');
  assert.equal(byId.old4.url, '/zellij/x?name=work', 'a harmless deep link keeps its URL');
  assert.equal(byId.old4.sanitized, undefined);
  assert.equal(byId.old5.url, '/approve', 'a harmless outcome row keeps its path');
  assert.equal(byId.old6.url, undefined);

  // Booting is not a reason to rewrite protected data...
  assert.ok(s.storedRaw().includes(LEAKED),
    'the scrub is in memory; no write happens just because the server started');

  // ...but the next ordinary write persists the scrubbed array.
  assert.equal((await s.send({ title: 'a normal message' })).status, 200);
  hasNo(s.storedRaw(), LEAKED, 'the next normal write must persist the scrubbed history');
  assert.equal(s.stored().length, legacy.length + 1);
});

test('REGRESSION: a messages.json holding valid JSON of the wrong type still serves', async (t) => {
  // The sanitizer returned a bare [] for a non-array while the caller read
  // `.rows` off it, so `messages` became undefined and every history read and
  // every send afterwards threw — on a file that parsed perfectly well.
  const s = await server(t, { legacyMessages: { rows: [{ id: 'not-a-log' }] } });
  assert.deepEqual(await s.history(), [], 'an unusable log reads as empty, never as undefined');

  const r = await s.send({ title: 'after the bad file' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const history = await s.history();
  assert.equal(history.length, 1);
  assert.equal(history[0].id, r.json.id);
  assert.equal(s.stored().length, 1, 'and the next write replaces the file with a real log');
});

test('REGRESSION: legacy capability forms are scrubbed without any pending state', async (t) => {
  // pendingUac is empty on every boot, so a rule that asked "is this token
  // still live?" would scrub nothing here — which is precisely the case these
  // rows exist for. The decision is the URL's shape alone.
  const LEAKED = 'legacyTokenZZZ9';
  const at = (n) => `2026-01-01T00:00:0${n}.000Z`;
  const legacy = [
    { id: 'g1', time: at(0), title: 'Approve?', body: `tap /approve?id=OLD&t=${LEAKED} to allow`, url: '/', category: 'uac' },
    { id: 'g2', time: at(1), title: 'Approve?', url: `/appro%76e?id=OLD&t=${LEAKED}`, category: 'zellij' },
    { id: 'g3', time: at(2), title: 'Approve?', url: `/%2fapprove?id=OLD&t=${LEAKED}`, category: 'other' },
    { id: 'g4', time: at(3), title: 'Approve?', url: `/approve?id=OLD&t=${LEAKED}#f`, category: 'other' },
    { id: 'g5', time: at(4), title: 'Approve?', url: `/approve#id=OLD&t=${LEAKED}`, category: 'other' },
    { id: 'g6', time: at(5), title: 'Approve?', url: `/x%zz?id=OLD&t=${LEAKED}`, category: 'other' },
    { id: 'g7', time: at(6), title: 'Approve?', tag: `/approve?id=OLD&t=${LEAKED}`, url: '/', category: 'other' },
    { id: 'g8', time: at(7), title: 'Build done', body: 'see /logs?run=3 for details', url: '/logs?run=3', category: 'other' },
    { id: 'g9', time: at(8), title: 'Discount', body: 'up to 50%? maybe', url: '/sale', category: 'other' },
  ];
  const s = await server(t, { legacyMessages: legacy });

  const pending = await call(s.base, 'GET', '/api/uac/pending', { headers: { 'X-Token': TOKEN } });
  assert.deepEqual(pending.json, [], 'a restart really has cleared every pending token');

  const rows = await s.history();
  hasNo(JSON.stringify(rows), LEAKED, 'no legacy form may survive into the returned history');
  const byId = Object.fromEntries(rows.map((m) => [m.id, m]));
  for (const id of ['g2', 'g3', 'g4', 'g5']) {
    assert.equal(byId[id].url, '/', `${id} url`);
    assert.equal(byId[id].sanitized, true, `${id} says it was scrubbed`);
  }
  assert.equal(byId.g1.body, 'tap / to allow', 'a capability in body text is replaced, not deleted');
  assert.equal(byId.g1.sanitized, true);
  assert.equal(byId.g6.url, '/x%zz', 'an unreadable path keeps its path and loses its query');
  assert.equal(byId.g7.tag, '/', 'a capability parked in tag is scrubbed too');
  assert.equal(byId.g8.url, '/logs?run=3', 'an ordinary deep link is untouched');
  assert.equal(byId.g8.body, 'see /logs?run=3 for details');
  assert.equal(byId.g8.sanitized, undefined);
  assert.equal(byId.g9.body, 'up to 50%? maybe', 'ordinary prose is not scrubbed by a stray %');
  assert.equal(byId.g9.sanitized, undefined);

  assert.equal((await s.send({ title: 'a normal message' })).status, 200);
  hasNo(s.storedRaw(), LEAKED, 'and the next ordinary write persists the scrubbed log');
});

// ---------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------

test('notification content and capabilities never reach the server log', async (t) => {
  const s = await server(t);
  const arm = await s.arm();
  const SECRET_TITLE = 'zzTITLEzz';
  const SECRET_BODY = 'zzBODYzz';
  await s.send({ title: SECRET_TITLE, body: SECRET_BODY, url: arm.path, category: 'uac' });
  await s.send({ title: SECRET_TITLE, body: SECRET_BODY, url: '/deep/zzURLzz', silent: true });
  await new Promise((r) => setTimeout(r, 150));

  const log = s.log();
  assert.ok(log.includes(s.wire().id) || log.includes('[send]'), 'the send line still exists');
  hasNo(log, SECRET_TITLE, 'a title must not be logged');
  hasNo(log, SECRET_BODY, 'a body must not be logged');
  hasNo(log, 'zzURLzz', 'a link must not be logged');
  hasNo(log, arm.token, 'a capability token must never be logged');
});

test('malformed legacy rows do not break history or new delivery', async (t) => {
  const s = await server(t, { legacyMessages: [null, false, 4, [], { id: 'kept', title: 'fixture', body: '', url: '/', category: 'other' }] });
  const history = await s.history();
  assert.equal(history.length, 1);
  assert.equal(history[0].id, 'kept');
  const result = await s.send({ title: 'still delivers' });
  assert.equal(result.status, 200);
  assert.equal(s.sent().length, 1);
});

test('REGRESSION: a non-positive /api/messages limit falls back to the default', async (t) => {
  // `limit=-5` used to become messages.slice(5): the five OLDEST rows dropped,
  // everything else returned. Invalid or non-positive limits mean "default".
  const s = await server(t, { legacyMessages: [1, 2, 3, 4, 5, 6, 7].map((i) => (
    { id: `row${i}`.padEnd(16, '_'), title: `r${i}`, body: '', url: '/', category: 'other' })) });
  const rows = async (q) => (await call(s.base, 'GET', `/api/messages${q}`, { headers: s.dash() })).json.map((m) => m.id);
  const all = await rows('');
  assert.equal(all.length, 7);
  assert.deepEqual(await rows('?limit=-5'), all);
  assert.deepEqual(await rows('?limit=0'), all);
  assert.deepEqual(await rows('?limit=x'), all);
  assert.deepEqual(await rows('?limit=2'), all.slice(0, 2));
});

test('channels limit an event to one delivery lane and are refused when malformed', async (t) => {
  const s = await server(t);
  assert.deepEqual((await call(s.base, 'GET', '/health')).json.channels, ['webpush', 'native']);
  const before = s.sent().length;
  const nativeOnly = await s.send({ title: 'desk', body: 'native only', channels: ['native'] });
  assert.equal(nativeOnly.status, 200, JSON.stringify(nativeOnly.json));
  assert.equal(nativeOnly.json.total, 0, 'a native-only event never reaches Web Push');
  assert.equal(s.sent().length, before);
  assert.deepEqual((await s.history())[0].channels, ['native']);

  const web = await s.send({ title: 'desk', body: 'web only', channels: ['webpush'] });
  assert.equal(web.json.total, 1);
  assert.deepEqual((await s.history())[0].channels, ['webpush']);

  await s.send({ title: 'both', channels: ['native', 'webpush'] });
  assert.equal((await s.history())[0].channels, undefined, 'every lane is the ordinary row');
  for (const channels of [[], ['sms'], ['native', 'native'], 'native', [1]]) {
    const r = await s.send({ title: 'bad', channels });
    assert.equal(r.status, 400, JSON.stringify(channels));
  }
});
