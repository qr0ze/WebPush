// Focused unit test for the app.js history-render cache (wp-t3s).
//
// app.js is browser code, so it is evaluated in a `vm` sandbox with a minimal
// DOM stub — enough for boot(): a service worker holding this device's push
// subscription (or none), a stubbed fetch queue, and a Date whose clock the
// test moves. Property under test: an unchanged history body must keep the rendered card ELEMENTS (and their
// listeners) across polls while still re-aging the .time spans; any new
// message — or a failed poll — must fall back to the full rebuild.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const APP_JS = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'app.js');

class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.className = '';
    this.textContent = '';
    this.title = '';
    this.disabled = false;
    this._listeners = {};
  }
  appendChild(c) { this.children.push(c); return c; }
  append(...cs) { for (const c of cs) this.children.push(c); }
  replaceChildren(...cs) { this.children = cs; }
  addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
  get classList() {
    const self = this;
    return {
      add(...cs) {
        const have = new Set(self.className.split(/\s+/).filter(Boolean));
        for (const c of cs) if (!have.has(c)) self.className = (self.className ? self.className + ' ' : '') + c;
      },
    };
  }
  // Only selectors the app and these tests ask for.
  querySelectorAll(sel) {
    const want = { '.time[data-iso]': (c) => c.tagName === 'SPAN' && c.className.split(/\s+/).includes('time') && 'iso' in c.dataset, '.title': (c) => c.tagName === 'SPAN' && c.className.split(/\s+/).includes('title') }[sel];
    if (!want) return [];
    const out = [];
    const walk = (n) => { for (const c of n.children) { if (want(c)) out.push(c); walk(c); } };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

const SUBSCRIPTION = { endpoint: 'https://web.push.apple.com/synthetic', keys: { p256dh: 'p', auth: 'synthetic-auth' } };

function loadApp(initial, { subscribed = true } = {}) {
  const els = {};
  const byId = (id) => (els[id] ||= new El('div'));
  const docListeners = {};
  const intervalCbs = [];
  const fetchQueue = initial ? [initial] : [];
  const fetchCalls = [];
  let clock = 1_000_000_000_000;
  class FakeDate extends Date {
    static now() { return clock; }
  }

  const document = {
    hidden: false,
    createElement: (tag) => new El(tag),
    getElementById: byId,
    addEventListener: (type, fn) => { (docListeners[type] ||= []).push(fn); },
  };
  const registration = { pushManager: { getSubscription: async () => (subscribed ? { toJSON: () => SUBSCRIPTION } : null) } };
  const navigator = { serviceWorker: { register: async () => registration } };
  const stored = new Map();
  let confirmed = null;
  const sandbox = {
    Date: FakeDate,
    document,
    navigator,
    window: { matchMedia: () => ({ matches: false }), navigator, PushManager: {}, Notification: {} },
    localStorage: { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, String(v)) },
    confirm: (question) => { confirmed = question; return true; },
    setInterval: (cb) => { intervalCbs.push(cb); return 0; },
    console,
  };
  sandbox.fetch = async (url, init = {}) => {
    fetchCalls.push({ url, ...init });
    const next = fetchQueue.shift();
    if (!next) throw new Error('test fetch queue empty');
    if (next.error) throw next.error;
    const status = next.status || 200;
    return { ok: status === 200, status, text: async () => next.body };
  };
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(APP_JS, 'utf8'), sandbox, { filename: 'app.js' });

  return {
    els,
    byId,
    fetchCalls,
    clear() { for (const fn of byId('clear')._listeners.click) fn(); return confirmed; },
    // queue one response per poll; run the boot()-registered 30s poll
    poll(response) {
      if (response) fetchQueue.push(response);
      for (const cb of intervalCbs) cb();
    },
    advanceClock(ms) { clock += ms; },
    async settle() { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); },
  };
}

const msg = (over = {}) => ({
  id: Math.random().toString(36).slice(2),
  time: new Date(1_000_000_000_000 - 90_000).toISOString(), // 90s before the fake clock
  title: 't', body: 'b', category: 'test', url: '/', ...over,
});
const bodyOf = (msgs) => JSON.stringify(msgs);

test('unchanged payload keeps card elements but re-ages .time', async () => {
  const body = bodyOf([msg()]);
  const app = loadApp({ body }); // consumed by boot()'s own loadLog
  await app.settle();

  const log = app.byId('log');
  const card = log.children[0];
  assert.equal(card.className, 'msg');
  const time = card.querySelectorAll('.time[data-iso]')[0];
  assert.equal(time.textContent, '1m ago');

  app.advanceClock(90 * 60_000); // 90 minutes pass, history does not change
  app.poll({ body });
  await app.settle();

  assert.equal(app.fetchCalls.length, 2);
  for (const call of app.fetchCalls) {
    assert.equal(call.url, '/api/device/messages');
    assert.equal(call.method, 'POST');
    assert.deepEqual(JSON.parse(call.body), { endpoint: SUBSCRIPTION.endpoint, auth: SUBSCRIPTION.keys.auth });
  }
  assert.equal(log.children[0], card, 'same-body poll must retain the card element');
  assert.equal(time.textContent, '1h ago', '.time must still update');
});

test('a new message triggers the full rebuild', async () => {
  const first = msg({ title: 'first' });
  const app = loadApp({ body: bodyOf([first]) });
  await app.settle();

  const log = app.byId('log');
  const card = log.children[0];
  assert.equal(app.byId('logcount').textContent, '1');

  const second = msg({ title: 'second', category: 'other' });
  app.poll({ body: bodyOf([second, first]) }); // newest first
  await app.settle();

  assert.equal(app.fetchCalls.length, 2);
  assert.notEqual(log.children[0], card, 'new history must rebuild the cards');
  assert.equal(log.children.length, 2);
  assert.equal(log.children[0].querySelector('.title').textContent, 'second');
  assert.equal(app.byId('logcount').textContent, '2');
  assert.equal(app.els.filters, undefined, 'history does not build category filters');
});

test('a failed poll shows the error screen and invalidates the cache', async () => {
  const body = bodyOf([msg()]);
  const app = loadApp({ body });
  await app.settle();
  const log = app.byId('log');
  const card = log.children[0];

  app.poll({ error: new Error('offline') });
  await app.settle();
  assert.equal(log.children[0].className, 'empty', 'failed poll must surface the error');
  assert.equal(log.children[0].textContent, 'Could not load history.');

  // Same body the cache still held before the failure: it must NOT take the
  // fast path and leave the error screen up.
  app.poll({ body });
  await app.settle();
  assert.notEqual(log.children[0], card);
  assert.equal(log.children[0].className, 'msg', 'recovery must fully re-render');
});

test('without a subscription, or once the server refuses it, the page says why', async () => {
  const tab = loadApp(null, { subscribed: false });
  await tab.settle();
  assert.equal(tab.fetchCalls.length, 0, 'nothing to authenticate with, nothing to send');
  assert.match(tab.byId('log').children[0].textContent, /Enable notifications here/);
  assert.equal(tab.byId('clear').disabled, true);

  const removed = loadApp({ status: 401, body: '{}' });
  await removed.settle();
  assert.match(removed.byId('log').children[0].textContent, /in the dashboard/);
  assert.equal(removed.byId('clear').disabled, true);
});

test('Clear history hides this device\'s rows, never the shared log, and lets new ones in', async () => {
  const old = msg({ title: 'old' });
  const app = loadApp({ body: bodyOf([old]) });
  await app.settle();
  assert.equal(app.byId('clear').disabled, false);
  assert.match(app.clear(), /on this device/);
  assert.equal(app.byId('log').children[0].textContent, 'No notifications yet.');
  assert.equal(app.byId('clear').disabled, true);
  assert.equal(app.fetchCalls.length, 1, 'clearing sends nothing to the server');

  app.poll({ body: bodyOf([old]) });
  await app.settle();
  assert.equal(app.byId('log').children[0].className, 'empty', 'a poll must not bring cleared rows back');

  const fresh = msg({ title: 'fresh', time: new Date(1_000_000_000_000).toISOString() });
  app.poll({ body: bodyOf([fresh, old]) });
  await app.settle();
  assert.deepEqual(app.byId('log').children.map((c) => c.querySelector('.title').textContent), ['fresh']);
  assert.equal(app.byId('logcount').textContent, '1');
});
