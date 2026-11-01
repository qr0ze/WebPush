'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createDestinations, normalizeSubscription, destinationId, webPushPayload, LIMITS } = require('../destinations');

function subscription(suffix = 'one') {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return { endpoint: `https://web.push.apple.com/${suffix}`, expirationTime: null,
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
}

function registry(initial = [], metadata) {
  let subscriptions = structuredClone(initial);
  let stored = metadata;
  let failWrites = false;
  const writes = [];
  const instance = createDestinations({
    read: (_file, fallback) => stored === undefined ? fallback : stored,
    write: (_file, doc) => { if (failWrites) throw new Error('synthetic write failure'); stored = structuredClone(doc); writes.push(stored); },
    getSubscriptions: () => subscriptions,
    replaceSubscriptions: (next) => { subscriptions = next; },
  });
  return { instance, subscriptions: () => subscriptions, state: () => stored, writes,
    fail: () => { failWrites = true; } };
}

test('valid subscriptions use independent keys and trusted provider endpoints', () => {
  for (const host of ['web.push.apple.com', 'other.push.apple.com', 'fcm.googleapis.com', 'updates.push.services.mozilla.com']) {
    const sub = subscription();
    sub.endpoint = `https://${host}/opaque`;
    const got = normalizeSubscription({ ...sub, deviceLabel: '  Second iPhone  ' });
    assert.equal(got.subscription.endpoint, sub.endpoint);
    assert.equal(got.deviceLabel, 'Second iPhone');
    assert.deepEqual(got.subscription.keys, sub.keys);
  }
});

test('arbitrary hosts, credentials, ports and malformed shapes are refused before storage', () => {
  const sub = subscription();
  const invalid = ['http://web.push.apple.com/x', 'https://localhost/x', 'https://127.0.0.1/x',
    'https://web.push.apple.com.evil.invalid/x', 'https://evilpush.apple.com/x',
    'https://web.push.apple.com:8443/x', 'https://user:secret@web.push.apple.com/x',
    'https://web.push.apple.com/x#secret', 'https://web.push.apple.com/\nx',
    'https://web.push.apple.com/\uD800', 'https://web.push.apple.com/\\x'];
  const r = registry();
  for (const endpoint of invalid) assert.equal(r.instance.subscribe({ ...sub, endpoint }).status, 400, endpoint);
  for (const input of [null, [], {}, { ...sub, other: 'secret' }, { ...sub, deviceLabel: '' },
    { ...sub, deviceLabel: 'x'.repeat(81) }, { ...sub, deviceLabel: '\nname' },
    { ...sub, expirationTime: 0 }, { ...sub, expirationTime: '12' }]) {
    assert.equal(r.instance.subscribe(input).status, 400);
  }
  assert.equal(r.writes.length, 0);
  assert.equal(r.subscriptions().length, 0);
});

test('canonical and valid P-256/auth material is required', () => {
  const sub = subscription();
  for (const keys of [{}, { ...sub.keys, extra: true }, { ...sub.keys, auth: sub.keys.auth + '=' },
    { ...sub.keys, p256dh: sub.keys.p256dh.slice(0, -1) + 'B' },
    { ...sub.keys, auth: crypto.randomBytes(15).toString('base64url') },
    { ...sub.keys, p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64)]).toString('base64url') }]) {
    assert.match(normalizeSubscription({ ...sub, keys }).error, /keys/);
  }
});

test('legacy metadata absence preserves delivery and roster excludes endpoint/keys', () => {
  const sub = subscription();
  const r = registry([sub]);
  const [row] = r.instance.list();
  assert.equal(row.id, destinationId(sub.endpoint));
  assert.equal(row.enabled, true);
  assert.equal(row.createdAt, null);
  assert.equal(r.writes.length, 0, 'reading a roster does not create state');
  const blob = JSON.stringify(row);
  for (const secret of [sub.endpoint, sub.keys.p256dh, sub.keys.auth]) assert.equal(blob.includes(secret), false);
});

test('routing details distinguish subscriptions while masking full paths, query credentials and encryption keys', () => {
  const first = subscription('private-prefix-abcdefghijklmnopqrstuvwxyz?capability=secret-first');
  const second = { ...first, endpoint: first.endpoint.replace('secret-first', 'secret-second') };
  const third = subscription('different-private-prefix-123456789012345678901234567890');
  const r = registry([first, second, third]);
  const rows = r.instance.list();
  assert.equal(new Set(rows.map((row) => row.id)).size, 3);
  assert.deepEqual(rows.map((row) => row.details.endpointFingerprint), rows.map((row) => row.id));
  assert.equal(rows[0].details.keyFingerprint, rows[1].details.keyFingerprint, 'subscription routing is independent of a reused device public key');
  assert.notEqual(rows[0].details.keyFingerprint, rows[2].details.keyFingerprint);
  assert.equal(rows[0].details.endpointPathPreview, rows[1].details.endpointPathPreview, 'query values must never enter the path preview');
  for (const row of rows) {
    assert.equal(row.details.transport, 'webpush'); assert.equal(row.details.encryption, 'aes128gcm');
    assert.equal(row.details.endpointOrigin, 'https://web.push.apple.com'); assert.equal(row.details.hasAuthSecret, true);
    assert.match(row.details.endpointFingerprint, /^[a-f0-9]{64}$/); assert.match(row.details.keyFingerprint, /^[a-f0-9]{64}$/);
    assert.ok(row.details.endpointPathPreview.length <= 160); assert.match(row.details.endpointPathPreview, /…|\*|\[redacted\]/);
  }
  const output = JSON.stringify(rows);
  for (const secret of [first.endpoint, second.endpoint, third.endpoint, 'private-prefix', 'secret-first', 'secret-second',
    first.keys.p256dh, first.keys.auth, third.keys.p256dh, third.keys.auth]) assert.equal(output.includes(secret), false);
});

test('short paths or punctuation-bearing routing tails are fully masked rather than copied as capabilities', () => {
  const first = subscription('short-secret');
  const second = subscription('long-sensitive-prefix/not!safe.tail');
  const rows = registry([first, second]).instance.list();
  assert.deepEqual(rows.map((row) => row.details.endpointPathPreview), ['/[redacted]', '/[redacted]']);
  assert.notEqual(rows[0].details.endpointFingerprint, rows[1].details.endpointFingerprint);
  assert.equal(rows.every((row) => row.createdAt === null && row.lastRegisteredAt === null), true);
});

test('multiple registrations, management choices and timestamps survive reconciliation and restart', () => {
  const a = subscription('a');
  const b = subscription('b');
  const r = registry();
  const first = r.instance.subscribe({ ...a, deviceLabel: 'First phone' });
  assert.equal(first.status, 201);
  assert.equal(r.instance.subscribe({ ...b, deviceLabel: 'Second phone' }).status, 201);
  const createdAt = r.instance.list()[0].createdAt;
  assert.equal(r.instance.patch(first.id, { label: 'Admin name', enabled: false }).status, 200);
  assert.equal(r.instance.subscribe({ ...a, deviceLabel: 'Old phone name' }).status, 201);
  assert.equal(r.subscriptions().length, 2);
  const row = r.instance.list()[0];
  assert.equal(row.label, 'Admin name');
  assert.equal(row.enabled, false);
  assert.equal(row.createdAt, createdAt);
  assert.ok(row.lastRegisteredAt);
  const restarted = registry(r.subscriptions(), r.state());
  assert.deepEqual(restarted.instance.list(), r.instance.list());
  assert.equal(restarted.instance.enabled(a), false);
});

test('management validation cannot introduce arbitrary metadata', () => {
  const a = subscription();
  const r = registry([a]);
  const id = destinationId(a.endpoint);
  for (const body of [{}, [], { enabled: 'false' }, { label: '\n' }, { endpoint: 'https://evil.invalid/' }, { label: 'x', token: 'secret' }]) {
    assert.equal(r.instance.patch(id, body).status, 400);
  }
  assert.equal(r.instance.patch('native:one', { enabled: false }).status, 404);
  assert.equal(r.writes.length, 0);
});

test('registration count is bounded while existing subscriptions can reconcile', () => {
  const initial = Array.from({ length: LIMITS.destinations }, (_, i) => subscription(String(i)));
  const r = registry(initial);
  assert.equal(r.instance.subscribe(subscription('overflow')).status, 409);
  assert.equal(r.instance.subscribe(initial[0]).status, 201);
  assert.equal(r.subscriptions().length, LIMITS.destinations);
});

test('failed metadata writes leave a new registration inactive and management policy unchanged', () => {
  const a = subscription();
  const r = registry([a]);
  const id = destinationId(a.endpoint);
  r.instance.patch(id, { enabled: false });
  r.fail();
  assert.throws(() => r.instance.patch(id, { enabled: true }));
  assert.equal(r.instance.enabled(a), false);
  assert.throws(() => r.instance.subscribe(subscription('new')));
  assert.equal(r.subscriptions().length, 1);
});

test('deletion and late outcomes cannot resurrect a removed destination', () => {
  const a = subscription('a');
  const b = subscription('b');
  const r = registry([a, b]);
  r.instance.subscribe(a);
  assert.equal(r.instance.remove(destinationId(a.endpoint)).status, 200);
  r.instance.outcomes([{ subscription: a, outcome: { state: 'accepted', statusCode: 201, at: new Date().toISOString(), summary: false } }]);
  assert.equal(r.instance.list().length, 1);
  assert.equal(Object.hasOwn(r.state().destinations, destinationId(a.endpoint)), false);
  assert.equal(r.instance.unsubscribe(a.endpoint).status, 200);
  assert.equal(r.instance.unsubscribe(undefined).status, 400);
});

test('malformed existing sidecars fail closed instead of enabling a disabled recipient', () => {
  for (const state of [null, [], {}, { schema: 2, destinations: {} }, { schema: 1, destinations: { secret: {} } }]) {
    assert.throws(() => registry([subscription()], state), /refusing to forget/);
  }
  const r = registry([subscription()]);
  r.instance.patch(r.instance.list()[0].id, { enabled: false });
  const bad = structuredClone(r.state());
  Object.values(bad.destinations)[0].createdAt = 'invalid date';
  assert.throws(() => registry(r.subscriptions(), bad), /refusing to forget/);
});

test('Apple summaries preserve complete source data and remain under the UTF-8 wire bound', () => {
  const original = { id: 'event', title: '一'.repeat(200), body: '一'.repeat(2000), tag: '一'.repeat(200), url: '/approve?id=one&t=synthetic', category: 'uac' };
  const frame = JSON.stringify(original);
  const got = webPushPayload(frame);
  const wire = JSON.parse(got.frame);
  assert.equal(got.summary, true);
  assert.equal(wire.id, original.id);
  assert.equal(wire.title, original.title);
  assert.equal(wire.url, original.url, 'preserve an approval link when the summary fits');
  assert.match(wire.body, /Summary: Open Push/);
  assert.ok(Buffer.byteLength(got.frame) <= LIMITS.webPushBytes);
  assert.equal(JSON.parse(frame).body, original.body, 'full history/native source was not changed');
  const longUrl = webPushPayload(JSON.stringify({ ...original, url: '/' + '一'.repeat(2000) }));
  assert.equal(JSON.parse(longUrl.frame).url, '/');
  assert.ok(Buffer.byteLength(longUrl.frame) <= LIMITS.webPushBytes);
  const small = JSON.stringify({ id: 'event', title: 'Normal', body: 'Complete', url: '/' });
  assert.deepEqual(webPushPayload(small), { frame: small, summary: false });
});
