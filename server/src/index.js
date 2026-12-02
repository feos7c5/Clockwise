export { VaultChannel } from './channel.js';
import { sendPush, outcome } from './webpush.js';
import pushSchema from '../migrations/0002_push.sql';
import sentSchema from '../migrations/0003_push_sent.sql';
import goneSchema from '../migrations/0004_push_gone.sql';
import logSchema from '../migrations/0005_push_log.sql';

const MAX_BLOB = 2_000_000;
const MAX_PAYLOAD = 2_000;
const PAIR_TTL_MS = 10 * 60 * 1000;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const LOOKUP_RE = /^[0-9a-f]{64}$/;
const KEY_RE = /^[A-Za-z0-9_-]{16,128}$/;
const TAG_RE = /^[\w-]{1,40}$/;
const MAX_JOBS = 20;
// A notice more than ten minutes late is worthless (or wrong: "7 h worked" after clocking out at 8 h). It is
// neither sent nor retried after that, and the push service drops it once that time is up.
const PUSH_STALE_MS = 10 * 60 * 1000;
const PUSH_IDLE_MS = 60 * 86_400_000;
const SENT_KEEP_MS = 2 * 86_400_000;
const LOG_KEEP_MS = 7 * 86_400_000;
const LOG_SHOWN = 12;
const SEND_CRON = '* * * * *';
// Only the browsers' own push services may be called, so the server cannot be used to reach other hosts.
const PUSH_HOSTS = ['push.apple.com', 'fcm.googleapis.com', 'push.services.mozilla.com', 'notify.windows.com'];

async function sha256Hex(text) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function cors(request, env) {
  const origin = request.headers.get('Origin');
  const allowed = env.ALLOWED_ORIGINS.split(',').map(s => s.trim());
  return {
    'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0],
    'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, If-None-Match',
    'Access-Control-Expose-Headers': 'ETag',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

const json = (body, status, headers) =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { ...headers, ...(body === null ? {} : { 'Content-Type': 'application/json' }) },
  });

async function readJson(request, limit) {
  const text = await request.text();
  if (text.length > limit) throw new HttpError(413, 'too_large');
  try { return JSON.parse(text); } catch { throw new HttpError(400, 'bad_json'); }
}

class HttpError extends Error {
  constructor(status, code) { super(code); this.status = status; }
}

async function vaultId(request) {
  const token = (request.headers.get('Authorization') || '').replace(/^Bearer /, '');
  if (!TOKEN_RE.test(token)) throw new HttpError(401, 'unauthorized');
  return sha256Hex(token);
}

async function getVault(request, env) {
  const known = Number((request.headers.get('If-None-Match') || '').replace(/\D/g, '')) || 0;
  const row = await env.DB.prepare('SELECT version, CASE WHEN version = ? THEN NULL ELSE blob END AS blob FROM vaults WHERE id = ?')
    .bind(known, await vaultId(request)).first();
  if (!row) throw new HttpError(404, 'not_found');
  if (row.blob === null) return { status: 304, body: null, etag: row.version };
  return { status: 200, body: { version: row.version, blob: row.blob }, etag: row.version };
}

async function putVault(request, env) {
  const id = await vaultId(request);
  const { version, blob } = await readJson(request, MAX_BLOB + 1000);
  if (!Number.isInteger(version) || version < 0 || typeof blob !== 'string' || blob.length > MAX_BLOB) {
    throw new HttpError(400, 'bad_request');
  }
  const now = Date.now();
  const result = version === 0
    ? await env.DB.prepare('INSERT INTO vaults (id, version, blob, updated_at) VALUES (?, 1, ?, ?) ON CONFLICT(id) DO NOTHING')
      .bind(id, blob, now).run()
    : await env.DB.prepare('UPDATE vaults SET version = version + 1, blob = ?, updated_at = ? WHERE id = ? AND version = ?')
      .bind(blob, now, id, version).run();
  if (result.meta.changes === 1) return { status: 200, body: { version: version + 1 }, id };

  const current = await env.DB.prepare('SELECT version, blob FROM vaults WHERE id = ?').bind(id).first();
  return { status: 409, body: current ? { version: current.version, blob: current.blob } : { version: 0, blob: null } };
}

const channel = (env, id) => env.CHANNEL.get(env.CHANNEL.idFromName(id));

async function openLive(request, env) {
  const origin = request.headers.get('Origin');
  if (origin && !env.ALLOWED_ORIGINS.split(',').map(s => s.trim()).includes(origin)) throw new HttpError(403, 'forbidden');
  if (request.headers.get('Upgrade') !== 'websocket') throw new HttpError(426, 'upgrade_required');
  const protocols = (request.headers.get('Sec-WebSocket-Protocol') || '').split(',').map(s => s.trim());
  const token = protocols.find(p => TOKEN_RE.test(p));
  if (protocols[0] !== 'clockwise' || !token) throw new HttpError(401, 'unauthorized');
  return channel(env, await sha256Hex(token)).fetch(request);
}

async function deleteVault(request, env) {
  await env.DB.prepare('DELETE FROM vaults WHERE id = ?').bind(await vaultId(request)).run();
}

async function createPairing(request, env) {
  const { lookup, payload } = await readJson(request, MAX_PAYLOAD + 200);
  if (!LOOKUP_RE.test(lookup || '') || typeof payload !== 'string' || payload.length > MAX_PAYLOAD) {
    throw new HttpError(400, 'bad_request');
  }
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM pairings WHERE expires_at < ?').bind(now),
    env.DB.prepare('INSERT OR REPLACE INTO pairings (lookup, payload, expires_at) VALUES (?, ?, ?)').bind(lookup, payload, now + PAIR_TTL_MS),
  ]);
}

async function claimPairing(request, env) {
  const { lookup } = await readJson(request, 200);
  if (!LOOKUP_RE.test(lookup || '')) throw new HttpError(400, 'bad_request');
  const row = await env.DB.prepare('DELETE FROM pairings WHERE lookup = ? AND expires_at >= ? RETURNING payload')
    .bind(lookup, Date.now()).first();
  if (!row) throw new HttpError(404, 'not_found');
  return { payload: row.payload };
}

// The push tables create themselves, so a deploy alone is enough to enable push.
let pushReady;
const ensurePushSchema = env => (pushReady ||= env.DB.batch(
  [pushSchema, sentSchema, goneSchema, logSchema].join(';').replace(/--[^\n]*/g, '').split(';').map(q => q.trim()).filter(Boolean).map(q => env.DB.prepare(q)),
).catch(e => { pushReady = null; throw e; }));

function allowedPushHost(host, env) {
  const extra = (env.PUSH_TEST_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean);
  return [...PUSH_HOSTS, ...extra].some(h => host === h || host.endsWith('.' + h));
}

function pushSubscription(sub, env) {
  let url;
  try { url = new URL(sub.endpoint); } catch { throw new HttpError(400, 'bad_request'); }
  if (url.protocol !== 'https:' || sub.endpoint.length > 1000 || !allowedPushHost(url.hostname, env)
    || !KEY_RE.test(sub.keys?.p256dh || '') || !KEY_RE.test(sub.keys?.auth || '')) {
    throw new HttpError(400, 'bad_request');
  }
  return { endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth };
}

const validJob = j => j && TAG_RE.test(j.tag) && Number.isInteger(j.at)
  && typeof j.title === 'string' && j.title.length <= 100 && typeof j.body === 'string' && j.body.length <= 300;

async function putPush(request, env) {
  await ensurePushSchema(env);
  const { subscription, items } = await readJson(request, 20_000);
  const sub = pushSubscription(subscription || {}, env);
  if (!Array.isArray(items) || items.length > MAX_JOBS || !items.every(validJob)) throw new HttpError(400, 'bad_request');
  const id = await sha256Hex(sub.endpoint), now = Date.now();
  if (await env.DB.prepare('SELECT 1 FROM push_gone WHERE id = ?').bind(id).first()) throw new HttpError(410, 'gone');
  // The new list replaces everything still waiting, also jobs that are due but not sent yet; a job that was
  // already delivered is never sent twice.
  await env.DB.batch([
    env.DB.prepare('INSERT OR REPLACE INTO push_subs (id, endpoint, p256dh, auth, updated_at) VALUES (?, ?, ?, ?, ?)')
      .bind(id, sub.endpoint, sub.p256dh, sub.auth, now),
    env.DB.prepare('DELETE FROM push_jobs WHERE sub_id = ?').bind(id),
    ...items.filter(j => j.at > now - PUSH_STALE_MS).map(j => env.DB.prepare(`INSERT OR REPLACE INTO push_jobs (sub_id, tag, at, title, body)
      SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM push_sent WHERE sub_id = ? AND tag = ? AND at = ?)`)
      .bind(id, j.tag, j.at, j.title, j.body, id, j.tag, j.at)),
  ]);
}

const findSub = async (env, endpoint) => env.DB.prepare('SELECT * FROM push_subs WHERE id = ?').bind(await sha256Hex(String(endpoint || ''))).first();

const logPush = (env, subId, tag, at, result) => env.DB.prepare('INSERT INTO push_log (sub_id, tag, at, sent_at, status, reason) VALUES (?, ?, ?, ?, ?, ?)')
  .bind(subId, tag, at, Date.now(), result.status, result.reason).run();

async function testPush(request, env) {
  await ensurePushSchema(env);
  const { endpoint, title, body } = await readJson(request, 2_000);
  const sub = await findSub(env, endpoint);
  if (!sub) throw new HttpError(404, 'not_found');
  const now = Date.now();
  const result = await sendPush(sub, { title: String(title).slice(0, 100), body: String(body).slice(0, 300), tag: 'test', at: now }, env, 60);
  const kind = outcome(result);
  if (kind === 'gone') await dropSub(env, sub.id, true);
  else await logPush(env, sub.id, 'test', now, result);
  return { outcome: kind, status: result.status, reason: result.reason };
}

// The latest deliveries and the notices still waiting for one subscription – shown in the app's settings.
async function pushLog(request, env) {
  await ensurePushSchema(env);
  const { endpoint } = await readJson(request, 2_000);
  const sub = await findSub(env, endpoint);
  if (!sub) throw new HttpError(404, 'not_found');
  const log = await env.DB.prepare('SELECT tag, at, sent_at, status, reason FROM push_log WHERE sub_id = ? ORDER BY sent_at DESC LIMIT ?').bind(sub.id, LOG_SHOWN).all();
  const jobs = await env.DB.prepare('SELECT tag, at FROM push_jobs WHERE sub_id = ? ORDER BY at').bind(sub.id).all();
  return { log: log.results, waiting: jobs.results };
}

// A push service replaced a subscription (sent by the app's service worker): the waiting notices move to the
// new address, so they still arrive while the app stays closed.
async function renewPush(request, env) {
  await ensurePushSchema(env);
  const { old, subscription } = await readJson(request, 4_000);
  const oldId = await sha256Hex(String(old || ''));
  if (!(await env.DB.prepare('SELECT 1 FROM push_subs WHERE id = ?').bind(oldId).first())) throw new HttpError(404, 'not_found');
  const sub = pushSubscription(subscription || {}, env), id = await sha256Hex(sub.endpoint);
  if (id === oldId) return;
  await env.DB.batch([
    env.DB.prepare('INSERT OR REPLACE INTO push_subs (id, endpoint, p256dh, auth, updated_at) VALUES (?, ?, ?, ?, ?)')
      .bind(id, sub.endpoint, sub.p256dh, sub.auth, Date.now()),
    env.DB.prepare('UPDATE OR REPLACE push_jobs SET sub_id = ? WHERE sub_id = ?').bind(id, oldId),
    env.DB.prepare('UPDATE OR REPLACE push_sent SET sub_id = ? WHERE sub_id = ?').bind(id, oldId),
    env.DB.prepare('DELETE FROM push_subs WHERE id = ?').bind(oldId),
  ]);
}

// `gone`: the push service said the address no longer exists – remember it, so it is not taken up again.
const dropSub = (env, id, gone = false) => env.DB.batch([
  ...(gone ? [env.DB.prepare('INSERT OR REPLACE INTO push_gone (id, at) VALUES (?, ?)').bind(id, Date.now())] : []),
  env.DB.prepare('DELETE FROM push_jobs WHERE sub_id = ?').bind(id),
  env.DB.prepare('DELETE FROM push_sent WHERE sub_id = ?').bind(id),
  env.DB.prepare('DELETE FROM push_log WHERE sub_id = ?').bind(id),
  env.DB.prepare('DELETE FROM push_subs WHERE id = ?').bind(id),
]);

async function sendDuePushes(env) {
  await ensurePushSchema(env);
  const now = Date.now();
  const { results } = await env.DB.prepare(`SELECT j.sub_id, j.tag, j.at, j.title, j.body, s.endpoint, s.p256dh, s.auth
    FROM push_jobs j JOIN push_subs s ON s.id = j.sub_id WHERE j.at <= ? ORDER BY j.at LIMIT 200`).bind(now).all();
  await Promise.all(results.map(async job => {
    // Claim the job before sending: once it is marked as sent, a new list from a device cannot put it back.
    const keys = [job.sub_id, job.tag, job.at];
    const claimed = (await env.DB.prepare('INSERT OR IGNORE INTO push_sent (sub_id, tag, at) VALUES (?, ?, ?)').bind(...keys).run()).meta.changes === 1;
    const taken = await env.DB.prepare('DELETE FROM push_jobs WHERE sub_id = ? AND tag = ? AND at = ? RETURNING tag').bind(...keys).first();
    const unclaim = () => env.DB.prepare('DELETE FROM push_sent WHERE sub_id = ? AND tag = ? AND at = ?').bind(...keys).run();
    if (!claimed || !taken) return claimed ? unclaim() : null;
    const left = Math.floor((job.at + PUSH_STALE_MS - now) / 1000);
    if (left <= 0) return logPush(env, job.sub_id, job.tag, job.at, { status: 0, reason: 'expired' });
    const result = await sendPush(job, { title: job.title, body: job.body, tag: job.tag, at: job.at }, env, left);
    const kind = outcome(result);
    if (kind === 'gone') return dropSub(env, job.sub_id, true);
    await logPush(env, job.sub_id, job.tag, job.at, result);
    if (kind === 'retry') {
      await unclaim();
      await env.DB.prepare('INSERT OR IGNORE INTO push_jobs (sub_id, tag, at, title, body) VALUES (?, ?, ?, ?, ?)').bind(...keys, job.title, job.body).run();
    }
  }));
}

async function cleanUp(env) {
  await ensurePushSchema(env);
  const now = Date.now();
  await env.DB.prepare('DELETE FROM push_sent WHERE at < ?').bind(now - SENT_KEEP_MS).run();
  await env.DB.prepare('DELETE FROM pairings WHERE expires_at < ?').bind(now).run();
  await env.DB.prepare('DELETE FROM push_gone WHERE at < ?').bind(now - PUSH_IDLE_MS).run();
  await env.DB.prepare('DELETE FROM push_log WHERE sent_at < ?').bind(now - LOG_KEEP_MS).run();
  const { results: idle } = await env.DB.prepare('SELECT id FROM push_subs WHERE updated_at < ?').bind(now - PUSH_IDLE_MS).all();
  await Promise.all(idle.map(s => dropSub(env, s.id)));
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(event.cron === SEND_CRON ? sendDuePushes(env) : cleanUp(env));
  },


  async fetch(request, env, ctx) {
    const headers = cors(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    const { pathname } = new URL(request.url);
    const route = `${request.method} ${pathname}`;
    try {
      switch (route) {
        case 'GET /v1/vault': { const r = await getVault(request, env); return json(r.body, r.status, { ...headers, ETag: `"${r.etag}"`, 'Cache-Control': 'no-store' }); }
        case 'PUT /v1/vault': {
          const r = await putVault(request, env);
          if (r.id) ctx.waitUntil(channel(env, r.id).fetch('https://channel/notify', { method: 'POST', body: JSON.stringify({ version: r.body.version }) }));
          return json(r.body, r.status, headers);
        }
        case 'GET /v1/live': return await openLive(request, env);
        case 'DELETE /v1/vault': await deleteVault(request, env); return json(null, 204, headers);
        case 'POST /v1/pair': await createPairing(request, env); return json(null, 201, headers);
        case 'POST /v1/pair/claim': return json(await claimPairing(request, env), 200, headers);
        case 'PUT /v1/push': await putPush(request, env); return json(null, 204, headers);
        case 'POST /v1/push/log': return json(await pushLog(request, env), 200, { ...headers, 'Cache-Control': 'no-store' });
        case 'POST /v1/push/renew': await renewPush(request, env); return json(null, 204, headers);
        case 'POST /v1/push/test': return json(await testPush(request, env), 200, headers);
        case 'GET /': return json({ service: 'clockwise-sync', ok: true }, 200, headers);
        default: return json({ error: 'not_found' }, 404, headers);
      }
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      return json({ error: e instanceof HttpError ? e.message : 'internal' }, status, headers);
    }
  },
};
