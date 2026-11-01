'use strict';

// Device delivery policy is separate from retained history and from enrollment.
// A damaged policy must not quietly start forwarding previously muted events.
const crypto = require('node:crypto');

const STATE_FILE = 'forwarding.json';
const MAX_RULES = 128;
const RULE_ID = /^[a-f0-9]{32}$/;
const CONTROLS = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u;
const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const revision = (v) => Number.isSafeInteger(v) && v >= 0;
const text = (v, max) => typeof v === 'string' && v.trim().length >= 1 && v.length <= max
  && !CONTROLS.test(v) && Buffer.from(v, 'utf8').toString('utf8') === v;
const identity = (v, max) => typeof v === 'string' && v.length <= max && /^[a-z][a-z0-9._-]*$/.test(v);
const signature = (rule) => JSON.stringify(rule.kind === 'event'
  ? [rule.kind, rule.source, rule.eventType] : [rule.kind, rule.category, rule.title]);

// The producer supplies these stable fields for new arrivals. Compatibility
// inference is deliberately limited to audited historical sub-hub formats;
// an arbitrary shared title is never a type identifier.
function eventMetadata(message) {
  if (!record(message)) return null;
  if (['source', 'eventType', 'eventLabel'].some((key) => Object.hasOwn(message, key))) {
    return identity(message.source, 32) && identity(message.eventType, 96) && text(message.eventLabel, 120)
      ? { source: message.source, eventType: message.eventType, eventLabel: message.eventLabel } : null;
  }
  if (!['sub-hub · tokenreset', '⏰ UNCONFIRMED — sub-hub · tokenreset'].includes(message.title)
      || typeof message.body !== 'string' || message.sanitized) return null;
  const known = [
    [/^(?:🔄 )?Claude week · Example usage window reset — cleared \(was \d+(?:\.\d+)?%\)$/, 'claude.usage.reset.weekly.example', 'Claude · Example weekly reset'],
    [/^(?:🔄 )?Claude week · all models usage window reset — cleared \(was \d+(?:\.\d+)?%\)$/, 'claude.usage.reset.weekly.all', 'Claude · All-model weekly reset'],
    [/^(?:🔄 )?Claude session · 5h usage window reset — cleared \(was \d+(?:\.\d+)?%\)$/, 'claude.usage.reset.session', 'Claude · Session reset'],
  ];
  const match = known.find(([pattern]) => pattern.test(message.body));
  return match ? { source: 'sub-hub', eventType: match[1], eventLabel: match[2] } : null;
}

function describeEvent(message) {
  const metadata = eventMetadata(message);
  return metadata ? { ...message, ...metadata } : message;
}

function category(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return text(normalized, 24) && !CONTROLS.test(value) ? normalized : null;
}

function validateState(value) {
  if (!record(value) || Object.keys(value).sort().join(',') !== 'paused,revision,rules,schema'
      || value.schema !== 1 || !revision(value.revision) || typeof value.paused !== 'boolean'
      || !Array.isArray(value.rules) || value.rules.length > MAX_RULES) throw new Error('invalid forwarding state');
  const ids = new Set();
  const matches = new Set();
  for (const rule of value.rules) {
    if (!record(rule) || typeof rule.id !== 'string' || !RULE_ID.test(rule.id) || !['category', 'title', 'event'].includes(rule.kind)
        || Object.keys(rule).sort().join(',') !== (rule.kind === 'event' ? 'createdAt,eventType,id,kind,label,source' : rule.kind === 'title' ? 'category,createdAt,id,kind,title' : 'category,createdAt,id,kind')
        || (rule.kind === 'event' ? !identity(rule.source, 32) || !identity(rule.eventType, 96) || !text(rule.label, 120)
          : typeof rule.category !== 'string' || category(rule.category) !== rule.category || (rule.kind === 'title' && !text(rule.title, 200)))
        || typeof rule.createdAt !== 'string' || new Date(rule.createdAt).toISOString() !== rule.createdAt
        || ids.has(rule.id) || matches.has(signature(rule))) throw new Error('invalid forwarding rule');
    ids.add(rule.id);
    matches.add(signature(rule));
  }
  return value;
}

function createForwarding({ read, write }) {
  let state;
  try { state = validateState(read(STATE_FILE, { schema: 1, revision: 0, paused: false, rules: [] })); }
  catch { throw new Error('forwarding.json is invalid (refusing to forget forwarding policy)'); }
  const snapshot = () => ({ revision: state.revision, paused: state.paused, rules: structuredClone(state.rules) });
  const success = () => ({ status: 200, ok: true, forwarding: snapshot() });
  function check(input, allowed) {
    if (!record(input) || Object.keys(input).some((k) => !allowed.includes(k)) || !revision(input.revision)) {
      return { status: 400, error: 'provide the current forwarding revision and valid policy fields' };
    }
    if (input.revision !== state.revision) return { status: 409, error: 'forwarding policy changed; refresh before updating', forwarding: snapshot() };
    return null;
  }
  function persist(changes) {
    if (state.revision === Number.MAX_SAFE_INTEGER) return { status: 409, error: 'forwarding revision limit reached' };
    const next = { ...state, ...changes, revision: state.revision + 1 };
    write(STATE_FILE, next);
    state = next;
    return success();
  }
  function patch(input) {
    const refusal = check(input, ['revision', 'paused']);
    if (refusal) return refusal;
    if (typeof input.paused !== 'boolean') return { status: 400, error: 'paused must be a boolean' };
    return input.paused === state.paused ? success() : persist({ paused: input.paused });
  }
  function add(input) {
    const refusal = check(input, ['revision', 'kind', 'source', 'eventType', 'label']);
    if (refusal) return refusal;
    if (input.kind !== 'event' || !identity(input.source, 32) || !identity(input.eventType, 96) || !text(input.label, 120)) {
      return { status: 400, error: 'provide a stable source, event type and display label' };
    }
    const match = { kind: 'event', source: input.source, eventType: input.eventType, label: input.label };
    if (state.rules.some((rule) => signature(rule) === signature(match))) return success();
    if (state.rules.length >= MAX_RULES) return { status: 409, error: 'forwarding rule limit reached' };
    return persist({ rules: [...state.rules, { id: crypto.randomBytes(16).toString('hex'), ...match, createdAt: new Date().toISOString() }] });
  }
  function remove(id, input) {
    const refusal = check(input, ['revision']);
    if (refusal) return refusal;
    if (typeof id !== 'string' || !RULE_ID.test(id) || !state.rules.some((rule) => rule.id === id)) return { status: 404, error: 'forwarding rule not found' };
    return persist({ rules: state.rules.filter((rule) => rule.id !== id) });
  }
  function decide(message) {
    if (state.paused) return { blocked: true, reason: 'paused' };
    const metadata = eventMetadata(message);
    const rule = state.rules.find((entry) => entry.kind === 'event'
      ? metadata && entry.source === metadata.source && entry.eventType === metadata.eventType
      : entry.category === message.category && (entry.kind === 'category' || entry.title === message.title));
    return rule ? { blocked: true, reason: rule.kind, ruleId: rule.id } : { blocked: false };
  }
  return { snapshot, patch, add, remove, decide };
}

module.exports = { createForwarding, validateState, eventMetadata, describeEvent, LIMITS: Object.freeze({ rules: MAX_RULES }) };
