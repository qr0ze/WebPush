// Runs the approval page's own script against a stub page and a stub server.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../public/approve.html', import.meta.url), 'utf8');
const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
const settle = () => new Promise((resolve) => setImmediate(resolve));

function open(decide) {
  const nodes = new Map();
  const element = (id) => {
    if (!nodes.has(id)) {
      const classes = new Set();
      const listeners = {};
      nodes.set(id, { disabled: false, textContent: '', className: '', hidden: () => classes.has('hide'),
        classList: { add: (name) => classes.add(name) }, querySelector: () => ({}),
        addEventListener: (type, run) => { listeners[type] = run; },
        async tap() { if (!this.disabled) listeners.click(); await settle(); } });
    }
    return nodes.get(id);
  };
  const server = { decision: null, sent: [] };
  const polls = new Set();
  vm.runInNewContext(script, {
    URLSearchParams, location: { search: '?id=synthetic&t=synthetic' }, document: { getElementById: element },
    setInterval: (run) => { polls.add(run); return run; }, clearInterval: (run) => polls.delete(run), setTimeout: () => {},
    fetch: async (url, options) => {
      if (url.startsWith('/api/uac/state')) {
        return { ok: true, status: 200, json: async () => ({ requester: 'sample', decision: server.decision, expired: false, remainingMs: 60000 }) };
      }
      const { action } = JSON.parse(options.body);
      server.sent.push(action);
      return decide(server, action);
    },
  });
  return { element, server, async poll() { for (const run of [...polls]) run(); await settle(); } };
}

const accept = (server, action) => {
  server.decision = action;
  return { ok: true, status: 200, json: async () => ({ ok: true, decision: action }) };
};

test('a dropped answer can be sent again from the same page', async () => {
  const page = open((server, action) => {
    if (server.sent.length === 1) throw new TypeError('Load failed');
    return accept(server, action);
  });
  await settle();
  await page.element('approve').tap();
  assert.equal(page.server.decision, null);
  assert.equal(page.element('buttons').hidden(), false, 'the buttons stay on screen');
  assert.match(page.element('result').textContent, /try again/i);
  await page.element('approve').tap();
  assert.deepEqual(page.server.sent, ['approve', 'approve']);
  assert.match(page.element('result').textContent, /Approved/);
  assert.equal(page.element('buttons').hidden(), true);
});

test('a lost reply is settled by the next poll', async () => {
  const page = open((server, action) => { accept(server, action); throw new TypeError('Load failed'); });
  await settle();
  await page.element('deny').tap();
  await page.poll();
  assert.match(page.element('result').textContent, /Denied/);
  assert.equal(page.element('buttons').hidden(), true);
});

test('an unanswered page sends nothing by itself', async () => {
  const page = open(accept);
  await settle();
  await page.poll();
  assert.deepEqual(page.server.sent, []);
});
