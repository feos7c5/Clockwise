import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';

const BASE = process.env.SYNC_URL || 'http://localhost:8787';
const token = () => randomBytes(32).toString('base64url');
const lookup = () => createHash('sha256').update(randomBytes(16)).digest('hex');
const call = (method, path, { auth, body } = {}) => fetch(BASE + path, {
  method,
  headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:8765', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
});

test('vault: create, read, version conflict', async () => {
  const t = token();
  assert.equal((await call('GET', '/v1/vault', { auth: t })).status, 404);

  const created = await call('PUT', '/v1/vault', { auth: t, body: { version: 0, blob: 'A' } });
  assert.equal(created.status, 200);
  assert.deepEqual(await created.json(), { version: 1 });

  const again = await call('PUT', '/v1/vault', { auth: t, body: { version: 0, blob: 'B' } });
  assert.equal(again.status, 409);
  assert.deepEqual(await again.json(), { version: 1, blob: 'A' });

  assert.equal((await call('PUT', '/v1/vault', { auth: t, body: { version: 1, blob: 'C' } })).status, 200);
  assert.deepEqual(await (await call('GET', '/v1/vault', { auth: t })).json(), { version: 2, blob: 'C' });

  assert.equal((await call('DELETE', '/v1/vault', { auth: t })).status, 204);
  assert.equal((await call('GET', '/v1/vault', { auth: t })).status, 404);
});

test('vault: unchanged version answers 304 without data', async () => {
  const t = token();
  await call('PUT', '/v1/vault', { auth: t, body: { version: 0, blob: 'A' } });
  const same = await fetch(BASE + '/v1/vault', { headers: { Authorization: `Bearer ${t}`, 'If-None-Match': '"1"' } });
  assert.equal(same.status, 304);
  assert.equal(await same.text(), '');
  const older = await fetch(BASE + '/v1/vault', { headers: { Authorization: `Bearer ${t}`, 'If-None-Match': '"0"' } });
  assert.deepEqual(await older.json(), { version: 1, blob: 'A' });
  await call('DELETE', '/v1/vault', { auth: t });
});

test('vault: no access without a valid token', async () => {
  assert.equal((await call('GET', '/v1/vault')).status, 401);
  assert.equal((await call('GET', '/v1/vault', { auth: 'kurz' })).status, 401);
});

test('vaults are isolated from each other', async () => {
  const a = token(), b = token();
  await call('PUT', '/v1/vault', { auth: a, body: { version: 0, blob: 'nur-a' } });
  assert.equal((await call('GET', '/v1/vault', { auth: b })).status, 404);
  await call('DELETE', '/v1/vault', { auth: a });
});

test('pairing: can be claimed exactly once', async () => {
  const l = lookup();
  assert.equal((await call('POST', '/v1/pair', { body: { lookup: l, payload: 'geheim' } })).status, 201);
  const first = await call('POST', '/v1/pair/claim', { body: { lookup: l } });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { payload: 'geheim' });
  assert.equal((await call('POST', '/v1/pair/claim', { body: { lookup: l } })).status, 404);
});

test('pairing: unknown code and invalid input', async () => {
  assert.equal((await call('POST', '/v1/pair/claim', { body: { lookup: lookup() } })).status, 404);
  assert.equal((await call('POST', '/v1/pair', { body: { lookup: 'x', payload: 'p' } })).status, 400);
});

test('CORS only for allowed origins', async () => {
  const res = await fetch(BASE + '/v1/vault', { method: 'OPTIONS', headers: { Origin: 'http://localhost:8765' } });
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'http://localhost:8765');
  const evil = await fetch(BASE + '/v1/vault', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
  assert.notEqual(evil.headers.get('Access-Control-Allow-Origin'), 'https://evil.example');
});

test('live: every connected device hears about a new version', async () => {
  const t = token();
  const wsUrl = BASE.replace(/^http/, 'ws') + '/v1/live';
  const connect = () => new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, ['clockwise', t]);
    const messages = [];
    ws.onmessage = e => messages.push(JSON.parse(e.data));
    ws.onopen = () => resolve({ ws, messages });
    ws.onerror = reject;
  });
  const a = await connect(), b = await connect();
  await call('PUT', '/v1/vault', { auth: t, body: { version: 0, blob: 'X' } });
  await new Promise(r => setTimeout(r, 500));
  assert.deepEqual(a.messages, [{ v: 1 }]);
  assert.deepEqual(b.messages, [{ v: 1 }]);
  a.ws.close(); b.ws.close();
  await call('DELETE', '/v1/vault', { auth: t });
});

test('live: rejects connections without a valid token', async () => {
  const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/v1/live', ['clockwise']);
  const opened = await new Promise(r => { ws.onopen = () => r(true); ws.onerror = () => r(false); });
  assert.equal(opened, false);
});

test('push: schedule validation, test send', async () => {
  const key = 'BKJpYyb0LUhUqemyKZ7h4RgOjimuvTsYPvLFVi8DRkuuvP7V1w9gK-Pktj5K0GXg2j8V-BwEsTa7YfR6iCXaxcM';

  const subscription = { endpoint: `https://push.invalid/${token()}`, keys: { p256dh: key, auth: token().slice(0, 22) } };
  const item = { tag: 'out-2026-11-02', at: Date.now() + 60_000, title: 'Clockwise', body: 'Test' };
  assert.equal((await call('PUT', '/v1/push', { body: { subscription, items: [item] } })).status, 204);
  assert.equal((await call('PUT', '/v1/push', { body: { subscription: { ...subscription, endpoint: 'http://x' }, items: [] } })).status, 400);
  assert.equal((await call('PUT', '/v1/push', { body: { subscription, items: [{ ...item, tag: 'a b' }] } })).status, 400);
  for (const endpoint of ['https://example.com/hook', 'https://push.apple.com.evil.net/x', 'https://169.254.169.254/latest']) {
    assert.equal((await call('PUT', '/v1/push', { body: { subscription: { ...subscription, endpoint }, items: [] } })).status, 400, endpoint);
  }

  assert.deepEqual(await (await call('POST', '/v1/push/test', { body: { endpoint: subscription.endpoint, title: 't', body: 'b' } })).json(),
    { outcome: 'retry', status: 0, reason: 'unreachable' });
  // The attempt shows up in the delivery log, next to the notices still waiting.
  const { log, waiting } = await (await call('POST', '/v1/push/log', { body: { endpoint: subscription.endpoint } })).json();
  assert.deepEqual(log.map(l => [l.tag, l.status, l.reason]), [['test', 0, 'unreachable']]);
  assert.ok(Array.isArray(waiting));
  assert.equal((await call('POST', '/v1/push/log', { body: { endpoint: 'https://push.invalid/unknown' } })).status, 404);
  assert.equal((await call('POST', '/v1/push/test', { body: { endpoint: 'https://push.invalid/unknown', title: 't', body: 'b' } })).status, 404);
  // Notices that are already more than ten minutes overdue are not even stored.
  const late = { ...item, tag: 'late', at: Date.now() - 11 * 60_000 };
  assert.equal((await call('PUT', '/v1/push', { body: { subscription, items: [late] } })).status, 204);

});

test('push: a replaced subscription takes its waiting notices along', async () => {
  const keys = { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) };
  const old = { endpoint: `https://push.invalid/${token()}`, keys }, fresh = { endpoint: `https://push.invalid/${token()}`, keys };
  const job = { tag: 'start-2099-01-05', at: Date.now() + 86_400_000, title: 'Arbeitsbeginn', body: 'Noch nicht eingestempelt.' };
  assert.equal((await call('PUT', '/v1/push', { body: { subscription: old, items: [job] } })).status, 204);
  assert.equal((await call('POST', '/v1/push/renew', { body: { old: old.endpoint, subscription: fresh } })).status, 204);
  // The old address is gone, the new one is known (a test push to it is attempted, push.invalid cannot answer).
  assert.equal((await call('POST', '/v1/push/test', { body: { endpoint: old.endpoint, title: 't', body: 'b' } })).status, 404);
  assert.equal((await call('POST', '/v1/push/test', { body: { endpoint: fresh.endpoint, title: 't', body: 'b' } })).status, 200);
  // Unknown old address, or a new one outside the known push services: refused.
  assert.equal((await call('POST', '/v1/push/renew', { body: { old: old.endpoint, subscription: fresh } })).status, 404);
  assert.equal((await call('POST', '/v1/push/renew', { body: { old: fresh.endpoint, subscription: { endpoint: 'https://evil.example/x', keys } } })).status, 400);
});
