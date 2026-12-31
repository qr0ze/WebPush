'use strict';

// Subscription URLs and keys stay in the legacy store. This sidecar contains
// management metadata only; the dashboard never returns transport credentials.
const crypto = require('crypto');

const STATE_FILE = 'destinations.json';
const MAX_DESTINATIONS = 64;
const MAX_LABEL = 80;
const MAX_ENDPOINT = 2048;
const WEB_PUSH_BYTES = 3993;
const ID_RE = /^[0-9a-f]{64}$/;
const CONTROLS = /[\u0000-\u001f\u007f]/;
const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const destinationId = (endpoint) => crypto.createHash('sha256').update(endpoint).digest('hex');

function label(value) {
  if (typeof value !== 'string' || value.length > MAX_LABEL || CONTROLS.test(value)
      || Buffer.from(value, 'utf8').toString('utf8') !== value || !value.trim()) {
    return { error: `device label must contain 1 to ${MAX_LABEL} characters without controls` };
  }
  return { value: value.trim() };
}

function canonicalKey(value, bytes) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const decoded = Buffer.from(value, 'base64url');
  return decoded.length === bytes && decoded.toString('base64url') === value ? decoded : null;
}

function trustedProvider(host) {
  return host.endsWith('.push.apple.com')
    || host === 'fcm.googleapis.com'
    || host === 'updates.push.services.mozilla.com';
}

function normalizeSubscription(input) {
  if (!record(input) || Object.keys(input).some((k) => !['endpoint', 'keys', 'expirationTime', 'deviceLabel'].includes(k))) {
    return { error: 'subscription must contain only endpoint, keys, expirationTime and optional deviceLabel' };
  }
  if (typeof input.endpoint !== 'string' || input.endpoint.length > MAX_ENDPOINT
      || CONTROLS.test(input.endpoint) || /\s|\\/.test(input.endpoint)
      || Buffer.from(input.endpoint, 'utf8').toString('utf8') !== input.endpoint) return { error: 'invalid subscription endpoint' };
  let endpoint;
  try { endpoint = new URL(input.endpoint); } catch { return { error: 'invalid subscription endpoint' }; }
  if (endpoint.protocol !== 'https:' || (endpoint.port && endpoint.port !== '443')
      || endpoint.username || endpoint.password || endpoint.hash || !trustedProvider(endpoint.hostname)) {
    return { error: 'subscription endpoint must use a trusted HTTPS push provider' };
  }
  if (!record(input.keys) || Object.keys(input.keys).length !== 2
      || !Object.hasOwn(input.keys, 'p256dh') || !Object.hasOwn(input.keys, 'auth')) return { error: 'invalid subscription keys' };
  const publicKey = canonicalKey(input.keys.p256dh, 65);
  const auth = canonicalKey(input.keys.auth, 16);
  if (!publicKey || publicKey[0] !== 4 || !auth) return { error: 'invalid subscription keys' };
  try { crypto.ECDH.convertKey(publicKey, 'prime256v1'); } catch { return { error: 'invalid subscription keys' }; }
  const expiration = input.expirationTime === undefined ? null : input.expirationTime;
  if (expiration !== null && (!Number.isSafeInteger(expiration) || expiration <= 0)) return { error: 'invalid subscription expiration' };
  let deviceLabel;
  if (input.deviceLabel !== undefined) {
    const checked = label(input.deviceLabel);
    if (checked.error) return checked;
    deviceLabel = checked.value;
  }
  return { subscription: { endpoint: endpoint.href, keys: { p256dh: input.keys.p256dh, auth: input.keys.auth }, expirationTime: expiration }, deviceLabel };
}

function validTime(v) {
  return v === null || (typeof v === 'string' && new Date(v).toISOString() === v);
}

function validateState(doc) {
  if (!record(doc) || doc.schema !== 1 || Object.keys(doc).length !== 2 || !record(doc.destinations)
      || Object.keys(doc.destinations).length > MAX_DESTINATIONS) throw new Error('invalid destination metadata');
  for (const [id, m] of Object.entries(doc.destinations)) {
    if (!ID_RE.test(id) || !record(m) || Object.keys(m).sort().join(',') !== 'createdAt,enabled,label,lastDelivery,lastRegisteredAt'
        || label(m.label).error || typeof m.enabled !== 'boolean' || !validTime(m.createdAt) || !validTime(m.lastRegisteredAt)) {
      throw new Error('invalid destination metadata');
    }
    if (m.lastDelivery !== null) {
      const d = m.lastDelivery;
      if (!record(d) || Object.keys(d).sort().join(',') !== 'at,state,statusCode,summary'
          || !['accepted', 'failed', 'expired'].includes(d.state) || !validTime(d.at) || d.at === null
          || typeof d.summary !== 'boolean' || (d.statusCode !== null && (!Number.isInteger(d.statusCode) || d.statusCode < 100 || d.statusCode > 599))) {
        throw new Error('invalid destination metadata');
      }
    }
  }
  return doc;
}

function providerFor(endpoint) {
  try { return new URL(endpoint).hostname; } catch { return 'unknown'; }
}

function routingDetails(subscription) {
  try {
    const endpoint = new URL(subscription.endpoint);
    const tail = endpoint.pathname.slice(-12);
    return { transport: 'webpush', endpointOrigin: endpoint.origin,
      endpointPathPreview: endpoint.pathname.length > 24 && /^[A-Za-z0-9_-]{12}$/.test(tail)
        ? `/…${tail}${endpoint.search ? '?[redacted]' : ''}` : '/[redacted]',
      endpointFingerprint: destinationId(subscription.endpoint), encryption: 'aes128gcm',
      keyFingerprint: crypto.createHash('sha256').update(String(subscription.keys?.p256dh || '')).digest('hex'),
      hasAuthSecret: typeof subscription.keys?.auth === 'string' && subscription.keys.auth.length > 0 };
  } catch { return undefined; }
}

function createDestinations({ read, write, getSubscriptions, replaceSubscriptions }) {
  let state;
  try { state = validateState(read(STATE_FILE, { schema: 1, destinations: {} })); }
  catch { throw new Error('destinations.json is invalid (refusing to forget management state)'); }
  const meta = (sub) => state.destinations[destinationId(sub.endpoint)] || {
    label: 'Web Push device', enabled: true, createdAt: null, lastRegisteredAt: null, lastDelivery: null,
  };
  function persist(entries, subscriptions = getSubscriptions()) {
    const present = new Set(subscriptions.map((s) => destinationId(s.endpoint)));
    const destinations = Object.fromEntries(Object.entries(entries).filter(([id]) => present.has(id)));
    const next = { schema: 1, destinations };
    write(STATE_FILE, next);
    state = next;
  }
  function list() {
    return getSubscriptions().map((sub) => ({
      id: destinationId(sub.endpoint), kind: 'webpush', ...meta(sub),
      provider: providerFor(sub.endpoint), expirationTime: sub.expirationTime || null,
      details: routingDetails(sub),
    }));
  }
  function subscribe(input, { allowNew = true } = {}) {
    const normalized = normalizeSubscription(input);
    if (normalized.error) return { status: 400, error: normalized.error };
    const sub = normalized.subscription;
    const current = getSubscriptions();
    const i = current.findIndex((s) => s.endpoint === sub.endpoint);
    if (i === -1 && !allowNew) return { status: 403, error: 'enrollment is closed' };
    if (i === -1 && current.length >= MAX_DESTINATIONS) return { status: 409, error: 'destination limit reached' };
    const id = destinationId(sub.endpoint);
    const previous = state.destinations[id];
    const now = new Date().toISOString();
    const updated = { ...meta(sub),
      label: previous ? previous.label : (normalized.deviceLabel || 'Web Push device'),
      createdAt: previous ? previous.createdAt : (i === -1 ? now : null), lastRegisteredAt: now,
    };
    // Management policy lands first. A failed metadata write cannot activate a
    // new registration; an interrupted subscription write leaves a harmless
    // sidecar entry that the roster ignores and the next write removes.
    const next = current.slice();
    if (i === -1) next.push(sub); else next[i] = sub;
    persist({ ...state.destinations, [id]: updated }, next);
    replaceSubscriptions(next);
    return { status: 201, ok: true, id };
  }
  function remove(id) {
    const current = getSubscriptions();
    if (!ID_RE.test(id) || !current.some((s) => destinationId(s.endpoint) === id)) return { status: 404, error: 'destination not found' };
    replaceSubscriptions(current.filter((s) => destinationId(s.endpoint) !== id));
    const next = { ...state.destinations };
    delete next[id];
    persist(next);
    return { status: 200, ok: true };
  }
  function unsubscribe(endpoint) {
    if (typeof endpoint !== 'string') return { status: 400, error: 'missing subscription endpoint' };
    const id = destinationId(endpoint);
    const result = remove(id);
    return result.status === 404 ? { status: 200, ok: true } : result;
  }
  function patch(id, input) {
    const sub = getSubscriptions().find((s) => destinationId(s.endpoint) === id);
    if (!sub) return { status: 404, error: 'destination not found' };
    if (!record(input) || !Object.keys(input).length || Object.keys(input).some((k) => !['label', 'enabled'].includes(k))) {
      return { status: 400, error: 'provide label and/or enabled' };
    }
    const updated = { ...meta(sub) };
    if (Object.hasOwn(input, 'label')) {
      const checked = label(input.label);
      if (checked.error) return { status: 400, error: checked.error };
      updated.label = checked.value;
    }
    if (Object.hasOwn(input, 'enabled')) {
      if (typeof input.enabled !== 'boolean') return { status: 400, error: 'enabled must be a boolean' };
      updated.enabled = input.enabled;
    }
    persist({ ...state.destinations, [id]: updated });
    return { status: 200, ok: true, destination: list().find((d) => d.id === id) };
  }
  function outcomes(rows) {
    const present = new Set(getSubscriptions().map((s) => s.endpoint));
    const next = { ...state.destinations };
    for (const { subscription, outcome } of rows) {
      if (!present.has(subscription.endpoint)) continue; // never resurrect a deleted recipient
      next[destinationId(subscription.endpoint)] = { ...meta(subscription), lastDelivery: outcome };
    }
    if (rows.length) persist(next);
  }
  // An enrolled device proves itself with its own push endpoint and auth secret.
  // Disabling or removing it in the dashboard ends that access at once.
  function authenticate(input) {
    if (!record(input) || typeof input.endpoint !== 'string') return null;
    const sub = getSubscriptions().find((s) => s.endpoint === input.endpoint);
    const given = canonicalKey(input.auth, 16);
    const expected = canonicalKey(sub?.keys?.auth, 16);
    if (!given || !expected || !crypto.timingSafeEqual(given, expected) || !meta(sub).enabled) return null;
    return { id: destinationId(sub.endpoint), since: meta(sub).createdAt };
  }
  return { list, subscribe, patch, remove, unsubscribe, outcomes, authenticate,
    enabled: (sub) => meta(sub).enabled,
    pruneMetadata: () => persist(state.destinations),
  };
}

// Existing workers understand the same envelope. Only an oversized Apple copy
// changes; native delivery and retained history always keep the complete frame.
function webPushPayload(frame) {
  if (Buffer.byteLength(frame, 'utf8') <= WEB_PUSH_BYTES) return { frame, summary: false };
  const wire = JSON.parse(frame);
  const summarized = { ...wire, body: 'Summary: Open Push for the full notification.', summary: true };
  let compact = JSON.stringify(summarized);
  if (Buffer.byteLength(compact, 'utf8') > WEB_PUSH_BYTES) {
    summarized.url = '/';
    compact = JSON.stringify(summarized);
  }
  if (Buffer.byteLength(compact, 'utf8') > WEB_PUSH_BYTES) throw new Error('Web Push summary exceeds payload bound');
  return { frame: compact, summary: true };
}

function createDashboardAuthorizer(token) {
  const tokenDigest = crypto.createHash('sha256').update(token).digest();
  return function authorize(req, res, next) {
    res.set('Cache-Control', 'no-store');
    let count = 0;
    let value = '';
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i].toLowerCase() === 'x-dashboard-token') { count += 1; value = req.rawHeaders[i + 1]; }
    }
    if (count !== 1 || !canonicalKey(value, 32)
        || !crypto.timingSafeEqual(crypto.createHash('sha256').update(value).digest(), tokenDigest)) {
      return res.status(401).json({ error: 'dashboard authentication required' });
    }
    next();
  };
}

function attachDashboard({ app, token, registry, history, release, native, forwarding, testDestination }) {
  const authorize = createDashboardAuthorizer(token);
  app.use('/api/dashboard', authorize);
  app.use('/api/destinations', authorize);
  app.use('/api/forwarding', authorize);
  app.get('/api/dashboard', (_req, res) => {
    const web = registry.list();
    const n = native();
    res.json({ ok: true, generatedAt: new Date().toISOString(), release: release(),
      stats: { webpush: { registered: web.length, enabled: web.filter((d) => d.enabled).length },
        native: { enabled: n.enabled, receivers: n.receivers, connections: n.connections } },
      destinations: [...web, ...n.roster], messages: history(),
      native: { limits: n.limits, metrics: n.metrics, receipts: n.sample },
      capabilities: { destinationTest: typeof testDestination === 'function' },
      ...(forwarding ? { forwarding: forwarding.snapshot() } : {}),
    });
  });
  function mutate(fn) {
    return (req, res) => {
      try { const { status, ...body } = fn(req); res.status(status).json(body); }
      catch { res.status(503).json({ error: 'could not persist destination change' }); }
    };
  }
  app.patch('/api/destinations/:id', mutate((req) => registry.patch(req.params.id, req.body)));
  app.delete('/api/destinations/:id', mutate((req) => registry.remove(req.params.id)));
  if (testDestination) app.post('/api/destinations/:id/test', async (req, res) => {
    if (req.hasJsonBody !== true || !record(req.body) || Object.keys(req.body).length) return res.status(400).json({ error: 'destination tests require an empty JSON object' });
    try {
      const { status, ...body } = await testDestination(req.params.id);
      res.status(status).json(body);
    } catch { res.status(503).json({ error: 'destination test could not be completed' }); }
  });
  if (forwarding) {
    function policyMutation(fn) {
      return (req, res) => {
        try { const { status, ...body } = fn(req); res.status(status).json(body); }
        catch { res.status(503).json({ error: 'could not persist forwarding change' }); }
      };
    }
    app.patch('/api/forwarding', policyMutation((req) => forwarding.patch(req.body)));
    app.post('/api/forwarding/rules', policyMutation((req) => forwarding.add(req.body)));
    app.delete('/api/forwarding/rules/:id', policyMutation((req) => forwarding.remove(req.params.id, req.body)));
  }
}

module.exports = { createDestinations, createDashboardAuthorizer, normalizeSubscription, destinationId, webPushPayload, attachDashboard,
  LIMITS: Object.freeze({ destinations: MAX_DESTINATIONS, label: MAX_LABEL, endpoint: MAX_ENDPOINT, webPushBytes: WEB_PUSH_BYTES }) };
