import { STATES } from '../../core/holidays.js';
import { store, save } from '../../core/store.js';
import { t, weekdayShort } from '../../i18n/index.js';
import { $, $$, esc, cardHead, settingRow } from '../../ui/dom.js';
import { applyTheme } from '../../ui/theme.js';
import { rerender } from '../../ui/nav.js';
import { sendTest, notificationPermission, checkReminders } from '../../features/reminders.js';
import { subscribe, pushLog } from '../../features/push.js';

const s = () => store.state.settings;

const ACCENTS = ['sage', 'ocean', 'lavender', 'terracotta', 'graphite'];
const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const update = fn => { fn(s()); save(); };

const segment = (attr, current, options) =>
  `<div class="seg">${options.map(([k, label]) => `<button data-${attr}="${k}" class="${current === k ? 'on' : ''}">${label}</button>`).join('')}</div>`;

export const appearance = {
  html: () => `<section class="card">${cardHead(t('settings.appearance'))}
    ${segment('th', s().theme, [['system', t('settings.themeSystem')], ['light', t('settings.themeLight')], ['dark', t('settings.themeDark')]])}
    <div class="card-head sub"><h2>${t('settings.accent')}</h2></div>
    <div class="swatches" role="radiogroup" aria-label="${t('settings.accent')}">${ACCENTS.map(k => `<button class="swatch ${(s().accent || 'sage') === k ? 'on' : ''}" role="radio" aria-checked="${(s().accent || 'sage') === k}" data-accent-pick="${k}" style="--c:var(--sw-${k});--c-on:var(--sw-${k}-on)"><i>${CHECK}</i><span>${t(`settings.accents.${k}`)}</span></button>`).join('')}</div>
    <div class="card-head sub"><h2>${t('settings.language')}</h2></div>
    ${segment('lang', s().language, [['system', t('settings.languageSystem')], ['de', 'Deutsch'], ['en', 'English']])}
  </section>`,
  bind: view => {
    $$('[data-th]', view).forEach(b => (b.onclick = () => { update(x => (x.theme = b.dataset.th)); applyTheme(); rerender(); }));
    $$('[data-accent-pick]', view).forEach(b => (b.onclick = () => { update(x => (x.accent = b.dataset.accentPick)); applyTheme(); rerender(); }));
    $$('[data-lang]', view).forEach(b => (b.onclick = () => { update(x => (x.language = b.dataset.lang)); rerender(); }));
  },
};

// What the server did with this device's notifications: the last deliveries (with the push service's answer)
// and what is still waiting – so "no notification came" can be told apart from "it was never sent".
const LOG_TITLES = { start: 'notify.missingTitle', soll: 'notify.targetTitle', out: 'notify.autoOutTitle', test: 'settings.testTitle' };
const when = ms => {
  const d = new Date(ms);
  return `${weekdayShort(d.getDay())} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
function deliveryState({ status, reason }) {
  if (status >= 200 && status < 300) return 'sent';
  if (reason === 'expired') return 'expired';
  return status === 0 || status === 429 || status >= 500 ? 'retry' : 'refused';
}
async function showLog(view) {
  const box = $('#rLog', view);
  const data = box && await pushLog();
  if (!data || !box.isConnected) return;
  const title = tag => t(LOG_TITLES[tag.split('-')[0]] || 'settings.testTitle');
  const rows = [
    ...data.waiting.map(j => ({ at: j.at, html: `<span>${esc(title(j.tag))}</span><span>${when(j.at)}</span><span class="muted">${t('settings.delivery.waiting')}</span>` })),
    ...data.log.map(l => {
      const state = deliveryState(l);
      const why = state === 'retry' || state === 'refused' ? [l.status || null, l.reason].filter(Boolean).join(' ') : '';
      const detail = why ? ` (${esc(why)})` : '';
      return { at: l.sent_at, html: `<span>${esc(title(l.tag))}</span><span>${when(l.sent_at)}</span><span class="delivery-${state}">${t(`settings.delivery.${state}`)}${detail}</span>` };
    }),
  ].sort((a, b) => b.at - a.at);
  box.innerHTML = rows.length ? `<div class="pick-label">${t('settings.delivery.title')}</div>
    <ul class="list compact delivery">${rows.map(r => `<li>${r.html}</li>`).join('')}</ul>` : '';
}

export const reminders = {
  html: () => {
    const rs = s().remind, perm = notificationPermission();
    const test = perm === 'granted' && rs.on ? `<button class="btn btn-sm" id="rTest">${t('settings.sendTest')}</button>` : '';
    const hours = [0, 9, 10, 11, 12].map(h => `<option value="${h}" ${rs.forgot === h ? 'selected' : ''}>${h ? h + ' h' : t('settings.off')}</option>`).join('');
    return `<section class="card">${cardHead(t('settings.reminders'), test)}
      <label class="switch"><span>${t('settings.notifications')}</span>
        <input type="checkbox" id="rOn" ${rs.on && perm === 'granted' ? 'checked' : ''} ${perm === 'unsupported' ? 'disabled' : ''}></label>
      <label class="switch"><span>${t('settings.notifyTarget')}</span><input type="checkbox" id="rSoll" ${rs.soll ? 'checked' : ''}></label>
      ${settingRow(t('settings.remindAt'), `<input type="time" id="rAt" value="${rs.at}">`)}
      ${settingRow(t('settings.forgotAfter'), `<select id="rForgot">${hours}</select>`)}
      <p class="hint">${perm === 'denied' ? t('settings.notifyBlocked') + ' ' : ''}${t('settings.notifyHint')}</p>
      <p class="hint test-result" id="rResult" role="status" hidden></p>
      <div id="rLog"></div></section>`;
  },
  bind: view => {
    $('#rOn', view).onchange = async e => {
      if (e.target.checked && Notification.permission !== 'granted' && (await Notification.requestPermission()) !== 'granted') {
        e.target.checked = false;
      } else {
        update(x => (x.remind.on = e.target.checked));
        await subscribe();
        await checkReminders();
      }
      rerender();
    };
    $('#rAt', view).onchange = e => { update(x => (x.remind.at = e.target.value || '09:00')); checkReminders(); };
    $('#rForgot', view).onchange = e => { update(x => (x.remind.forgot = +e.target.value)); checkReminders(); };
    $('#rSoll', view).onchange = e => { update(x => (x.remind.soll = e.target.checked)); checkReminders(); };
    $('#rTest', view)?.addEventListener('click', async e => {
      const button = e.currentTarget, out = $('#rResult', view);
      button.disabled = true;
      const result = await sendTest();
      button.disabled = false;
      out.textContent = t(`settings.test.${result}`);
      out.dataset.result = result;
      out.hidden = false;
      showLog(view);
    });
    showLog(view);
  },
};

export const person = {
  html: () => `<section class="card">${cardHead(t('settings.person'))}
    <div class="grid-2">
      <label class="field"><span>${t('settings.name')}</span><input type="text" id="sName" value="${esc(s().name)}"></label>
      <label class="field"><span>${t('settings.pnr')}</span><input type="text" id="sPnr" value="${esc(s().pnr)}"></label>
    </div>
    <label class="field"><span>${t('settings.state')}</span><select id="sLand">${STATES
      .map(k => `<option value="${k}" ${s().land === k ? 'selected' : ''}>${t(`states.${k}`)}</option>`).join('')}</select></label>
    <label class="switch" style="margin-top:var(--sp-2)"><span>${t('settings.halfDays')}</span>
      <input type="checkbox" id="sHalf" ${s().halfHolidays ? 'checked' : ''}></label></section>`,
  bind: view => {
    $('#sName', view).onchange = e => update(x => (x.name = e.target.value));
    $('#sPnr', view).onchange = e => update(x => (x.pnr = e.target.value));
    $('#sLand', view).onchange = e => update(x => (x.land = e.target.value));
    $('#sHalf', view).onchange = e => update(x => (x.halfHolidays = e.target.checked));
  },
};
