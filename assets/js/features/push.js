import { SYNC_URL, VAPID_KEY } from '../sync/config.js';
import { store } from '../core/store.js';

const SENT_KEY = 'clockwise-push-sent';
const RESEND_MS = 15 * 60_000;
const SERVER_KEY = Uint8Array.from(atob(VAPID_KEY.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

let reg = null, sub = null, pending = null, running = null, queued = null, onSubscribed = async () => {};
let markReady;
const ready = new Promise(resolve => { markReady = resolve; });
export const currentSubscription = () => (sub ? sub.toJSON() : null);

// Without push (no server configured, or a browser without it – on iPhone outside the Home Screen app) the
// open app is the only way to notify.
export const pushSupported = () => Boolean(SYNC_URL) && 'PushManager' in window && 'serviceWorker' in navigator;
const wanted = () => store.state.settings.remind.on && Notification.permission === 'granted';

const post = (method, path, body, keepalive = false) => fetch(SYNC_URL + path, {
  method, headers: { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body), cache: 'no-store', keepalive,
});

// iOS only accepts pushManager.subscribe() as the first thing a tap does – no await before it.
export function subscribe() {
  if (sub || !reg || !wanted()) return Promise.resolve(sub);
  return pending ||= reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: SERVER_KEY })
    .then(async s => {
      sub = s;
      document.removeEventListener('click', subscribe, true);
      await onSubscribed();
      return s;
    })
    .catch(() => null)
    .finally(() => { pending = null; });
}

// The push service has given up on this subscription (expired). Drop it here too; the next tap anywhere in the
// app subscribes again (iOS only allows that within a tap) and sends the lists to the new address.
async function renew() {
  const old = sub;
  sub = null;
  await old?.unsubscribe().catch(() => {});
  document.addEventListener('click', subscribe, true);
}

export async function initPush(resync) {
  if (!pushSupported()) return markReady();
  onSubscribed = resync;
  reg = await navigator.serviceWorker.ready;
  sub = await reg.pushManager.getSubscription();
  markReady();
  if (!sub) document.addEventListener('click', subscribe, true);
  await resync();
}

const readSent = () => { try { return JSON.parse(localStorage.getItem(SENT_KEY)) || {}; } catch { return {}; } };

// Hands every device its list of upcoming notifications; the server sends them even while the app is closed.
// A list is only sent again when it changed. This device's own list is also refreshed now and then, in case
// another device replaced it with an older one. One rejected list does not stop the others.
async function upload(targets, keepalive) {
  const sent = readSent();
  for (const { subscription, items, own } of targets) {
    const body = JSON.stringify({ subscription, items }), prev = sent[subscription.endpoint];
    const fresh = prev && prev.body === body && (!own || !items.length || Date.now() - prev.at < RESEND_MS);
    if (fresh) continue;
    const res = await post('PUT', '/v1/push', body, keepalive).catch(() => null);
    if (own && res?.status === 410) await renew();
    // A list the server refuses (bad or expired push address) is not retried until it changes.
    else if (res?.ok || res?.status === 400 || res?.status === 410) sent[subscription.endpoint] = { body, at: Date.now() };
  }
  localStorage.setItem(SENT_KEY, JSON.stringify(sent));
}

export function syncPush(targets, { keepalive = false } = {}) {
  if (running) { queued = { targets, keepalive }; return running; }
  running = (async () => {
    let job = { targets, keepalive };
    while (job) { queued = null; await upload(job.targets, job.keepalive); job = queued; }
    running = null;
  })();
  return running;
}

// 'sent': accepted by the push service (arrives with the app closed too), 'renewed': the subscription had
// expired and is renewed with the next tap, 'local': this device has no push (e.g. iPhone outside the Home
// Screen app), 'refused': the push service refused it, 'failed': server or push service not reachable.
export async function sendPushTest(title, body) {
  const s = sub || await subscribe();
  if (!s) return 'local';
  const res = await post('POST', '/v1/push/test', { endpoint: s.endpoint, title, body }).catch(() => null);
  if (res?.status === 404) { await renew(); return 'renewed'; }
  const result = res?.ok ? await res.json() : null;
  if (result?.outcome === 'gone') { await renew(); return 'renewed'; }
  if (result?.outcome === 'sent') return 'sent';
  return result?.outcome === 'fail' ? 'refused' : 'failed';
}

// The server's delivery log for this device: { log: [{ tag, at, sent_at, status, reason }], waiting: [{ tag, at }] },
// or null without a subscription or connection.
export async function pushLog() {
  await ready;
  if (!sub) return null;
  const res = await post('POST', '/v1/push/log', { endpoint: sub.endpoint }).catch(() => null);
  return res?.ok ? res.json() : null;
}
