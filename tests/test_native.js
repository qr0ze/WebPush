'use strict';
// Native receiver lane tests (wp-9pt).
//
// Two harnesses, on purpose:
//
//   lane()    attaches native.js to a bare http.Server in this process, so the
//             heartbeat, pong deadline and state poll can run on injected short
//             clocks and the buffered-byte cap can be pushed synchronously.
//             Production keeps its 60s/30s/5s constants; nothing here weakens
//             them, the test passes its own.
//   spawned() runs the REAL server.js as a child on a scratch loopback port with
//             a scratch DATA_DIR and web-push replaced by a recorder, so the
//             actual wiring — the require, the upgrade on the existing listener,
//             the /send hook before the awaited fanout, the express diagnostic
//             route — is exercised end to end.
//
// Nothing here touches data/, a real subscription, a real device or the network:
// the only subscription is a stub endpoint on a closed loopback port and the
// only credentials are generated per test into a temp directory.
//
// Run: node --test tests/test_native.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { once } = require('events');
const { execFileSync, spawn } = require('child_process');
const { WebSocket } = require('ws');

const native = require('../native');
const { attachNative, loadState, isReplayable, looksSensitive, LIMITS } = native;

const SERVER = path.join(__dirname, '..', 'server.js');
const STUB_ENDPOINT = 'https://127.0.0.1:9/stub-must-not-be-reached';

// A canonical receive credential: 32 random bytes, base64url, 43 characters.
const newToken = () => crypto.randomBytes(32).toString('base64url');
const newReceiverId = () => crypto.randomBytes(8).toString('hex');
const digestOf = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const { port } = srv.address();
    srv.close(() => resolve(port));
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One enrolled receiver, ready to write into a state file.
function receiver({ enabled = true, token = newToken(), id = newReceiverId() } = {}) {
  return { token, entry: { id, token_sha256: digestOf(token), enabled } };
}

function writeState(file, doc, mode = 0o600) {
  fs.writeFileSync(file, typeof doc === 'string' ? doc : JSON.stringify(doc, null, 2));
  fs.chmodSync(file, mode);
}

const stateDoc = (...entries) => ({ schema: 1, receivers: entries });

// A history row shaped exactly like server.js writes one.
let rowSeq = 0;
function row(over = {}) {
  rowSeq += 1;
  const t = Date.now() - (1000 - rowSeq);
  return {
    id: crypto.randomBytes(12).toString('base64url'),
    time: new Date(t).toISOString(),
    t,
    exp: t + 3600 * 1000,
    title: `row ${rowSeq}`,
    body: 'body',
    url: '/',
    category: 'other',
    delivered: 1,
    total: 1,
    ...over,
  };
}

// --- harness: native.js on a bare http server, with injectable clocks ---------
async function lane(t, { messages = [], state = null, mode = 0o600, timing = {}, canReplay } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webpush-native-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  const stateFile = path.join(dataDir, 'native-receivers.json');
  if (state !== null) writeState(stateFile, state, mode);

  const sendToken = newToken();
  let history = messages;

  // Minimal express-shaped response, so the diagnostic handler is exercised with
  // the same calls server.js gives it.
  const shim = (res) => ({
    status(code) { res.statusCode = code; return this; },
    json(obj) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(obj));
      return this;
    },
  });

  const logs = [];
  let lane_;
  const server = http.createServer((req, res) => {
    if (req.url.split('?')[0] === '/api/native/receipts') return lane_.receipts(req, shim(res));
    res.statusCode = 404;
    return res.end();
  });
  lane_ = attachNative({
    server,
    dataDir,
    sendToken,
    history: () => history,
    log: (line) => logs.push(String(line)),
    timing,
    ...(canReplay ? { canReplay } : {}),
  });
  const port = await freePort();
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');

  t.after(() => {
    lane_.close();
    try { server.close(); } catch { /* already closing */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  return {
    port,
    dataDir,
    stateFile,
    sendToken,
    logs,
    native: lane_,
    setHistory(rows) { history = rows; },
    setState(doc, m = 0o600) { writeState(stateFile, doc, m); },
    dropState() { fs.rmSync(stateFile, { force: true }); },
    async diagnostics(headers) {
      const res = await fetch(`http://127.0.0.1:${port}/api/native/receipts`, {
        headers, signal: AbortSignal.timeout(4000),
      });
      return { status: res.status, json: await res.json().catch(() => null) };
    },
  };
}

// --- raw handshake: total control over the request headers -------------------
// The refusals below are properties of headers a WebSocket client library will
// not let you send (a duplicated Authorization, a query string, an Origin), so
// they are written by hand.
function rawUpgrade(port, { target = '/api/native/stream', headers = [] } = {}) {
  return new Promise((resolve) => {
    let out = '';
    const finish = () => resolve((out.split('\r\n')[0] || '').trim());
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write([
        `GET ${target} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`,
        'Sec-WebSocket-Version: 13',
        ...headers,
        '', '',
      ].join('\r\n'));
    });
    sock.setTimeout(4000, () => { sock.destroy(); finish(); });
    sock.on('data', (d) => {
      out += d;
      if (out.includes('\r\n\r\n')) { sock.destroy(); finish(); }
    });
    sock.on('close', finish);
    sock.on('error', finish);
  });
}

const authHeader = (token) => `Authorization: Bearer ${token}`;
const PROTO_HEADER = 'Sec-WebSocket-Protocol: croze-push.v1';

// --- real client -------------------------------------------------------------
function client(port, token, { cursor = null, headers = {} } = {}) {
  const h = { ...headers };
  if (token !== null) h.Authorization = `Bearer ${token}`;
  if (cursor !== null) h['X-Last-Event-ID'] = cursor;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/native/stream`, ['croze-push.v1'], { headers: h });
  const frames = [];
  const closes = [];
  ws.on('message', (data, isBinary) => {
    if (isBinary) { frames.push({ __binary: true }); return; }
    try { frames.push(JSON.parse(data.toString('utf8'))); } catch { frames.push({ __unparseable: true }); }
  });
  ws.on('close', (code, reason) => closes.push({ code, reason: reason.toString() }));
  ws.on('error', () => {});
  return {
    ws,
    frames,
    closes,
    open: () => once(ws, 'open'),
    closed: () => (closes.length ? Promise.resolve(closes[0]) : once(ws, 'close').then(() => closes[0])),
    send: (obj) => ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)),
    async until(pred, ms = 4000) {
      const deadline = Date.now() + ms;
      for (;;) {
        const hit = frames.find(pred);
        if (hit) return hit;
        if (Date.now() > deadline) {
          throw new Error(`no matching frame in ${ms}ms; saw ${JSON.stringify(frames)}`);
        }
        await sleep(20);
      }
    },
    // hello + optional gap + envelopes + caught-up
    async caughtUp(ms = 4000) {
      await this.until((f) => f.type === 'caught-up', ms);
      return frames.slice();
    },
  };
}

const metas = (frames) => frames.filter((f) => typeof f.type === 'string');
const envelopes = (frames) => frames.filter((f) => f.type === undefined);

// ===========================================================================
// State file: exact shape, private mode, real owner, or the lane is off
// ===========================================================================

test('a missing receiver file disables the native lane without an error', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webpush-native-state-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = loadState(path.join(dir, 'native-receivers.json'));
  assert.equal(s.ok, true);
  assert.equal(s.present, false);
  assert.equal(s.receivers.size, 0);
});

test('every malformed, permissive or foreign receiver file fails closed', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webpush-native-state-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'native-receivers.json');
  const r = receiver();
  const other = receiver();

  const cases = [
    ['not JSON at all', 'nope{', 0o600, 'invalid-json'],
    ['a JSON array', [], 0o600, 'not-an-object'],
    ['a bare string', '"hello"', 0o600, 'not-an-object'],
    ['an extra top-level key', { ...stateDoc(r.entry), note: 'x' }, 0o600, 'unknown-fields'],
    ['a missing schema', { receivers: [] }, 0o600, 'unknown-fields'],
    ['a future schema', { schema: 2, receivers: [] }, 0o600, 'unknown-schema'],
    ['receivers that is not an array', { schema: 1, receivers: {} }, 0o600, 'receivers-not-an-array'],
    ['a ninth receiver', stateDoc(...Array.from({ length: 9 }, () => receiver().entry)), 0o600, 'too-many-receivers'],
    ['an extra receiver key', stateDoc({ ...r.entry, label: 'pixel' }), 0o600, 'receiver-unknown-fields'],
    ['a plaintext token instead of a digest', stateDoc({ id: r.entry.id, token_sha256: r.token, enabled: true }), 0o600, 'receiver-bad-digest'],
    ['an uppercase digest', stateDoc({ ...r.entry, token_sha256: r.entry.token_sha256.toUpperCase() }), 0o600, 'receiver-bad-digest'],
    ['a short handle', stateDoc({ ...r.entry, id: 'abc' }), 0o600, 'receiver-bad-id'],
    ['an uppercase handle', stateDoc({ ...r.entry, id: r.entry.id.toUpperCase() }), 0o600, 'receiver-bad-id'],
    ['a string enabled flag', stateDoc({ ...r.entry, enabled: 'true' }), 0o600, 'receiver-bad-enabled'],
    ['a repeated handle', stateDoc(r.entry, { ...other.entry, id: r.entry.id }), 0o600, 'duplicate-receiver'],
    ['a shared digest', stateDoc(r.entry, { ...other.entry, token_sha256: r.entry.token_sha256 }), 0o600, 'duplicate-receiver'],
    ['a group-readable file', stateDoc(r.entry), 0o640, 'not-private'],
    ['a world-readable file', stateDoc(r.entry), 0o644, 'not-private'],
    ['a writable-by-all file', stateDoc(r.entry), 0o606, 'not-private'],
  ];
  for (const [name, doc, mode, reason] of cases) {
    writeState(file, doc, mode);
    const s = loadState(file);
    assert.equal(s.ok, false, `${name} should have failed closed`);
    assert.equal(s.reason, reason, name);
    assert.equal(s.receivers.size, 0, name);
  }

  // Over the size bound, with otherwise perfect contents.
  writeState(file, { schema: 1, receivers: [{ ...r.entry }] }, 0o600);
  fs.writeFileSync(file, `${' '.repeat(LIMITS.stateBytes + 1)}{}`);
  fs.chmodSync(file, 0o600);
  assert.equal(loadState(file).reason, 'too-large');

  // A symlink pointing at a perfectly valid file is refused by O_NOFOLLOW at
  // the open itself, so it never becomes a readable descriptor at all.
  const real = path.join(dir, 'real.json');
  writeState(real, stateDoc(r.entry), 0o600);
  const link = path.join(dir, 'link.json');
  fs.symlinkSync(real, link);
  assert.equal(loadState(link).ok, false);
  assert.equal(loadState(link).reason, 'symlink');
  // ...and neither is a directory with the right name.
  const asDir = path.join(dir, 'dir.json');
  fs.mkdirSync(asDir);
  assert.equal(loadState(asDir).reason, 'not-a-regular-file');
});

test('a well-formed file enrolls exactly what it names and nothing more', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webpush-native-state-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'native-receivers.json');
  const a = receiver();
  const b = receiver({ enabled: false });
  writeState(file, stateDoc(a.entry, b.entry), 0o600);
  const s = loadState(file);
  assert.equal(s.ok, true);
  assert.equal(s.receivers.size, 2);
  assert.equal(s.receivers.get(a.entry.id).enabled, true);
  assert.equal(s.receivers.get(b.entry.id).enabled, false);
  // Only the digest is ever held; the file never carried the credential.
  assert.equal(s.receivers.get(a.entry.id).digestHex, digestOf(a.token));
  assert.equal(fs.readFileSync(file, 'utf8').includes(a.token), false);
});

// ===========================================================================
// Reading the enrollment: one descriptor, bounded, and never twice through the
// path. Each case below is a race a stat-then-readFile pair loses; the hooks
// are synchronous, scoped to the single loadState call and always restored.
// ===========================================================================

// Swap one fs function for exactly the duration of one synchronous call.
function withPatch(obj, name, patcher, fn) {
  const real = obj[name];
  obj[name] = patcher(real);
  try { return fn(); } finally { obj[name] = real; }
}

function stateDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webpush-native-race-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, 'native-receivers.json') };
}

// A private 0600 file holding exactly this text, with no formatting added.
function writeRaw(file, text) {
  fs.writeFileSync(file, text);
  fs.chmodSync(file, 0o600);
}

test('a symlink swapped in at the instant of the open is refused, not followed', (t) => {
  const { dir, file } = stateDir(t);
  const r = receiver();
  const elsewhere = path.join(dir, 'perfectly-valid.json');
  writeState(elsewhere, stateDoc(r.entry), 0o600);

  // The baseline: a real enrollment at this path loads.
  writeState(file, stateDoc(r.entry), 0o600);
  assert.equal(loadState(file).ok, true);

  // Now the swap lands after every check a stat-first reader could have made,
  // in the last moment before the descriptor exists. O_NOFOLLOW refuses it.
  const raced = withPatch(fs, 'openSync', (real) => function (...a) {
    fs.rmSync(file, { force: true });
    fs.symlinkSync(elsewhere, file);
    return real.apply(this, a);
  }, () => loadState(file));
  assert.equal(raced.ok, false);
  assert.equal(raced.reason, 'symlink');
  assert.equal(raced.receivers.size, 0);
});

test('a FIFO at the enrollment path is refused without parking the process', (t) => {
  const { file } = stateDir(t);
  try {
    execFileSync('mkfifo', ['-m', '600', file], { stdio: 'ignore' });
  } catch {
    t.skip('mkfifo is unavailable here');
    return;
  }
  // Nothing will ever write to this FIFO. A blocking open would still be inside
  // loadState when this test timed out; O_NONBLOCK returns a descriptor that
  // fstat then refuses for what it is.
  const started = Date.now();
  const s = loadState(file);
  const elapsed = Date.now() - started;
  assert.equal(s.ok, false);
  assert.equal(s.reason, 'not-a-regular-file');
  assert.ok(elapsed < 2000, `loadState blocked for ${elapsed}ms on a FIFO`);
});

test('a file that grows under the read is refused, never truncated into new JSON', (t) => {
  const { file } = stateDir(t);
  const r = receiver();
  writeRaw(file, JSON.stringify(stateDoc(r.entry)));
  assert.equal(loadState(file).ok, true);

  // The file passes the size check and then grows past the bound before the
  // bytes are taken. Reading one byte past the limit is what notices.
  const grown = withPatch(fs, 'readSync', (real) => function (...a) {
    fs.appendFileSync(file, ' '.repeat(LIMITS.stateBytes));
    return real.apply(this, a);
  }, () => loadState(file));
  assert.equal(grown.ok, false);
  assert.equal(grown.reason, 'too-large');
});

test('content rewritten under the read is refused as an incoherent snapshot', (t) => {
  const { file } = stateDir(t);
  const a = receiver();
  const b = receiver();
  const docA = JSON.stringify(stateDoc(a.entry));
  const docB = JSON.stringify(stateDoc(b.entry));
  // Same length, same inode, same mode: only comparing the descriptor's stat
  // before and after the read can tell these two apart.
  assert.equal(docA.length, docB.length);
  writeRaw(file, docA);
  assert.equal(loadState(file).receivers.has(a.entry.id), true);

  let done = false;
  const mutated = withPatch(fs, 'readSync', (real) => function (...args) {
    const n = real.apply(this, args);
    if (!done) { done = true; writeRaw(file, docB); }
    return n;
  }, () => loadState(file));
  assert.equal(mutated.ok, false);
  assert.equal(mutated.reason, 'mutated');
  assert.equal(mutated.receivers.size, 0);
});

test('another file renamed onto the path under the read is refused', (t) => {
  const { dir, file } = stateDir(t);
  const mine = receiver();
  const theirs = receiver();
  writeRaw(file, JSON.stringify(stateDoc(mine.entry)));
  const decoy = path.join(dir, 'decoy.json');
  writeRaw(decoy, JSON.stringify(stateDoc(theirs.entry)));

  let done = false;
  const swapped = withPatch(fs, 'readSync', (real) => function (...args) {
    const n = real.apply(this, args);
    if (!done) { done = true; fs.renameSync(decoy, file); }
    return n;
  }, () => loadState(file));
  assert.equal(swapped.ok, false);
  // Renaming over the name unlinks the enrolled inode, and dropping a link
  // moves that inode's ctime — so the descriptor's own before/after comparison
  // is what refuses this one, before the pathname check is even reached. The
  // outcome that matters is that the decoy's receiver is never enrolled.
  assert.equal(swapped.reason, 'mutated');
  assert.equal(swapped.receivers.size, 0);
});

test('the enrollment being unlinked under the read is refused', (t) => {
  const { file } = stateDir(t);
  const r = receiver();
  writeRaw(file, JSON.stringify(stateDoc(r.entry)));
  let done = false;
  const gone = withPatch(fs, 'readSync', (real) => function (...args) {
    const n = real.apply(this, args);
    if (!done) { done = true; fs.rmSync(file, { force: true }); }
    return n;
  }, () => loadState(file));
  // Fails closed for the native lane, and is NOT read as "absent": the bytes in
  // hand can no longer be attributed to the enrollment path.
  assert.equal(gone.ok, false);
  assert.equal(gone.reason, 'mutated');
  assert.equal(gone.present, true);
});

test('the path naming a different file under the read is refused', (t) => {
  // The one swap that leaves the enrolled inode completely untouched: the
  // enrollment is reached through a symlinked directory, and the directory link
  // is re-pointed mid-read. Nothing about the open descriptor changes — only
  // the answer to "does this pathname still name the file I am reading?".
  const { dir, file: unused } = stateDir(t);
  void unused;
  const mine = receiver();
  const theirs = receiver();
  for (const [leaf, r] of [['v1', mine], ['v2', theirs]]) {
    fs.mkdirSync(path.join(dir, leaf));
    writeRaw(path.join(dir, leaf, 'native-receivers.json'), JSON.stringify(stateDoc(r.entry)));
  }
  const current = path.join(dir, 'current');
  fs.symlinkSync(path.join(dir, 'v1'), current);
  const file = path.join(current, 'native-receivers.json');

  // O_NOFOLLOW constrains the final component only, so this ordinary path loads.
  const before = loadState(file);
  assert.equal(before.ok, true);
  assert.equal(before.receivers.has(mine.entry.id), true);

  let done = false;
  const swapped = withPatch(fs, 'readSync', (real) => function (...args) {
    const n = real.apply(this, args);
    if (!done) {
      done = true;
      fs.rmSync(current);
      fs.symlinkSync(path.join(dir, 'v2'), current);
    }
    return n;
  }, () => loadState(file));
  assert.equal(swapped.ok, false);
  assert.equal(swapped.reason, 'path-changed');
  assert.equal(swapped.receivers.size, 0);
});

// ===========================================================================
// The upgrade: exactly one bearer header, nothing else, no query, no ambient auth
// ===========================================================================

test('the upgrade refuses every wrong path, header shape and credential', async (t) => {
  const r = receiver();
  const l = await lane(t, { state: stateDoc(r.entry) });
  const good = authHeader(r.token);
  const wrong = authHeader(`${r.token[0] === 'X' ? 'Y' : 'X'}${r.token.slice(1)}`);   // same length, first byte differs

  const cases = [
    ['another path entirely', { target: '/api/native/streamx', headers: [PROTO_HEADER, good] }, '404'],
    ['a path prefix of the real one', { target: '/api/native', headers: [PROTO_HEADER, good] }, '404'],
    ['a query string', { target: '/api/native/stream?x=1', headers: [PROTO_HEADER, good] }, '400'],
    ['a token in the query string', { target: `/api/native/stream?token=${r.token}`, headers: [PROTO_HEADER] }, '400'],
    ['an Origin header', { headers: [PROTO_HEADER, good, 'Origin: https://push.example.invalid:8093'] }, '400'],
    ['a Cookie header', { headers: [PROTO_HEADER, good, 'Cookie: session=abc'] }, '400'],
    ['no subprotocol', { headers: [good] }, '400'],
    ['the wrong subprotocol', { headers: ['Sec-WebSocket-Protocol: croze-push.v2', good] }, '400'],
    ['a subprotocol list', { headers: ['Sec-WebSocket-Protocol: croze-push.v1, chat', good] }, '400'],
    ['a token smuggled as a subprotocol', { headers: [`Sec-WebSocket-Protocol: croze-push.v1, ${r.token}`, good] }, '400'],
    ['two subprotocol headers', { headers: [PROTO_HEADER, PROTO_HEADER, good] }, '400'],
    ['no Authorization header', { headers: [PROTO_HEADER] }, '401'],
    ['two Authorization headers, both correct', { headers: [PROTO_HEADER, good, good] }, '401'],
    ['a correct and an incorrect Authorization header', { headers: [PROTO_HEADER, good, wrong] }, '401'],
    ['a wrong token of the right length', { headers: [PROTO_HEADER, wrong] }, '401'],
    ['a truncated token', { headers: [PROTO_HEADER, authHeader(r.token.slice(0, 42))] }, '401'],
    ['an over-long token', { headers: [PROTO_HEADER, authHeader(`${r.token}a`)] }, '401'],
    ['a token with base64 padding', { headers: [PROTO_HEADER, authHeader(`${r.token.slice(0, 42)}=`)] }, '401'],
    ['a lowercase scheme', { headers: [PROTO_HEADER, `Authorization: bearer ${r.token}`] }, '401'],
    ['a Basic credential', { headers: [PROTO_HEADER, 'Authorization: Basic Y3JvemU6aHVudGVyMg=='] }, '401'],
    ['the bare token with no scheme', { headers: [PROTO_HEADER, `Authorization: ${r.token}`] }, '401'],
    ['the send token as a bearer', { headers: [PROTO_HEADER, authHeader(l.sendToken)] }, '401'],
    ['a 15-character cursor', { headers: [PROTO_HEADER, good, 'X-Last-Event-ID: 0123456789abcde'] }, '400'],
    ['a 17-character cursor', { headers: [PROTO_HEADER, good, 'X-Last-Event-ID: 0123456789abcdefg'] }, '400'],
    ['a non-base64url cursor', { headers: [PROTO_HEADER, good, 'X-Last-Event-ID: ????????????????'] }, '400'],
    ['two cursors', { headers: [PROTO_HEADER, good, 'X-Last-Event-ID: 0123456789abcdef', 'X-Last-Event-ID: fedcba9876543210'] }, '400'],
  ];
  for (const [name, req, expected] of cases) {
    const status = await rawUpgrade(l.port, req);
    assert.match(status, new RegExp(`^HTTP/1\\.1 ${expected}\\b`), `${name} -> ${status}`);
    // The refusal must never echo the credential back.
    assert.equal(status.includes(r.token), false, `${name} leaked a token`);
  }

  // ...and the exact, canonical request is accepted.
  const ok = client(l.port, r.token);
  t.after(() => ok.ws.close());
  await ok.open();
  assert.equal(ok.ws.protocol, 'croze-push.v1');
});

test('only the canonical spelling of a 43-character token is a credential', async (t) => {
  // 43 base64url characters carry 258 bits but a 32-byte credential is 256, so
  // the final character has 2 bits that decode to nothing: four spellings share
  // every byte. Length and alphabet alone therefore prove nothing, and the
  // three aliases below must be refused as the forgeries they are.
  const canonical = newToken();
  const bytes = Buffer.from(canonical, 'base64url');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const aliases = [...alphabet]
    .map((c) => canonical.slice(0, 42) + c)
    .filter((v) => v !== canonical && Buffer.from(v, 'base64url').equals(bytes));
  assert.equal(aliases.length, 3);

  const r = receiver({ token: canonical });
  const l = await lane(t, { state: stateDoc(r.entry) });
  for (const alias of aliases) {
    const status = await rawUpgrade(l.port, { headers: [PROTO_HEADER, authHeader(alias)] });
    assert.match(status, /^HTTP\/1\.1 401\b/, `${alias} must not authenticate`);
  }

  // ...and it is the SHAPE that is refused, before any digest is computed: a
  // malformed enrollment holding the hash of a non-canonical spelling still
  // cannot be used with that spelling.
  const enrolled = { id: newReceiverId(), token_sha256: digestOf(aliases[0]), enabled: true };
  l.setState(stateDoc(enrolled));
  assert.match(
    await rawUpgrade(l.port, { headers: [PROTO_HEADER, authHeader(aliases[0])] }),
    /^HTTP\/1\.1 401\b/,
  );

  // The canonical credential is still accepted where it is the enrolled one.
  l.setState(stateDoc(r.entry));
  assert.match(
    await rawUpgrade(l.port, { headers: [PROTO_HEADER, authHeader(canonical)] }),
    /^HTTP\/1\.1 101\b/,
  );
});

test('a disabled, unenrolled or file-less receiver cannot connect', async (t) => {
  const live = receiver();
  const off = receiver({ enabled: false });
  const stranger = receiver();
  const l = await lane(t, { state: stateDoc(live.entry, off.entry) });

  const attempt = (token) => rawUpgrade(l.port, { headers: [PROTO_HEADER, authHeader(token)] });
  assert.match(await attempt(off.token), /^HTTP\/1\.1 401\b/);
  assert.match(await attempt(stranger.token), /^HTTP\/1\.1 401\b/);
  assert.match(await attempt(live.token), /^HTTP\/1\.1 101\b/);

  // A file that stops being trustworthy takes the whole lane down, including
  // credentials that were valid a moment ago.
  l.setState(stateDoc(live.entry), 0o644);
  assert.match(await attempt(live.token), /^HTTP\/1\.1 401\b/);
  l.setState({ schema: 1, receivers: [], extra: true });
  assert.match(await attempt(live.token), /^HTTP\/1\.1 401\b/);
  l.dropState();
  assert.match(await attempt(live.token), /^HTTP\/1\.1 401\b/);
});

test('the send token is refused even when an enrollment reuses its digest', async (t) => {
  const l0 = await lane(t, { state: stateDoc(receiver().entry) });
  // A malformed enrollment that copies the SEND token's digest in must not turn
  // the sender credential into a receive credential.
  const bogus = { id: newReceiverId(), token_sha256: digestOf(l0.sendToken), enabled: true };
  l0.setState(stateDoc(bogus));
  const status = await rawUpgrade(l0.port, { headers: [PROTO_HEADER, authHeader(l0.sendToken)] });
  assert.match(status, /^HTTP\/1\.1 401\b/);
});

// ===========================================================================
// Replay: ordered, bounded, and never inventing what history does not hold
// ===========================================================================

test('replay eligibility excludes silent, sanitized, uac, expired and legacy rows', () => {
  const now = Date.now();
  const ok = row();
  assert.equal(isReplayable(ok, now), true);
  const bad = {
    'a silent event': row({ silent: true }),
    'a sanitized row': row({ sanitized: true }),
    'a uac row': row({ category: 'uac' }),
    'an expired row': row({ exp: now - 1 }),
    'a row expiring exactly now': row({ exp: now }),
    'a legacy row with no id': (() => { const r = row(); delete r.id; return r; })(),
    'a legacy row with no exp': (() => { const r = row(); delete r.exp; return r; })(),
    'a legacy row with no t': (() => { const r = row(); delete r.t; return r; })(),
    'a legacy row with no ISO time': (() => { const r = row(); delete r.time; return r; })(),
    'a row with a numeric title': row({ title: 7 }),
    'a row with a fractional exp': row({ exp: now + 1000.5 }),
    'a row with conflicting ISO time': row({ time: '2000-01-01T00:00:00.000Z' }),
    'a row exceeding the maximum lifetime': row({ exp: now + 86401000 }),
    'a row exceeding the text limit': row({ title: 'x'.repeat(201) }),
    'a row with a malformed surrogate': row({ body: '\uD800' }),
    'a row with a direct external URL': row({ url: 'https://example.invalid/' }),
    'a row with a backslash URL': row({ url: '/\\example.invalid/' }),
    'a row with an encoded query': row({ url: '/ordinary%3fid=secret' }),
    'a row with a non-envelope id': row({ id: 'not-a-real-id' }),
    'an approval link': row({ url: '/approve' }),
    'a percent-encoded approval link': row({ url: '/appro%76e' }),
    'a link carrying any query at all': row({ url: '/x?id=a&t=b' }),
    'a link carrying a fragment': row({ url: '/x#frag' }),
    'a null row': null,
    'an array row': [],
  };
  for (const [name, r] of Object.entries(bad)) {
    assert.equal(isReplayable(r, now), false, `${name} must not be replayable`);
  }
  // The URL rule on its own, including the undecidable cases.
  assert.equal(looksSensitive('/'), false);
  assert.equal(looksSensitive('/deep/link'), false);
  assert.equal(looksSensitive('/approve'), true);
  assert.equal(looksSensitive('/%2fapprove'), true);
  assert.equal(looksSensitive('/%25'), true);          // still decoding: undecidable
  assert.equal(looksSensitive('/%zz'), true);          // malformed: undecidable
});

test('a first connection replays the eligible window oldest-first, then goes live', async (t) => {
  const r = receiver();
  const a = row({ title: 'first' });
  const b = row({ title: 'second' });
  const skipped = [
    row({ title: 'silent', silent: true }),
    row({ title: 'uac', category: 'uac' }),
    row({ title: 'sanitized', sanitized: true }),
    row({ title: 'expired', exp: Date.now() - 5 }),
    row({ title: 'approval', url: '/approve?id=x&t=y' }),
  ];
  const c = row({ title: 'third', tag: 'group' });
  const l = await lane(t, { state: stateDoc(r.entry), messages: [a, ...skipped, b, c] });

  const cli = client(l.port, r.token);
  t.after(() => cli.ws.close());
  const frames = await cli.caughtUp();

  const hello = frames[0];
  assert.equal(hello.type, 'hello');
  assert.equal(hello.version, 1);
  assert.equal(hello.heartbeatSeconds, 60);
  assert.equal(typeof hello.serverTime, 'number');

  const data = envelopes(frames);
  assert.deepEqual(data.map((e) => e.title), ['first', 'second', 'third']);
  // A data frame is the raw wp-xqk envelope: no wrapper, no type field.
  assert.deepEqual(Object.keys(data[0]).sort(), ['body', 'category', 'exp', 'id', 't', 'time', 'title', 'url']);
  assert.deepEqual(Object.keys(data[2]).sort(),
    ['body', 'category', 'exp', 'id', 't', 'tag', 'time', 'title', 'url']);
  assert.equal(data[2].tag, 'group');
  // No delivery bookkeeping and nothing from a skipped row leaks onto the wire.
  const wire = JSON.stringify(data);
  for (const s of ['silent', 'uac', 'sanitized', 'expired', 'approval', 'delivered', 'pending']) {
    assert.equal(wire.includes(s), false, `${s} must not appear on the wire`);
  }

  // No cursor was sent, so there is no gap: a first enrollment is caught up by
  // definition once the eligible window has been replayed.
  assert.equal(metas(frames).some((f) => f.type === 'gap'), false);
  const caught = frames.at(-1);
  assert.equal(caught.type, 'caught-up');
  assert.equal(caught.cursor, c.id);

  // Live now: a delivery after catch-up arrives once, unwrapped, in order.
  const live = row({ title: 'live' });
  l.native.deliver({
    id: live.id, t: live.t, time: live.time, exp: live.exp,
    title: live.title, body: live.body, url: live.url, category: live.category,
  });
  const got = await cli.until((f) => f.title === 'live');
  assert.equal(got.type, undefined);
  assert.equal(got.id, live.id);
  assert.equal(envelopes(cli.frames).length, 4);
});

test('a retained cursor replays strictly after it, with no gap marker', async (t) => {
  const r = receiver();
  const rows = [row(), row(), row(), row()];
  const l = await lane(t, { state: stateDoc(r.entry), messages: rows });

  const cli = client(l.port, r.token, { cursor: rows[1].id });
  t.after(() => cli.ws.close());
  const frames = await cli.caughtUp();
  assert.equal(metas(frames).some((f) => f.type === 'gap'), false);
  assert.deepEqual(envelopes(frames).map((e) => e.id), [rows[2].id, rows[3].id]);
  assert.equal(frames.at(-1).cursor, rows[3].id);
});

test('a cursor that is no longer retained gets a gap BEFORE the window', async (t) => {
  const r = receiver();
  const rows = [row(), row()];
  const l = await lane(t, { state: stateDoc(r.entry), messages: rows });

  const cli = client(l.port, r.token, { cursor: 'AAAAAAAAAAAAAAAA' });
  t.after(() => cli.ws.close());
  const frames = await cli.caughtUp();

  assert.equal(frames[0].type, 'hello');
  assert.equal(frames[1].type, 'gap');
  assert.equal(frames[1].reason, 'cursor-not-retained');
  assert.equal(typeof frames[1].serverTime, 'number');
  // The gap precedes every replayed envelope, so a client never reads the window
  // believing it is a continuation of what it had.
  assert.deepEqual(frames.slice(2, 4).map((e) => e.id), [rows[0].id, rows[1].id]);
  assert.equal(frames.at(-1).type, 'caught-up');
});

test('a cursor whose row survives but has become ineligible still replays after it', async (t) => {
  const r = receiver();
  // The cursor row itself is a silent event: it is retained (so no gap), and
  // replay resumes strictly after it.
  const marker = row({ silent: true });
  const after = row();
  const l = await lane(t, { state: stateDoc(r.entry), messages: [row(), marker, after] });
  const cli = client(l.port, r.token, { cursor: marker.id });
  t.after(() => cli.ws.close());
  const frames = await cli.caughtUp();
  assert.equal(metas(frames).some((f) => f.type === 'gap'), false);
  assert.deepEqual(envelopes(frames).map((e) => e.id), [after.id]);
});

test('current replay policy preserves retained cursor lookup and never bypasses immutable eligibility', async (t) => {
  const r = receiver();
  const before = row(), marker = row({ category: 'usage' }), blocked = row({ category: 'usage' }), after = row();
  const permanentlySilent = row({ silent: true });
  const seen = [];
  let muted = true;
  const l = await lane(t, { state: stateDoc(r.entry), messages: [before, marker, blocked, after, permanentlySilent],
    canReplay: (entry) => { seen.push(entry.id); return !muted || entry.category !== 'usage'; } });
  const cli = client(l.port, r.token, { cursor: marker.id });
  t.after(() => cli.ws.close());
  const frames = await cli.caughtUp();
  assert.equal(metas(frames).some((f) => f.type === 'gap'), false);
  assert.deepEqual(envelopes(frames).map((entry) => entry.id), [after.id]);
  assert.deepEqual(seen, [blocked.id, after.id]);
  assert.equal(frames.at(-1).cursor, after.id);
  muted = false;
  const resumed = client(l.port, r.token, { cursor: marker.id });
  t.after(() => resumed.ws.close());
  assert.deepEqual(envelopes(await resumed.caughtUp()).map((entry) => entry.id), [blocked.id, after.id]);
  assert.equal(seen.includes(permanentlySilent.id), false);
  cli.ws.close();
  await cli.closed();
  const missing = client(l.port, r.token, { cursor: 'AAAAAAAAAAAAAAAA' });
  t.after(() => missing.ws.close());
  const withGap = await missing.caughtUp();
  assert.equal(withGap[1].type, 'gap');
  assert.equal(withGap[1].reason, 'cursor-not-retained');
  assert.deepEqual(envelopes(withGap).map((entry) => entry.id), [before.id, marker.id, blocked.id, after.id]);
});

test('an empty eligible window still ends with caught-up and a null cursor', async (t) => {
  const r = receiver();
  const l = await lane(t, { state: stateDoc(r.entry), messages: [row({ silent: true }), row({ category: 'uac' })] });
  const cli = client(l.port, r.token);
  t.after(() => cli.ws.close());
  const frames = await cli.caughtUp();
  assert.deepEqual(envelopes(frames), []);
  assert.equal(frames.at(-1).type, 'caught-up');
  assert.equal(frames.at(-1).cursor, null);
});

test('replay never reaches back past the retained 300 rows', async (t) => {
  const r = receiver();
  const rows = Array.from({ length: 340 }, () => row());
  const l = await lane(t, { state: stateDoc(r.entry), messages: rows });
  const cli = client(l.port, r.token);
  t.after(() => cli.ws.close());
  const frames = await cli.caughtUp(8000);
  const got = envelopes(frames);
  assert.equal(got.length, LIMITS.replay);
  assert.equal(got[0].id, rows[40].id);
  assert.equal(got.at(-1).id, rows.at(-1).id);
});

test('meta frames stay inside the 512-byte bound', async (t) => {
  const r = receiver();
  const l = await lane(t, { state: stateDoc(r.entry), messages: [row()] });
  const cli = client(l.port, r.token, { cursor: 'AAAAAAAAAAAAAAAA' });
  t.after(() => cli.ws.close());
  const frames = await cli.caughtUp();
  for (const m of metas(frames)) {
    assert.ok(Buffer.byteLength(JSON.stringify(m), 'utf8') <= LIMITS.metaBytes, JSON.stringify(m));
  }
});

// ===========================================================================
// Revocation while connected
// ===========================================================================

test('revoking, disabling or corrupting the file closes the live connection', async (t) => {
  const a = receiver();
  const b = receiver();
  const mutations = {
    'disabling the receiver': (l, rc) => l.setState(stateDoc({ ...rc.entry, enabled: false })),
    'removing the receiver': (l) => l.setState(stateDoc(b.entry)),
    'rotating its digest': (l, rc) => l.setState(stateDoc({ ...rc.entry, token_sha256: digestOf(newToken()) })),
    'deleting the file': (l) => l.dropState(),
    'corrupting the file': (l) => l.setState('{ not json'),
    'loosening its mode': (l, rc) => l.setState(stateDoc(rc.entry), 0o644),
  };
  for (const [name, mutate] of Object.entries(mutations)) {
    await t.test(name, async (tt) => {
      const l = await lane(tt, { state: stateDoc(a.entry, b.entry), timing: { statePollMs: 40 } });
      const cli = client(l.port, a.token);
      await cli.caughtUp();
      mutate(l, a);
      const close = await cli.closed();
      assert.equal(close.code, 1008);
      assert.match(close.reason, /revoked|state-invalid/);
      assert.equal(l.native._conns.size, 0);
    });
  }
});

test('revoking one receiver leaves the other connected', async (t) => {
  const a = receiver();
  const b = receiver();
  const l = await lane(t, { state: stateDoc(a.entry, b.entry), timing: { statePollMs: 40 } });
  const ca = client(l.port, a.token);
  const cb = client(l.port, b.token);
  t.after(() => { ca.ws.close(); cb.ws.close(); });
  await ca.caughtUp();
  await cb.caughtUp();
  l.setState(stateDoc({ ...a.entry, enabled: false }, b.entry));
  assert.equal((await ca.closed()).code, 1008);
  await sleep(120);
  assert.equal(cb.closes.length, 0);
  assert.equal(l.native._conns.size, 1);
});

// ===========================================================================
// Connection and buffer caps
// ===========================================================================

test('a receiver gets at most two connections and the lane at most eight', async (t) => {
  const rs = Array.from({ length: 5 }, () => receiver());
  const l = await lane(t, { state: stateDoc(...rs.slice(0, 4).map((r) => r.entry)) });
  const open = [];
  t.after(() => open.forEach((c) => c.ws.close()));

  // Two per receiver is fine; the third is refused without disturbing the first
  // two.
  const c1 = client(l.port, rs[0].token); await c1.caughtUp(); open.push(c1);
  const c2 = client(l.port, rs[0].token); await c2.caughtUp(); open.push(c2);
  assert.match(await rawUpgrade(l.port, { headers: [PROTO_HEADER, authHeader(rs[0].token)] }), /^HTTP\/1\.1 503\b/);
  assert.equal(c1.closes.length, 0);
  assert.equal(c2.closes.length, 0);

  // Fill to eight across four receivers, then the ninth is refused.
  for (const r of rs.slice(1, 4)) {
    for (let i = 0; i < 2; i += 1) {
      const c = client(l.port, r.token);
      await c.caughtUp();
      open.push(c);
    }
  }
  assert.equal(l.native._conns.size, LIMITS.connectionsTotal);
  // A fifth receiver is enrolled only after the lane is full: the refusal is the
  // total cap, not its credential.
  l.setState(stateDoc(...rs.map((r) => r.entry)));
  assert.match(await rawUpgrade(l.port, { headers: [PROTO_HEADER, authHeader(rs[4].token)] }), /^HTTP\/1\.1 503\b/);
});

test('a peer that stops reading is disconnected at the buffered-byte cap', async (t) => {
  const r = receiver();
  const l = await lane(t, { state: stateDoc(r.entry) });
  const cli = client(l.port, r.token);
  t.after(() => cli.ws.close());
  await cli.caughtUp();

  // The client stops reading, and the server-side socket is corked so the bytes
  // stay in its write buffer exactly as an unresponsive peer's full receive
  // window would hold them — deterministically, instead of depending on how
  // large this kernel happens to size a loopback buffer.
  cli.ws._socket.pause();
  const [conn] = [...l.native._conns];
  conn.ws._socket.cork();
  t.after(() => { try { conn.ws._socket.uncork(); } catch { /* already gone */ } });

  const big = 'x'.repeat(6000);
  for (let i = 0; i < 40 && l.native._conns.size; i += 1) {
    const e = row({ body: big });
    l.native.deliver({
      id: e.id, t: e.t, time: e.time, exp: e.exp,
      title: e.title, body: e.body, url: e.url, category: e.category,
    });
  }
  assert.equal(l.native._conns.size, 0, 'the slow peer should have been dropped');
  assert.equal(l.native._metrics.dropped['slow-peer'], 1);
});

// ===========================================================================
// Heartbeat
// ===========================================================================

test('a peer that never pongs is terminated, and a healthy one is not', async (t) => {
  const r = receiver();
  const l = await lane(t, { state: stateDoc(r.entry), timing: { heartbeatMs: 60, pongGraceMs: 120 } });

  const healthy = client(l.port, r.token);
  t.after(() => healthy.ws.close());
  await healthy.caughtUp();

  const dead = client(l.port, r.token);
  await dead.caughtUp();
  assert.equal(l.native._conns.size, 2);
  // A paused socket never reads the ping, so it never answers one.
  dead.ws._socket.pause();

  const deadline = Date.now() + 5000;
  while (l.native._conns.size > 1 && Date.now() < deadline) await sleep(25);
  assert.equal(l.native._conns.size, 1, 'the silent peer should have been terminated');
  assert.equal(l.native._metrics.dropped['pong-timeout'], 1);
  // Several heartbeats later the client that answers is still here.
  await sleep(300);
  assert.equal(healthy.closes.length, 0);
  assert.equal(l.native._conns.size, 1);
});

test('close() drops every connection and stops answering upgrades', async (t) => {
  const r = receiver();
  const l = await lane(t, { state: stateDoc(r.entry), timing: { heartbeatMs: 40, pongGraceMs: 40, statePollMs: 40 } });
  const cli = client(l.port, r.token);
  await cli.caughtUp();
  l.native.close();
  await cli.closed();
  assert.equal(l.native._conns.size, 0);
  // The upgrade listener is gone, so the request falls through to the ordinary
  // request handler: whatever answers, it is never a protocol switch.
  const after = await rawUpgrade(l.port, { headers: [PROTO_HEADER, authHeader(r.token)] });
  assert.doesNotMatch(after, /101/, `expected no upgrade after close(), got ${after}`);
  // Idempotent: the harness calls close() again on teardown.
  l.native.close();
});

// ===========================================================================
// Connection lifecycle: registered and owned before the first byte
// ===========================================================================

// Make the SERVER side of a ws connection misbehave on a chosen frame, for the
// duration of one test and no longer. ws marks server-side sockets with
// _isServer, so the test's own client sends are untouched.
function onServerSend(t, hook) {
  const proto = WebSocket.prototype;
  const real = proto.send;
  let n = 0;
  proto.send = function patched(...args) {
    if (this._isServer) { n += 1; hook.call(this, n); }
    return real.apply(this, args);
  };
  t.after(() => { proto.send = real; });
}

test('teardown handlers are installed before the first byte goes out', async (t) => {
  const r = receiver();
  const l = await lane(t, { state: stateDoc(r.entry), messages: [row(), row()] });
  const atFirstSend = [];
  onServerSend(t, function (n) {
    if (n !== 1) return;
    atFirstSend.push({
      error: this.listenerCount('error'),
      close: this.listenerCount('close'),
      message: this.listenerCount('message'),
      registered: l.native._conns.size,
    });
  });

  const cli = client(l.port, r.token);
  t.after(() => cli.ws.close());
  await cli.caughtUp();

  assert.equal(atFirstSend.length, 1);
  const seen = atFirstSend[0];
  // Even the hello frame must find a connection that is already registered and
  // already owns its close, error and message handlers: anything sent before
  // that point can fail into a socket nothing is left holding.
  assert.equal(seen.registered, 1, 'the connection must be registered before hello');
  assert.ok(seen.error >= 1, 'an error listener must exist before the first send');
  assert.ok(seen.close >= 1, 'a close listener must exist before the first send');
  assert.ok(seen.message >= 1, 'a message listener must exist before the first send');
});

test('a send that fails on the hello frame closes and deregisters the connection', async (t) => {
  const r = receiver();
  const l = await lane(t, { state: stateDoc(r.entry), messages: [row()] });
  onServerSend(t, (n) => { if (n === 1) throw new Error('peer vanished'); });

  const cli = client(l.port, r.token);
  t.after(() => cli.ws.close());
  await waitFor(
    () => cli.closes.length > 0, 3000,
    'the failed hello to close the socket (an unregistered connection cannot be dropped)',
  );

  assert.equal(cli.closes[0].code, 1011);
  assert.equal(cli.closes[0].reason, 'send-failed');
  assert.equal(l.native._conns.size, 0, 'a failed hello must not leak a connection');
  assert.equal(l.native._metrics.dropped['send-failed'], 1);
  // Nothing was replayed onto a socket that never got its hello.
  assert.equal(cli.frames.length, 0);
  // A slot is free again immediately, so the caps still describe reality.
  const again = client(l.port, r.token);
  t.after(() => again.ws.close());
  await again.caughtUp();
  assert.equal(l.native._conns.size, 1);
});

test('a send that fails mid-replay leaves no connection and no timer behind', async (t) => {
  const r = receiver();
  const rows = Array.from({ length: 4 }, () => row());
  const l = await lane(t, { state: stateDoc(r.entry), messages: rows });
  // 1 = hello, 2 = the first replayed envelope, 3 = the second: fail there, so
  // the connection dies with the replay loop still running and a caught-up
  // frame still owed.
  onServerSend(t, (n) => { if (n === 3) throw new Error('peer vanished'); });

  const cli = client(l.port, r.token);
  t.after(() => cli.ws.close());
  await waitFor(() => cli.closes.length > 0, 3000, 'the failed replay to close the socket');

  assert.equal(cli.closes[0].code, 1011);
  assert.equal(l.native._conns.size, 0);
  assert.equal(cli.frames.filter((f) => f.type === 'caught-up').length, 0);
  // The real close arrived, so the 1s terminate fallback was cancelled with it.
  await sleep(120);
  assert.equal(l.native._timers.size, 0, 'a completed close must not leave a timer ticking');
  // ...and a later delivery reaches nobody, rather than throwing into /send.
  assert.equal(deliverCount(l), 0);
});

test('a delivery failure is logged as a fixed line and a count, never a payload', async (t) => {
  const { l, cli } = await connected(t);
  const secret = crypto.randomBytes(32).toString('hex');
  // An envelope that throws while being encoded, with the payload inside the
  // exception's own message — exactly the shape that would smuggle message text
  // into the log if the handler ever printed e.message.
  const poisoned = () => ({
    id: 'AAAAAAAAAAAAAAAA',
    t: 1,
    time: new Date().toISOString(),
    exp: Date.now() + 60000,
    title: 'title',
    get body() { throw new Error(`while encoding ${secret}`); },
    url: '/',
    category: 'other',
  });

  assert.equal(l.native.deliver(poisoned()), 0);
  assert.equal(l.native.deliver(poisoned()), 0);
  await sleep(80);

  assert.equal(l.native._metrics.deliveryErrors, 2);
  assert.deepEqual(
    l.logs.filter((line) => line.includes('delivery failed')),
    ['[native] delivery failed (1 total)', '[native] delivery failed (2 total)'],
  );
  // Nothing anywhere in this lane's log carries the payload...
  for (const line of l.logs) assert.equal(line.includes(secret), false, line);
  // ...and a broken encode never reached the wire or closed a healthy client.
  assert.equal(envelopes(cli.frames).length, 0);
  assert.equal(cli.closes.length, 0);
  assert.equal(l.native._conns.size, 1);

  // The lane still delivers afterwards.
  const good = deliverRow(l);
  await cli.until((f) => f.id === good.id);
  for (const line of l.logs) {
    assert.equal(line.includes(good.title), false, line);
    assert.equal(line.includes(good.body), false, line);
  }
});

test('a dropped connection leaves no terminate timer once the close completes', async (t) => {
  const { l, cli } = await connected(t);
  cli.send('not json at all');
  const close = await cli.closed();
  assert.equal(close.code, 1008);
  assert.equal(l.native._conns.size, 0);
  // Well inside the 1s terminate deadline: the close event is what clears it.
  await sleep(150);
  assert.equal(l.native._timers.size, 0);
});

// ===========================================================================
// Receipts
// ===========================================================================

async function connected(t, opts = {}) {
  const r = receiver();
  const l = await lane(t, { state: stateDoc(r.entry), ...opts });
  const cli = client(l.port, r.token);
  t.after(() => cli.ws.close());
  await cli.caughtUp();
  return { l, r, cli };
}

const deliverCount = (l, over = {}) => {
  const e = row(over);
  return l.native.deliver({
    id: e.id, t: e.t, time: e.time, exp: e.exp,
    title: e.title, body: e.body, url: e.url, category: e.category,
  });
};

const deliverRow = (l, over = {}) => {
  const e = row(over);
  l.native.deliver({
    id: e.id, t: e.t, time: e.time, exp: e.exp,
    title: e.title, body: e.body, url: e.url, category: e.category,
  });
  return e;
};

test('a receipt for a message this connection got is recorded once per state', async (t) => {
  const { l, cli } = await connected(t);
  const e = deliverRow(l);
  await cli.until((f) => f.id === e.id);

  cli.send({ type: 'receipt', id: e.id, state: 'received' });
  cli.send({ type: 'receipt', id: e.id, state: 'received' });          // duplicate
  cli.send({ type: 'receipt', id: e.id, state: 'notification-posted' });
  await sleep(150);

  const m = l.native._metrics;
  assert.equal(m.receiptsByState.received, 1);
  assert.equal(m.receiptsByState['notification-posted'], 1);
  assert.equal(m.receiptsDuplicate, 1);
  assert.equal(m.receiptsRejected, 0);
  assert.equal(cli.closes.length, 0, 'a duplicate receipt must not close the connection');

  const diag = await l.diagnostics({ 'X-Token': l.sendToken });
  assert.equal(diag.status, 200);
  assert.equal(diag.json.metrics.receiptsRetained, 2);
  const sample = diag.json.sample;
  assert.deepEqual(sample.map((s) => s.state), ['received', 'notification-posted']);
  for (const s of sample) {
    assert.deepEqual(Object.keys(s).sort(), ['at', 'id', 'latencyMs', 'state']);
    assert.equal(s.id, e.id);
    assert.ok(s.latencyMs >= 0);
  }
  // No message text, device identifier or credential is retained anywhere.
  const blob = JSON.stringify(diag.json);
  for (const secret of [e.title, e.body, l.sendToken]) {
    assert.equal(blob.includes(secret), false, `${secret} must not be in the diagnostic`);
  }
  // Nothing about receipts is written to disk.
  assert.deepEqual(fs.readdirSync(l.dataDir), ['native-receivers.json']);
});

test('a receipt for an id this connection never got, or one that expired, is ignored', async (t) => {
  const { l, cli } = await connected(t);
  const mine = deliverRow(l);
  await cli.until((f) => f.id === mine.id);
  // An id this connection was never sent, and one it was sent that has since
  // expired: both are ignored, neither is a protocol violation.
  cli.send({ type: 'receipt', id: 'AAAAAAAAAAAAAAAA', state: 'received' });
  const expired = deliverRow(l, { exp: Date.now() + 60 });
  await cli.until((f) => f.id === expired.id);
  await sleep(120);                                  // let it expire on the wire
  cli.send({ type: 'receipt', id: expired.id, state: 'received' });
  await sleep(150);

  assert.equal(l.native._metrics.receiptsRejected, 2);
  assert.equal(l.native._metrics.receiptsByState.received, 0);
  // An ordinary race with expiry is not a protocol violation.
  assert.equal(cli.closes.length, 0);
  // ...and the connection still works afterwards.
  const fresh = deliverRow(l);
  await cli.until((f) => f.id === fresh.id);
  cli.send({ type: 'receipt', id: fresh.id, state: 'received' });
  await sleep(120);
  assert.equal(l.native._metrics.receiptsByState.received, 1);
});

test('every inbound shape that is not a receipt closes the connection', async (t) => {
  // 1003 is "unsupported data" (a binary frame on a text-only protocol); 1008 is
  // "policy violation" (well-formed text that is not a receipt).
  const cases = {
    'a binary frame': [(cli) => cli.ws.send(Buffer.from([1, 2, 3])), 1003],
    'text that is not JSON': [(cli) => cli.send('hello'), 1008],
    'a JSON array': [(cli) => cli.send([]), 1008],
    'a bare JSON string': [(cli) => cli.send('"receipt"'), 1008],
    'null': [(cli) => cli.send('null'), 1008],
    'an extra field': [(cli, e) => cli.send({ type: 'receipt', id: e.id, state: 'received', device: 'pixel' }), 1008],
    'a missing field': [(cli, e) => cli.send({ type: 'receipt', id: e.id }), 1008],
    'an unknown type': [(cli, e) => cli.send({ type: 'ack', id: e.id, state: 'received' }), 1008],
    'an unknown state': [(cli, e) => cli.send({ type: 'receipt', id: e.id, state: 'seen-by-operator' }), 1008],
    'a non-string state': [(cli, e) => cli.send({ type: 'receipt', id: e.id, state: 1 }), 1008],
    'a malformed id': [(cli) => cli.send({ type: 'receipt', id: 'nope', state: 'received' }), 1008],
    'a command instead of a receipt': [(cli, e) => cli.send({ type: 'send', id: e.id, state: 'received' }), 1008],
    'an approval attempt': [(cli, e) => cli.send({ type: 'decide', id: e.id, state: 'received' }), 1008],
  };
  for (const [name, [act, code]] of Object.entries(cases)) {
    await t.test(name, async (tt) => {
      const { l, cli } = await connected(tt);
      const e = deliverRow(l);
      await cli.until((f) => f.id === e.id);
      act(cli, e);
      const close = await cli.closed();
      assert.equal(close.code, code, `${name} closed with ${close.code}`);
      assert.equal(l.native._conns.size, 0);
      assert.equal(l.native._metrics.receiptsByState.received, 0);
    });
  }
});

test('an oversize inbound frame is refused by the parser', async (t) => {
  const { l, cli } = await connected(t);
  cli.send({ type: 'receipt', id: 'AAAAAAAAAAAAAAAA', state: 'received', pad: 'x'.repeat(LIMITS.inboundBytes) });
  const close = await cli.closed();
  assert.equal(close.code, 1009);
  assert.equal(l.native._conns.size, 0);
});

test('a receipt flood is cut off above the per-minute bound', async (t) => {
  const { l, cli } = await connected(t);
  // Unknown ids: each is a semantic miss (never a protocol violation), so only
  // the rate bound can end this — 800 are tolerated, the 801st is not.
  for (let i = 0; i < LIMITS.receiptsPerMinute + 1; i += 1) {
    cli.send({ type: 'receipt', id: 'AAAAAAAAAAAAAAAA', state: 'received' });
  }
  const close = await cli.closed();
  assert.equal(close.code, 1008);
  assert.equal(close.reason, 'receipt-flood');
  assert.equal(l.native._metrics.receiptsRejected, LIMITS.receiptsPerMinute);
});

// A bound is only a bound if it holds across the window boundary, so both of
// these run on an injected short window; the production 60s constant is
// untouched and the count stays the real 800.
async function waitFor(pred, ms = 4000, what = 'a condition') {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${ms}ms waiting for ${what}`);
    await sleep(10);
  }
}

const floodOne = (cli) => cli.send({ type: 'receipt', id: 'AAAAAAAAAAAAAAAA', state: 'received' });

test('the receipt bound slides, so a boundary burst cannot deliver twice the bound', async (t) => {
  const window = 1500;
  const { l, cli } = await connected(t, { timing: { receiptWindowMs: window } });
  const m = l.native._metrics;

  // Spend the whole allowance late in what a FIXED window would have called
  // this minute...
  await sleep(1000);
  for (let i = 0; i < LIMITS.receiptsPerMinute; i += 1) floodOne(cli);
  await waitFor(() => m.receiptsRejected >= LIMITS.receiptsPerMinute, 4000, 'the full allowance to be spent');
  assert.equal(cli.closes.length, 0, 'the bound itself must be reachable');
  const [conn] = [...l.native._conns];
  assert.ok(
    conn.receiptTimes.length <= LIMITS.receiptsPerMinute,
    `held ${conn.receiptTimes.length} timestamps, bound is ${LIMITS.receiptsPerMinute}`,
  );

  // ...and then ask again once a fixed window would have reset to zero, but
  // while the burst is still well inside the last window. A fixed counter would
  // have granted a second full allowance here — about 1600 messages in a couple
  // of seconds. The sliding one still sees 800 in the last window and closes.
  await sleep(700);
  floodOne(cli);
  await waitFor(
    () => cli.closes.length > 0, 3000,
    'the boundary burst to be refused (a fixed window would have granted a second allowance)',
  );
  assert.equal(cli.closes[0].code, 1008);
  assert.equal(cli.closes[0].reason, 'receipt-flood');
  assert.equal(l.native._conns.size, 0);
});

test('receipt timestamps expire, so a steady client is never cut off', async (t) => {
  const window = 400;
  const { l, cli } = await connected(t, { timing: { receiptWindowMs: window } });
  const m = l.native._metrics;
  const half = LIMITS.receiptsPerMinute / 2;

  for (let round = 1; round <= 3; round += 1) {
    for (let i = 0; i < half; i += 1) floodOne(cli);
    await waitFor(() => m.receiptsRejected >= half * round, 4000, `round ${round} to be counted`);
    assert.equal(cli.closes.length, 0, `round ${round} must not trip the bound`);
    await sleep(window + 150);
  }
  // 1200 messages, none of them ever 800-in-a-window, so the connection lives.
  assert.equal(m.receiptsRejected, half * 3);
  assert.equal(l.native._conns.size, 1);
  const [conn] = [...l.native._conns];
  // Only the last round's timestamps are still held: the earlier ones aged out
  // of the window instead of accumulating.
  assert.equal(conn.receiptTimes.length, half);
});

test('a full catch-up can be acknowledged in both states without tripping the bound', async (t) => {
  const r = receiver();
  const rows = Array.from({ length: LIMITS.replay }, () => row());
  const l = await lane(t, { state: stateDoc(r.entry), messages: rows });
  const cli = client(l.port, r.token);
  t.after(() => cli.ws.close());
  await cli.caughtUp(8000);
  for (const e of rows) {
    cli.send({ type: 'receipt', id: e.id, state: 'received' });
    cli.send({ type: 'receipt', id: e.id, state: 'notification-posted' });
  }
  await sleep(600);
  assert.equal(cli.closes.length, 0, '600 receipts must fit inside the bound');
  assert.equal(l.native._metrics.receiptsByState.received, LIMITS.replay);
  assert.equal(l.native._metrics.receiptsByState['notification-posted'], LIMITS.replay);
  // Retention is bounded.
  const diag = await l.diagnostics({ 'X-Token': l.sendToken });
  assert.equal(diag.json.metrics.receiptsRetained, LIMITS.receiptsRetained);
  assert.equal(diag.json.sample.length, 50);
});

// ===========================================================================
// The admin diagnostic
// ===========================================================================

test('the receipts diagnostic answers only the send token in a single header', async (t) => {
  const r = receiver();
  const l = await lane(t, { state: stateDoc(r.entry) });

  const bad = [
    ['no token at all', {}],
    ['a receive credential', { 'X-Token': r.token }],
    ['a wrong token', { 'X-Token': `${l.sendToken[0] === 'X' ? 'Y' : 'X'}${l.sendToken.slice(1)}` }],
    ['a bearer header instead', { Authorization: `Bearer ${l.sendToken}` }],
  ];
  for (const [name, headers] of bad) {
    const res = await l.diagnostics(headers);
    assert.equal(res.status, 401, name);
    assert.deepEqual(res.json, { error: 'bad token' }, name);
  }
  // The query-string form is not an authentication form here.
  const viaQuery = await fetch(`http://127.0.0.1:${l.port}/api/native/receipts?token=${l.sendToken}`);
  assert.equal(viaQuery.status, 401);

  const ok = await l.diagnostics({ 'X-Token': l.sendToken });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.enabled, true);
  assert.equal(ok.json.receivers, 1);
  assert.equal(ok.json.stateStatus, 'ok');
  // It names no receiver, digest or credential.
  const blob = JSON.stringify(ok.json);
  for (const secret of [r.token, r.entry.id, r.entry.token_sha256, l.sendToken]) {
    assert.equal(blob.includes(secret), false);
  }

  l.setState(stateDoc(r.entry), 0o644);
  const broken = await l.diagnostics({ 'X-Token': l.sendToken });
  assert.equal(broken.json.enabled, false);
  assert.equal(broken.json.stateStatus, 'invalid:not-private');
  l.dropState();
  const absent = await l.diagnostics({ 'X-Token': l.sendToken });
  assert.equal(absent.json.enabled, false);
  assert.equal(absent.json.stateStatus, 'absent');
});

// ===========================================================================
// The real server: wiring, cross-scope authority, and the iPhone lane
// ===========================================================================

const STUB_SOURCE = `'use strict';
const Module = require('module');
const fs = require('fs');
const real = require(${JSON.stringify(require.resolve('web-push'))});
const LOG = process.env.WEBPUSH_STUB_LOG;
const stub = {};
for (const k of Object.keys(real)) stub[k] = real[k];
stub.sendNotification = async (sub, payload, opts) => {
  fs.appendFileSync(LOG, JSON.stringify({ payload: String(payload), opts: opts || null }) + '\\n');
  return { statusCode: 201, body: '' };
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'web-push') return stub;
  return origLoad.apply(this, arguments);
};
`;

async function spawned(t, { state = null, mode = 0o600 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webpush-native-server-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'subscriptions.json'),
    JSON.stringify([{ endpoint: STUB_ENDPOINT, keys: { p256dh: 'stub', auth: 'stub' } }]));
  if (state !== null) writeState(path.join(dataDir, 'native-receivers.json'), state, mode);

  const stubPath = path.join(root, 'stub_webpush.js');
  const stubLog = path.join(root, 'sent.jsonl');
  fs.writeFileSync(stubPath, STUB_SOURCE);
  fs.writeFileSync(stubLog, '');

  const sendToken = newToken();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--require', stubPath, SERVER], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      SEND_TOKEN: sendToken,
      WEBPUSH_DELIVERY_MODE: 'live',       // safe: the stub is what web-push resolves to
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
    try { up = (await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) })).status === 200; } catch { /* not yet */ }
    if (!up) await sleep(100);
  }
  if (!up) throw new Error(`server never answered /health:\n${out}`);

  return {
    port,
    base,
    dataDir,
    sendToken,
    log: () => out,
    pushed: () => fs.readFileSync(stubLog, 'utf8').trim().split('\n').filter(Boolean)
      .map((l) => JSON.parse(JSON.parse(l).payload)),
    call: async (method, pathname, { headers = {}, body } = {}) => {
      const res = await fetch(base + pathname, {
        method,
        headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
      return { status: res.status, json: await res.json().catch(() => null) };
    },
  };
}

test('the real server streams the same envelope it hands web-push, before the fanout', async (t) => {
  const r = receiver();
  const s = await spawned(t, { state: stateDoc(r.entry) });

  const cli = client(s.port, r.token);
  t.after(() => cli.ws.close());
  const first = await cli.caughtUp();
  assert.equal(first[0].type, 'hello');
  assert.equal(first[0].heartbeatSeconds, 60);
  assert.equal(first.at(-1).cursor, null);

  const sent = await s.call('POST', '/send', {
    headers: { 'X-Token': s.sendToken },
    body: { title: 'native wiring', body: 'over the real listener', url: '/', category: 'other' },
  });
  assert.equal(sent.status, 200);

  const streamed = await cli.until((f) => f.title === 'native wiring');
  const pushed = s.pushed().at(-1);
  // One envelope: the native wire, Apple's payload and the response id agree.
  assert.deepEqual(streamed, pushed);
  assert.equal(streamed.id, sent.json.id);
  assert.equal(streamed.type, undefined);

  // A silent send never reaches the native lane...
  const silent = await s.call('POST', '/send', {
    headers: { 'X-Token': s.sendToken },
    body: { title: 'silent must not stream', silent: true },
  });
  assert.equal(silent.status, 200);
  await sleep(300);
  assert.equal(cli.frames.some((f) => f.title === 'silent must not stream'), false);

  // ...and a later ordinary send still arrives, so nothing was left half-hooked.
  await s.call('POST', '/send', { headers: { 'X-Token': s.sendToken }, body: { title: 'after silent' } });
  await cli.until((f) => f.title === 'after silent');

  // A receipt round-trips through the real server and shows up in the real
  // diagnostic route.
  cli.send({ type: 'receipt', id: streamed.id, state: 'notification-posted' });
  await sleep(250);
  const diag = await s.call('GET', '/api/native/receipts', { headers: { 'X-Token': s.sendToken } });
  assert.equal(diag.status, 200);
  assert.equal(diag.json.connections, 1);
  assert.equal(diag.json.metrics.receiptsByState['notification-posted'], 1);
});

test('a receive credential has no send, approve or read authority on the real server', async (t) => {
  const r = receiver();
  const s = await spawned(t, { state: stateDoc(r.entry) });

  const guarded = [
    ['POST', '/send', { title: 'a receiver must never send this' }],
    ['POST', '/api/uac/arm', { requester: 'receiver' }],
    ['POST', '/api/uac/clear', { id: 'x' }],
  ];
  for (const [method, route, body] of guarded) {
    const res = await s.call(method, route, { headers: { 'X-Token': r.token }, body });
    assert.equal(res.status, 401, `${method} ${route}`);
    assert.deepEqual(res.json, { error: 'bad token' });
  }
  for (const route of ['/api/uac/pending', '/api/uac/poll?id=x', '/api/native/receipts']) {
    const res = await s.call('GET', route, { headers: { 'X-Token': r.token } });
    assert.equal(res.status, 401, route);
  }
  // The receive credential is also refused as a query token everywhere.
  const viaQuery = await s.call('GET', `/api/uac/pending?token=${r.token}`);
  assert.equal(viaQuery.status, 401);
  // And nothing was sent to any device.
  assert.deepEqual(s.pushed(), []);

  // The send token, conversely, cannot open the stream.
  const status = await rawUpgrade(s.port, { headers: [PROTO_HEADER, authHeader(s.sendToken)] });
  assert.match(status, /^HTTP\/1\.1 401\b/);
});

test('live UAC capability is separate from receive authority and receipts never decide', async (t) => {
  const r = receiver();
  const s = await spawned(t, { state: stateDoc(r.entry) });
  const cli = client(s.port, r.token);
  t.after(() => cli.ws.close());
  await cli.caughtUp();
  const armed = await s.call('POST', '/api/uac/arm', {
    headers: { 'X-Token': s.sendToken }, body: { requester: 'synthetic native QA' },
  });
  assert.equal(armed.status, 200);
  const denied = await s.call('POST', '/api/uac/decide', {
    headers: { 'X-Token': r.token }, body: { id: armed.json.id, action: 'approve' },
  });
  assert.equal(denied.status, 401, 'receive bearer alone cannot decide');
  const sent = await s.call('POST', '/send', {
    headers: { 'X-Token': s.sendToken },
    // Deliberately mislabel category: capability sensitivity comes from URL.
    body: { title: 'synthetic live approval', category: 'other', url: armed.json.path },
  });
  assert.equal(sent.status, 200);
  const live = await cli.until((f) => f.id === sent.json.id);
  assert.equal(live.url, armed.json.path);
  cli.send({ type: 'receipt', id: live.id, state: 'received' });
  cli.send({ type: 'receipt', id: live.id, state: 'notification-posted' });
  await sleep(100);
  const pending = await s.call('GET', `/api/uac/poll?id=${armed.json.id}`, {
    headers: { 'X-Token': s.sendToken },
  });
  assert.equal(pending.json.decision, null, 'receipts must never approve or deny');
  const stored = fs.readFileSync(path.join(s.dataDir, 'messages.json'), 'utf8');
  assert.equal(stored.includes(armed.json.token), false);
  assert.equal(s.log().includes(armed.json.token), false);
  const resumed = client(s.port, r.token);
  t.after(() => resumed.ws.close());
  const replay = await resumed.caughtUp();
  assert.equal(replay.some((f) => f.id === live.id), false);
  assert.equal(JSON.stringify(replay).includes(armed.json.token), false);
});

test('a broken or absent native lane never disturbs the iPhone lane', async (t) => {
  for (const [name, opts] of Object.entries({
    'with no receiver file at all': {},
    'with a world-readable receiver file': { state: stateDoc(receiver().entry), mode: 0o644 },
    'with an unparseable receiver file': { state: '{ broken', mode: 0o600 },
  })) {
    await t.test(name, async (tt) => {
      const s = await spawned(tt, opts);
      const health = await s.call('GET', '/health');
      assert.equal(health.status, 200);
      const sent = await s.call('POST', '/send', {
        headers: { 'X-Token': s.sendToken },
        body: { title: 'iphone still works' },
      });
      assert.equal(sent.status, 200);
      assert.equal(sent.json.delivered, 1);
      assert.equal(s.pushed().at(-1).title, 'iphone still works');
      // Native is off, so no credential opens the stream.
      const status = await rawUpgrade(s.port, { headers: [PROTO_HEADER, authHeader(newToken())] });
      assert.match(status, /^HTTP\/1\.1 401\b/);
      // And the server never repaired or replaced the file it refused.
      const file = path.join(s.dataDir, 'native-receivers.json');
      if (opts.state !== undefined && opts.state !== null) {
        assert.equal(fs.existsSync(file), true);
        if (typeof opts.state === 'string') assert.equal(fs.readFileSync(file, 'utf8'), opts.state);
      } else {
        assert.equal(fs.existsSync(file), false);
      }
      // No credential or message text ever reaches the log.
      assert.equal(s.log().includes(s.sendToken), false);
      assert.equal(s.log().includes('iphone still works'), false);
    });
  }
});

test('the real server resumes a native client from its cursor across a reconnect', async (t) => {
  const r = receiver();
  const s = await spawned(t, { state: stateDoc(r.entry) });

  const first = client(s.port, r.token);
  await first.caughtUp();
  await s.call('POST', '/send', { headers: { 'X-Token': s.sendToken }, body: { title: 'one' } });
  const one = await first.until((f) => f.title === 'one');
  first.ws.close();
  await first.closed();

  // Sent while nothing is listening: the history row is what carries it.
  await s.call('POST', '/send', { headers: { 'X-Token': s.sendToken }, body: { title: 'two' } });
  await s.call('POST', '/send', { headers: { 'X-Token': s.sendToken }, body: { title: 'three', silent: true } });

  const again = client(s.port, r.token, { cursor: one.id });
  t.after(() => again.ws.close());
  const frames = await again.caughtUp();
  assert.equal(metas(frames).some((f) => f.type === 'gap'), false);
  assert.deepEqual(envelopes(frames).map((e) => e.title), ['two']);
  assert.equal(frames.at(-1).type, 'caught-up');
});
