'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  let key = '';
  let snapshot = null;
  let generation = 0;
  let refreshing = false;
  let refreshSettled = Promise.resolve();
  let mutationPending = false;
  const text = (tag, value, className) => {
    const node = document.createElement(tag);
    node.textContent = value;
    if (className) node.className = className;
    return node;
  };
  const notice = (message, kind = '') => { $('notice').textContent = message; $('notice').className = kind; };
  const when = (value) => {
    const date = new Date(value);
    return value != null && Number.isFinite(date.getTime()) ? date.toLocaleString() : 'Not recorded';
  };
  function signOut(message = '') {
    generation++;
    key = ''; snapshot = null; refreshing = false; mutationPending = false;
    $('dashboard-key').value = '';
    $('messages').replaceChildren(); $('destination-list').replaceChildren();
    $('forwarding-types').replaceChildren(); $('forwarding-older').replaceChildren();
    $('older-rules-group').hidden = true;
    $('forwarding-status').textContent = 'Waiting for policy'; $('forwarding-toggle').disabled = true;
    $('dashboard').hidden = true; $('login').hidden = false;
    $('sign-in').disabled = false;
    notice(message, message ? 'error' : '');
  }
  async function api(path, options = {}) {
    const response = await fetch(path, {
      ...options, cache: 'no-store', redirect: 'error', credentials: 'omit',
      headers: { 'X-Dashboard-Token': key, ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
      signal: AbortSignal.timeout(15000),
    });
    if (response.status === 401) { const err = new Error('The dashboard key was not accepted.'); err.auth = true; throw err; }
    if (response.status === 409) { const err = new Error('Settings changed elsewhere. Review the refreshed state before trying again.'); err.conflict = true; throw err; }
    if (response.status === 429 && path.endsWith('/test')) throw new Error('A test was requested recently for this device. Wait ten seconds before trying again.');
    if (!response.ok) throw new Error(response.status === 404
      ? path.startsWith('/api/forwarding/') ? 'This silence rule is no longer present. Refresh to see the current settings.' : 'This destination is no longer registered. Refresh to see the current list.'
      : 'The service could not complete the request. Please try again.');
    return response.json();
  }
  function outcome(message) {
    if (message.test === true) return 'test';
    if (message.forwardingBlocked) return 'hub';
    if (message.silent) return 'history';
    if (message.pending) return 'pending';
    if (!message.total) return 'none';
    return message.delivered < message.total ? 'failed' : 'accepted';
  }
  function deliveryLabel(message) {
    switch (outcome(message)) {
      case 'test': {
        if (!validTestResult(message.testResult, message.testResult?.channel === 'native')) return ['Device test · result unavailable', 'warn'];
        switch (message.testResult?.state) {
          case 'accepted': return ['Device test · provider accepted · display unconfirmed', 'good'];
          case 'sent': return ['Device test · sent to native receiver · display unconfirmed', 'good'];
          case 'offline': return ['Device test · receiver offline', 'warn'];
          case 'failed': return ['Device test · delivery failed', 'bad'];
          case 'disabled': return ['Device test · delivery disabled', 'warn'];
          default: return ['Device test · result unavailable', 'warn'];
        }
      }
      case 'hub': return ['Hub only', 'warn'];
      case 'history': return ['History only', ''];
      case 'pending': return ['Web Push pending', 'warn'];
      case 'none': return ['No Web Push recipients', ''];
      case 'failed': return [`Provider accepted ${message.delivered || 0}/${message.total} · some failed`, 'bad'];
      default: return [`Provider accepted ${message.delivered}/${message.total}`, 'good'];
    }
  }
  function safeLink(raw) {
    if (typeof raw !== 'string' || !raw || raw === '/' || /[\u0000-\u001f\u007f]/.test(raw)) return null;
    try {
      const url = new URL(raw, location.origin);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
      return url.href;
    } catch { return null; }
  }
  function empty(container, title, body) {
    const node = text('div', '', 'empty');
    node.append(text('strong', title), text('span', body)); container.append(node);
  }
  const ruleControls = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u;
  const canonicalCategory = (value) => {
    if (typeof value !== 'string' || ruleControls.test(value)
        || new TextDecoder().decode(new TextEncoder().encode(value)) !== value) return null;
    const normalized = value.trim().toLowerCase();
    return normalized.length >= 1 && normalized.length <= 24 ? normalized : null;
  };
  const exactTitle = (value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 200
    && !ruleControls.test(value) && new TextDecoder().decode(new TextEncoder().encode(value)) === value;
  const eventLabel = (value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 120
    && !ruleControls.test(value) && new TextDecoder().decode(new TextEncoder().encode(value)) === value;
  const eventIdentity = (value) => value && typeof value.source === 'string' && /^[a-z][a-z0-9._-]{0,31}$/.test(value.source)
    && typeof value.eventType === 'string' && /^[a-z][a-z0-9._-]{0,95}$/.test(value.eventType);
  const notificationType = (message) => eventIdentity(message) && eventLabel(message.eventLabel)
    ? { source: message.source, eventType: message.eventType, label: message.eventLabel } : null;
  const typeKey = (value) => value.source + '/' + value.eventType;
  function forwardingPolicy() {
    const policy = snapshot?.forwarding;
    if (!policy || !Number.isSafeInteger(policy.revision) || policy.revision < 0
        || typeof policy.paused !== 'boolean' || !Array.isArray(policy.rules) || policy.rules.length > 128
        || policy.rules.some((rule) => !rule || !/^[a-f0-9]{32}$/.test(rule.id)
          || !['category', 'title', 'event'].includes(rule.kind)
          || (rule.kind === 'event' ? !eventIdentity(rule) || !eventLabel(rule.label)
            : canonicalCategory(rule.category) !== rule.category || (rule.kind === 'title' && !exactTitle(rule.title))))) return null;
    return policy;
  }
  function mutationControl(button, unavailable = false) {
    button.dataset.mutationControl = 'true'; button.dataset.unavailable = String(!!unavailable);
    button.disabled = mutationPending || !!unavailable;
    return button;
  }
  function syncMutationControls() {
    for (const button of document.querySelectorAll('[data-mutation-control]')) {
      button.disabled = mutationPending || button.dataset.unavailable === 'true';
    }
  }
  function forwardingMutation(path, method, fields, success) {
    const policy = forwardingPolicy();
    if (!policy || mutationPending) return;
    // Keep the exact policy the person acted on, even if an older in-flight
    // refresh reveals a newer revision before this request can be sent.
    const body = { revision: policy.revision, ...fields };
    return performMutation(path, method, () => body, success);
  }
  function typeControl(type, id) {
    const policy = forwardingPolicy();
    const rule = policy?.rules.find((entry) => entry.kind === 'event' && typeKey(entry) === typeKey(type));
    const button = mutationControl(text('button', rule ? 'Allow this type' : 'Silence this type', 'quiet'),
      !policy || (!rule && policy.rules.length >= 128));
    button.type = 'button'; button.id = id;
    button.setAttribute('aria-label', `${rule ? 'Allow' : 'Silence'} notification type ${type.label}`);
    button.addEventListener('click', () => rule
      ? forwardingMutation('/api/forwarding/rules/' + rule.id, 'DELETE', {}, 'Type rule removed. Other forwarding rules still apply.')
      : forwardingMutation('/api/forwarding/rules', 'POST', { kind: 'event', source: type.source, eventType: type.eventType, label: type.label }, 'Notification type silenced. Notifications stay in hub history.'));
    return button;
  }
  function renderForwarding() {
    const policy = forwardingPolicy();
    const available = !!policy;
    const state = $('forwarding-status');
    state.textContent = available ? policy.paused ? 'Forwarding paused' : 'Forwarding on' : 'Controls unavailable';
    state.className = `badge ${available && !policy.paused ? 'good' : 'warn'}`;
    $('forwarding-availability').textContent = available ? '' : snapshot.forwarding
      ? 'The forwarding policy could not be read. Controls are disabled.'
      : 'This server release does not support forwarding controls. Existing history remains available.';
    const toggle = $('forwarding-toggle');
    toggle.textContent = available && policy.paused ? 'Resume device forwarding' : 'Pause device forwarding';
    mutationControl(toggle, !available);
    const types = new Map();
    for (const message of snapshot.messages) {
      if (message.test === true) continue;
      const type = notificationType(message);
      if (type && !types.has(typeKey(type))) types.set(typeKey(type), type);
    }
    for (const rule of policy?.rules || []) {
      if (rule.kind === 'event') types.set(typeKey(rule), rule);
    }
    const list = $('forwarding-types'); list.replaceChildren();
    if (!types.size) empty(list, 'No known notification types', 'Specific controls appear when a service identifies its alert type. Unknown alerts are not matched by title.');
    for (const type of [...types.values()].sort((a, b) => a.label.localeCompare(b.label))) {
      const rule = policy?.rules.find((entry) => entry.kind === 'event' && typeKey(entry) === typeKey(type));
      const row = text('div', '', 'forwarding-rule');
      const label = text('div', '', 'rule-label');
      label.append(text('strong', type.label), text('span', available ? rule ? 'Silenced' : 'No type rule' : 'Unavailable', `badge ${rule ? 'warn' : ''}`));
      row.append(label, typeControl(type, 'forward-type-' + encodeURIComponent(typeKey(type)))); list.append(row);
    }
    const older = $('forwarding-older'); older.replaceChildren();
    const rules = (policy?.rules || []).filter((rule) => rule.kind !== 'event');
    $('older-rules-group').hidden = rules.length === 0;
    for (const rule of rules) {
      const row = text('div', '', 'forwarding-rule');
      const label = text('div', '', 'rule-label');
      label.append(text('strong', rule.kind === 'title' ? rule.title : 'Earlier group: ' + rule.category),
        text('span', rule.kind === 'title' ? 'Earlier title match · may include several types' : 'May include several notification types', 'muted'));
      const remove = mutationControl(text('button', 'Remove older rule', 'quiet')); remove.type = 'button';
      remove.setAttribute('aria-label', `Remove older ${rule.kind === 'title' ? 'title' : 'group'} rule ${rule.id}`);
      remove.addEventListener('click', () => forwardingMutation('/api/forwarding/rules/' + rule.id, 'DELETE', {}, 'Older rule removed. Other forwarding rules still apply.'));
      row.append(label, remove); older.append(row);
    }
  }
  function renderMessages() {
    if (!snapshot) return;
    const query = $('search').value.trim().toLocaleLowerCase();
    const selectedOutcome = $('outcome').value;
    const messages = snapshot.messages.filter((m) =>
      (selectedOutcome === 'all' || outcome(m) === selectedOutcome)
      && (!query || [m.title, m.body, m.eventLabel].some((v) => typeof v === 'string' && v.toLocaleLowerCase().includes(query))));
    $('result-count').textContent = `${messages.length} of ${snapshot.messages.length}`;
    const list = $('messages'); list.replaceChildren();
    if (!messages.length) {
      empty(list, snapshot.messages.length ? 'No matching notifications' : 'No notifications yet', snapshot.messages.length ? 'Try another search or clear a filter.' : 'Events from your connected services will appear here.');
      return;
    }
    const receipts = new Map();
    for (const r of snapshot.native?.receipts || []) {
      if (r.state === 'notification-posted' || !receipts.has(r.id)) receipts.set(r.id, r.state);
    }
    for (const [index, m] of messages.entries()) {
      const card = text('article', '', 'event');
      const heading = text('div', '', 'event-heading');
      const time = text('time', when(m.time));
      if (Number.isFinite(new Date(m.time).getTime())) time.dateTime = new Date(m.time).toISOString();
      heading.append(text('h3', m.title || 'Notification'), time); card.append(heading);
      if (m.body) card.append(text('p', m.body, 'body'));
      const meta = text('div', '', 'event-meta');
      const type = m.test === true ? null : notificationType(m);
      if (type) meta.append(text('span', type.label, 'badge event-type'));
      const [label, kind] = deliveryLabel(m); meta.append(text('span', label, `badge ${kind}`));
      if (m.test === true) {
        const destination = snapshot.destinations.find((entry) => entry.id === m.testTargetId);
        meta.append(text('span', destination?.label ? 'For ' + destination.label : 'For a previously registered device', 'badge'));
      }
      if (receipts.has(m.id)) meta.append(text('span', receipts.get(m.id) === 'notification-posted' ? 'Native receiver reported posted' : 'Native receiver reported received', 'badge good'));
      if (m.webpushSummarized || m.summary) meta.append(text('span', 'Web Push summary', 'badge'));
      card.append(meta);
      const href = safeLink(m.url);
      if (href) {
        const link = text('a', 'Open notification link', 'event-link');
        link.href = href; link.target = '_blank'; link.rel = 'noopener noreferrer'; card.append(link);
      }
      const actions = text('div', '', 'actions event-actions');
      if (type) actions.append(typeControl(type, 'forward-message-' + (m.id || index)));
      else if (m.test !== true) actions.append(text('span', 'Notification type unavailable', 'muted'));
      if (actions.childElementCount) card.append(actions);
      list.append(card);
    }
  }
  async function performMutation(path, method, makeBody, success) {
    if (mutationPending) return;
    mutationPending = true;
    const active = generation;
    const focused = document.activeElement;
    syncMutationControls();
    try {
      // Finish any older snapshot before mutating; ordinary refreshes are
      // suppressed until the mutation's own fresh snapshot has completed.
      await refreshSettled;
      if (active !== generation) return;
      const body = makeBody();
      const result = await api(path, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
      if (active !== generation) return;
      const message = typeof success === 'function' ? success(result) : success;
      notice(typeof message === 'string' ? message : message.message, typeof message === 'string' ? 'success' : message.kind);
      await refresh(false, true);
    } catch (error) {
      if (active !== generation) return;
      if (error.auth) signOut(error.message);
      else if (error.conflict) {
        const updated = await refresh(false, true);
        if (active === generation) notice(updated ? error.message : 'Settings changed elsewhere. Refresh failed; the displayed settings may be stale. Refresh before trying again.', 'error');
      }
      else notice(error.message || 'Could not update settings.', 'error');
    } finally {
      if (active === generation) {
        mutationPending = false;
        syncMutationControls();
        if (focused?.id && (document.activeElement === focused || document.activeElement === document.body)) {
          const current = document.getElementById(focused.id);
          if (current && !current.disabled) current.focus();
        }
      }
    }
  }
  const mutate = (destination, method, body, success) => performMutation('/api/destinations/' + encodeURIComponent(destination.id), method, () => body, success);
  function validTestResult(result, native) {
    return result && result.channel === (native ? 'native' : 'webpush')
      && (native ? ['sent', 'offline', 'disabled'] : ['accepted', 'failed', 'disabled']).includes(result.state)
      && Number.isSafeInteger(result.delivered) && Number.isSafeInteger(result.total)
      && result.delivered >= 0 && result.delivered <= result.total && result.total >= 0 && result.total <= (native ? 8 : 1)
      && (['accepted', 'sent'].includes(result.state) ? result.delivered > 0 : result.delivered === 0);
  }
  function testResult(value, native) {
    const result = value?.test;
    if (value?.ok !== true || !validTestResult(result, native)) {
      throw new Error('The service returned an unreadable test result. Refresh before trying again.');
    }
    switch (result.state) {
      case 'accepted': return { message: 'Test request accepted by the selected device’s provider. Phone display is not confirmed.', kind: 'success' };
      case 'sent': return { message: 'Test sent to the selected connected receiver. Phone display is not confirmed.', kind: 'success' };
      case 'offline': return { message: 'The selected receiver is offline. No test was sent.', kind: '' };
      case 'disabled': return { message: 'Test delivery is disabled in this environment. No push was sent.', kind: '' };
      default: return { message: 'The test could not be delivered to the selected device.', kind: 'error' };
    }
  }
  function renderDetails(card, destination, native, opened) {
    const details = destination.details;
    if (!details || typeof details !== 'object') return;
    const section = document.createElement('details'); section.className = 'destination-details';
    section.dataset.destinationId = destination.id; section.open = opened;
    section.append(text('summary', 'Connection details'));
    const list = text('dl', '', 'connection-details');
    const add = (label, value) => { list.append(text('dt', label), text('dd', value)); };
    const safeText = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && !ruleControls.test(value);
    const fingerprint = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
    if (native && details.transport === 'native-websocket') {
      add('Transport', 'Tor connection to the native receiver');
      if (/^[a-f0-9]{16}$/.test(details.receiverId)) add('Receiver identity', details.receiverId);
      if (details.protocol === 'croze-push.v1') add('Protocol', details.protocol);
      if (safeText(details.replay, 160)) add('Replay', details.replay);
    } else if (!native && details.transport === 'webpush') {
      add('Transport', 'Web Push');
      try {
        const origin = new URL(details.endpointOrigin);
        if (origin.protocol === 'https:' && origin.origin === details.endpointOrigin) add('Provider origin', origin.origin);
      } catch { /* An unavailable detail never exposes an unvalidated address. */ }
      if (safeText(details.endpointPathPreview, 160) && /…|\*|\[redacted\]/.test(details.endpointPathPreview)) add('Subscription path (masked)', details.endpointPathPreview);
      if (fingerprint(details.endpointFingerprint)) add('Subscription fingerprint', details.endpointFingerprint);
      if (details.encryption === 'aes128gcm') add('Payload encryption', 'aes128gcm');
      if (fingerprint(details.keyFingerprint)) add('Device key fingerprint', details.keyFingerprint);
      if (details.hasAuthSecret === true) add('Authentication secret', 'Stored privately by the service');
      section.append(text('p', 'The unique URL path selects this device’s subscription. Its public key encrypts the push payload; complete addresses and key material stay private.', 'muted explanation'));
    }
    if (destination.createdAt) add('First registered', when(destination.createdAt));
    if (destination.lastRegisteredAt) add('Last registered', when(destination.lastRegisteredAt));
    if (destination.expirationTime != null) add('Subscription expires', when(destination.expirationTime));
    if (list.childElementCount) { section.append(list); card.append(section); }
  }
  function renameForm(card, destination, trigger) {
    const form = document.createElement('form');
    const id = 'name-' + destination.id;
    const label = text('label', 'Device name'); label.htmlFor = id;
    const input = document.createElement('input'); input.id = id; input.maxLength = 80; input.required = true; input.value = destination.label || '';
    const actions = text('div', '', 'actions');
    const save = mutationControl(text('button', 'Save name')); save.type = 'submit';
    const cancel = text('button', 'Cancel', 'quiet'); cancel.type = 'button';
    cancel.addEventListener('click', () => { form.remove(); trigger.disabled = false; trigger.focus(); });
    actions.append(save, cancel); form.append(label, input, actions); card.append(form); trigger.disabled = true; input.focus();
    form.addEventListener('submit', (event) => { event.preventDefault(); const name = input.value.trim(); if (name) mutate(destination, 'PATCH', { label: name }, 'Device name updated.'); });
  }
  function renderDestinations() {
    const list = $('destination-list');
    const opened = new Set([...list.querySelectorAll('details[open]')].map((details) => details.dataset.destinationId));
    list.replaceChildren();
    const canTest = snapshot.capabilities?.destinationTest === true;
    $('destination-test-note').hidden = !canTest;
    $('destination-count').textContent = String(snapshot.destinations.length);
    if (!snapshot.destinations.length) { empty(list, 'No destinations registered', 'Add an iPhone or enroll Tortifications to receive notifications.'); return; }
    for (const destination of snapshot.destinations) {
      const native = destination.kind === 'native';
      const card = text('article', '', 'destination');
      const name = destination.label || (native ? 'Tor receiver' : 'Unnamed Web Push device');
      card.append(text('h3', name));
      card.append(text('p', native ? 'Tortifications / native receiver' : `${destination.provider || 'Web Push'} · browser subscription`, 'muted'));
      card.append(text('span', destination.enabled ? 'Enabled' : 'Paused', `badge ${destination.enabled ? 'good' : 'warn'}`));
      if (native) {
        if (Number.isInteger(destination.connections)) card.append(text('p', `${destination.connections} active connection${destination.connections === 1 ? '' : 's'}`, 'muted'));
        card.append(text('p', 'Managed through protected receiver enrollment. A connection does not confirm notification display.', 'muted'));
      } else {
        const last = destination.lastDelivery;
        let state = 'No delivery attempt recorded.';
        if (last) state = `${last.state === 'accepted' ? 'Last request accepted by provider' : last.state === 'expired' ? 'Subscription expired' : 'Last request failed'} · ${when(last.at)}${last.statusCode ? ` (HTTP ${last.statusCode})` : ''}`;
        card.append(text('p', state, 'muted'));
        if (destination.lastRegisteredAt) card.append(text('p', 'Last registered ' + when(destination.lastRegisteredAt), 'muted'));
        const actions = text('div', '', 'actions');
        const toggle = text('button', destination.enabled ? 'Pause' : 'Resume', 'secondary'); toggle.type = 'button'; toggle.setAttribute('aria-label', `${destination.enabled ? 'Pause' : 'Resume'} ${name}`);
        toggle.addEventListener('click', () => mutate(destination, 'PATCH', { enabled: !destination.enabled }, destination.enabled ? 'Destination paused. It remains registered.' : 'Destination resumed.'));
        const rename = text('button', 'Rename', 'quiet'); rename.type = 'button'; rename.setAttribute('aria-label', 'Rename ' + name);
        rename.addEventListener('click', () => renameForm(card, destination, rename));
        const remove = text('button', 'Remove', 'quiet danger'); remove.type = 'button'; remove.setAttribute('aria-label', 'Remove ' + name);
        remove.addEventListener('click', () => {
          if (confirm(`Remove “${name}” from Web Push? This device can register again when its Push app is opened. Use Pause to disable this subscription.`)) mutate(destination, 'DELETE', null, 'Destination removed.');
        });
        mutationControl(toggle); mutationControl(rename); mutationControl(remove);
        actions.append(toggle, rename, remove); card.append(actions);
      }
      renderDetails(card, destination, native, opened.has(destination.id));
      if (canTest) {
        const actions = text('div', '', 'actions');
        const test = mutationControl(text('button', 'Send test push', 'secondary'));
        test.type = 'button'; test.id = 'test-destination-' + destination.id;
        test.setAttribute('aria-label', 'Send test push to ' + name);
        test.addEventListener('click', () => performMutation('/api/destinations/' + encodeURIComponent(destination.id) + '/test', 'POST', () => ({}),
          (result) => testResult(result, native)));
        actions.append(test); card.append(actions);
      }
      list.append(card);
    }
  }
  function render() {
    const stats = snapshot.stats || {};
    $('event-count').textContent = String(snapshot.messages.length);
    $('webpush-count').textContent = String(stats.webpush?.registered ?? 0);
    $('webpush-detail').textContent = `${stats.webpush?.enabled ?? 0} enabled for new notifications`;
    $('native-count').textContent = String(stats.native?.connections ?? 0);
    $('native-detail').textContent = `${stats.native?.receivers ?? 0} registered · ${stats.native?.enabled ? 'receiver lane available' : 'receiver lane unavailable'}`;
    $('mode-note').hidden = snapshot.release?.deliveryMode !== 'disabled';
    $('mode-note').textContent = 'QA environment: external Web Push delivery is disabled. The data here is separate from your live notifications.';
    $('updated').textContent = 'Updated ' + when(snapshot.generatedAt) + ' · refreshes while visible';
    $('release-label').textContent = 'Release ' + (snapshot.release?.buildId || 'unmanaged');
    renderForwarding(); renderMessages(); renderDestinations();
  }
  async function refresh(clearNotice = true, afterMutation = false) {
    if (!key || refreshing || (mutationPending && !afterMutation)) return false;
    refreshing = true; $('refresh').disabled = true;
    let finish;
    refreshSettled = new Promise((resolve) => { finish = resolve; });
    const active = generation;
    try {
      const data = await api('/api/dashboard');
      if (active !== generation) return;
      if (!Array.isArray(data.messages) || !Array.isArray(data.destinations)) throw new Error('The service returned an unreadable dashboard.');
      snapshot = data;
      $('login').hidden = true; $('dashboard').hidden = false;
      if (clearNotice) notice('');
      render();
      return true;
    } catch (error) {
      if (active !== generation) return;
      if (error.auth) signOut(error.message);
      else notice(snapshot ? 'Refresh failed. Showing the last successful update; changes may not appear yet.' : 'Could not reach the dashboard. Check the connection and try again.', 'error');
      return false;
    } finally {
      if (active === generation) { refreshing = false; $('refresh').disabled = false; $('sign-in').disabled = false; }
      finish();
    }
  }
  $('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (refreshing) return;
    key = $('dashboard-key').value.trim(); $('dashboard-key').value = ''; generation++;
    $('sign-in').disabled = true; notice('Opening dashboard…');
    await refresh();
  });
  $('sign-out').addEventListener('click', () => { signOut(); $('dashboard-key').focus(); });
  $('refresh').addEventListener('click', () => refresh());
  $('forwarding-toggle').addEventListener('click', () => {
    const policy = forwardingPolicy();
    if (policy) forwardingMutation('/api/forwarding', 'PATCH', { paused: !policy.paused },
      policy.paused ? 'Device forwarding resumed. Silence rules still apply.' : 'Device forwarding paused. Notifications stay in hub history.');
  });
  for (const id of ['search', 'outcome']) $(id).addEventListener(id === 'search' ? 'input' : 'change', renderMessages);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && key && !mutationPending && !$('destination-list').querySelector('form')) refresh(); });
  setInterval(() => { if (!document.hidden && key && !mutationPending && !$('destination-list').querySelector('form') && !document.activeElement?.matches('[data-mutation-control]') && !$('destination-list').contains(document.activeElement)) refresh(); }, 30000);
  window.addEventListener('pagehide', () => signOut());
})();
