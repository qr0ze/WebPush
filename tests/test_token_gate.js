'use strict';
// Focused token-gate test for the six SEND_TOKEN-guarded routes.
//
// The e2e suite runs against the promoted LIVE release and must never hold the
// send token (every guarded route there is proved by its refusal only). This
// test is the complement: it spawns server.js on a scratch loopback port with a
// scratch DATA_DIR and WEBPUSH_DELIVERY_MODE=disabled, so it can prove the
// positive path too — the exact token is accepted (2xx) and a missing, wrong or
// array token is refused with 401 — without touching data/ or a real device.
//
// Run: node tests/test_token_gate.js   (exit 0 = every case passed)

const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const SERVER = path.join(__dirname, '..', 'server.js');
// WRONG differs from GOOD in its first byte and has the same length, so the
// refusal goes through the full constant-time compare rather than a length
// short-circuit — exactly the case the old !== compare handled worst.
const GOOD = 'tokengate-good-0123456789abcdef';
const WRONG = 'Xokengate-good-0123456789abcdef';

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`ok   ${name}`); }
  else { failed++; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}

async function call(base, method, pathname, { headers = {}, body } = {}) {
  const res = await fetch(base + pathname, {
    method,
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json };
}

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const port = srv.address().port;
    srv.close(() => resolve(port));
  });
});

async function waitHealthy(base, child) {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode})`);
    try {
      const r = await call(base, 'GET', '/health');
      if (r.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server never answered /health');
}

// Every guarded route must refuse each bad-token shape with 401 'bad token'.
// `path` and `extra` let the caller aim at an armed id; `arrayAs` picks where
// the array token goes (query for header/query routes, body `t` for decide).
async function refusals(base, route, { method, path, extra = {}, arrayAs = 'query' }) {
  const cases = {
    missing: { headers: {} },
    wrong: { headers: { 'X-Token': WRONG } },
    array: arrayAs === 'query'
      ? { path: `${path}${path.includes('?') ? '&' : '?'}token=a&token=b` }
      : { body: { ...extra, t: ['a', 'b'] } },
  };
  for (const [shape, c] of Object.entries(cases)) {
    const r = await call(base, method, c.path || path, {
      headers: c.headers, body: c.body === undefined ? (method === 'GET' ? undefined : extra) : c.body,
    });
    check(`${route} refuses ${shape} token`,
      r.status === 401 && r.json && r.json.error === 'bad token',
      `got ${r.status} ${JSON.stringify(r.json)}`);
  }
}

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webpush-token-gate-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      SEND_TOKEN: GOOD,
      WEBPUSH_DELIVERY_MODE: 'disabled',
    },
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });

  try {
    await waitHealthy(base, child);

    // --- /send (the ntfy replacement) ---------------------------------------
    await refusals(base, 'POST /send', { method: 'POST', path: '/send', extra: { title: 'must not send' } });
    const goodSend = await call(base, 'POST', '/send', {
      headers: { 'X-Token': GOOD },
      body: { title: 'token-gate test', silent: true },
    });
    check('POST /send accepts the exact token',
      goodSend.status === 200 && goodSend.json && goodSend.json.ok === true,
      `got ${goodSend.status} ${JSON.stringify(goodSend.json)}`);

    // The envelope bounds (wp-xqk) sit BEHIND this gate, never in front of it.
    // A body that the envelope would refuse must still answer 401 without the
    // token: an anonymous caller learns nothing about which fields exist, and
    // a 400 here would mean the server had already parsed and judged an
    // untrusted payload.
    const badBodies = [
      { title: 'x', ttl: 0 },
      { title: 'x', url: '//evil.example' },
      { title: 'x'.repeat(201) },
    ];
    for (const body of badBodies) {
      const r = await call(base, 'POST', '/send', { headers: { 'X-Token': WRONG }, body });
      check(`POST /send answers 401 (not 400) for ${JSON.stringify(body).slice(0, 40)} without the token`,
        r.status === 401 && r.json && r.json.error === 'bad token',
        `got ${r.status} ${JSON.stringify(r.json)}`);
    }
    // With the token, the same bodies are refused by the envelope instead.
    for (const body of badBodies) {
      const r = await call(base, 'POST', '/send', { headers: { 'X-Token': GOOD }, body });
      check(`POST /send answers 400 for ${JSON.stringify(body).slice(0, 40)} with the token`,
        r.status === 400 && r.json && typeof r.json.error === 'string' && r.json.error !== 'bad token',
        `got ${r.status} ${JSON.stringify(r.json)}`);
    }

    // --- /api/uac/arm (watcher-only) ----------------------------------------
    await refusals(base, 'POST /api/uac/arm', { method: 'POST', path: '/api/uac/arm', extra: { requester: 'token-gate' } });
    const arm = await call(base, 'POST', '/api/uac/arm', {
      headers: { 'X-Token': GOOD },
      body: { requester: 'token-gate' },
    });
    check('POST /api/uac/arm accepts the exact token',
      arm.status === 200 && arm.json && arm.json.ok === true && arm.json.id,
      `got ${arm.status} ${JSON.stringify(arm.json)}`);
    const id = arm.json && arm.json.id;

    // --- /api/uac/pending ----------------------------------------------------
    await refusals(base, 'GET /api/uac/pending', { method: 'GET', path: '/api/uac/pending' });
    const pending = await call(base, 'GET', '/api/uac/pending', { headers: { 'X-Token': GOOD } });
    check('GET /api/uac/pending accepts the exact token',
      pending.status === 200 && Array.isArray(pending.json) && pending.json.some((e) => e.id === id),
      `got ${pending.status} ${JSON.stringify(pending.json)}`);

    // --- /api/uac/poll -------------------------------------------------------
    await refusals(base, 'GET /api/uac/poll', { method: 'GET', path: `/api/uac/poll?id=${id}` });
    const poll = await call(base, 'GET', `/api/uac/poll?id=${id}`, { headers: { 'X-Token': GOOD } });
    check('GET /api/uac/poll accepts the exact token',
      poll.status === 200 && poll.json && poll.json.ok === true,
      `got ${poll.status} ${JSON.stringify(poll.json)}`);

    // --- /api/uac/decide (send token via header; array via body `t`) ---------
    // decide looks the entry up first, so every case below aims at the live id.
    await refusals(base, 'POST /api/uac/decide', {
      method: 'POST', path: '/api/uac/decide', extra: { id, action: 'approve' }, arrayAs: 'body',
    });
    const decide = await call(base, 'POST', '/api/uac/decide', {
      headers: { 'X-Token': GOOD },
      body: { id, action: 'approve' },
    });
    check('POST /api/uac/decide accepts the exact token',
      decide.status === 200 && decide.json && decide.json.decision === 'approve',
      `got ${decide.status} ${JSON.stringify(decide.json)}`);

    // --- /api/uac/clear (refusals first: the good case deletes the entry) ----
    await refusals(base, 'POST /api/uac/clear', { method: 'POST', path: '/api/uac/clear', extra: { id } });
    const clear = await call(base, 'POST', '/api/uac/clear', {
      headers: { 'X-Token': GOOD },
      body: { id },
    });
    check('POST /api/uac/clear accepts the exact token',
      clear.status === 200 && clear.json && clear.json.ok === true,
      `got ${clear.status} ${JSON.stringify(clear.json)}`);
  } catch (e) {
    failed++;
    console.log(`FAIL harness — ${e.message}`);
  } finally {
    child.kill('SIGTERM');
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  }

  if (failed) {
    console.log(`\n${failed} failed, ${passed} passed. server output:\n${out}`);
    process.exit(1);
  }
  console.log(`\nall ${passed} token-gate cases passed`);
})();
