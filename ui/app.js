import * as E from './engine.js';
import * as M from './mic.js';
import * as R from './route.js';
import * as P from './setup.js';

const T = window.__TAURI__;
const call = (c, a) => T.core.invoke(c, a);
const $ = s => document.querySelector(s);
const clone = o => JSON.parse(JSON.stringify(o));
const CAPS = ['#f0b429', '#7db7d9', '#e8795a', '#7fc29b', '#c4a9e0', '#e6dfc8'];
const cap = i => CAPS[i % CAPS.length];
const ARM_MS = 1500, KEEP_S = 15, FREE_BOOST = 12, STEP_BOOST = 6, RAMP_DB_S = 12;

const S = {
  devs: [], status: null, cur: null, mode: 'simple', prof: {}, mine: [],
  armed: false, level: 0, rampAt: 0, okBoost: FREE_BOOST, good: null, trial: null,
  sel: -1, applyErr: null, notice: null,
};
Object.assign(S, { page: 'out', inputs: [], mic: null, mics: {}, desk: R.newDesk(), dll: null, mm: [], strips: [], live: { src: [], bus: [], mic: null }, tuning: false, mixTab: 'volumes', known: {}, pins: [], wide: {},
  shown: {}, alias: {}, set: { theme: 'studio', zoom: 100, tray: true, panic: 'ctrl+shift+f9', mute: '' }, badKeys: [],
  groups: [], scenes: [], keys: {}, midi: { on: false, map: {} }, pads: [], open: {}, loud: null, loudOf: 'out|default', aim: 'music' });
const isMic = () => S.page === 'mic', isMix = () => !isMic() && S.page !== 'out'; // mixer, devices and settings have no EQ of their own
const vis = l => l.filter(d => S.shown[d.guid] ?? !d.hidden);
const store = () => (isMic() ? S.mics : S.prof), key = () => (isMic() ? S.mic : S.cur);
const dev = () => (isMix() ? undefined : store()[key()]);
const info = () => (isMic() ? S.inputs : S.devs).find(d => d.guid === key());
const rate = () => info()?.sampleRate || 48000;
const db = (v, n = 1) => `${v > 0.04 ? '+' : ''}${(Math.abs(v) < 0.05 ? 0 : v).toFixed(n)} dB`.replace('-', '\u2212');
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

/* Undo */
const past = {}; let lastEdit = 0;
function edit(fn, { step = false } = {}) {
  const d = dev(); if (!d) return;
  const now = Date.now();
  if (step || now - lastEdit > 700) { (past[key()] ||= []).push(clone(d)); if (past[key()].length > 60) past[key()].shift(); }
  lastEdit = now;
  fn(d);
}
function undo() {
  const p = isMix() ? null : past[key()]?.pop(); if (!p) return;
  store()[key()] = p; S.sel = -1; lastEdit = 0; drawPanel(); refresh();
}

/* Sending settings to Equalizer APO. Rises in amp are ramped; drops are instant. */
let sendT = 0, saveT = 0, rampT = 0, sending = false, again = false;
const target = () => E.resolve(dev(), true, rate()).over;
function heard() { return { ...clone(dev()), trim: Math.min(0, S.level - target()) }; }
/* S.level follows the loudest point of the whole chain, whatever raised it: amp, sub, bands or guard. */
function ramp() {
  clearTimeout(rampT);
  if (!S.armed) return;
  const to = target(), now = performance.now(), dt = Math.min(0.2, (now - S.rampAt) / 1000);
  S.rampAt = now;
  S.level = to <= S.level ? to : Math.min(to, S.level + RAMP_DB_S * dt);
  if (S.level < to) rampT = setTimeout(() => { ramp(); send(); }, 150);
}
function queue() {
  if (!sendT) sendT = setTimeout(() => { sendT = 0; send(); }, 110);
  clearTimeout(saveT); saveT = setTimeout(save, 400);
}
async function send() {
  if (sending) { again = true; return; }
  if (!S.status?.installed) { S.applyErr = null; return drawFoot(); }
  sending = true;
  const rates = Object.fromEntries(S.devs.map(d => [d.guid, d.sampleRate]));
  const now = { ...S.prof }; if (S.armed) now[S.cur] = heard();
  try {
    if (!S.status.connected) { await call('connect'); S.status = await call('status'); drawNotices(); }
    const mics = await micConfig(), ch = Object.fromEntries(S.devs.map(d => [d.guid, d.channels || 2]));
    if (Object.values(S.prof).some(d => d.on && d.even)) S.dll ||= await call('mic_prepare');
    await call('apply', { live: E.configText(now, S.armed ? S.cur : null, rates, S.dll, ch) + mics, safe: E.configText(S.prof, null, rates, S.dll, ch) + mics });
    S.applyErr = null;
  } catch (e) { S.applyErr = String(e); }
  sending = false;
  if (again) { again = false; send(); }
  drawFoot();
}
const save = () => (S.gone || !S.ready ? Promise.resolve() : call('save_state', { json: S.lastSave = JSON.stringify({ v: 1, mode: S.mode === 'danger' || S.mode === 'plugins' ? 'expert' : S.mode, cur: S.cur, page: S.page, mic: S.mic, prof: S.prof, mine: S.mine, mics: S.mics, desk: S.desk, mixTab: S.mixTab, known: S.known, pins: S.pins, groups: S.groups, scenes: S.scenes, keys: S.keys, midi: S.midi, aim: S.aim, shown: S.shown, alias: S.alias, set: S.set }) })
  .catch(e => { S.applyErr = `Could not save your settings: ${e}`; drawFoot(); }));

/* One call after any change */
function refresh() {
  if (isMix()) return;
  if (isMic()) { pushMics(); drawGraph(); syncPanel(); drawFoot(); clearTimeout(saveT); saveT = setTimeout(save, 400); return; }
  if (!dev()) return;
  if (S.armed) { watchLevel(); ramp(); }
  drawGraph(); syncPanel(); drawFoot(); queue();
}

/* Danger zone */
let tick = 0;
function watchLevel() {
  const d = dev(), over = E.resolve(d, true, rate()).over;
  if (over <= S.okBoost + 0.01) { if (S.trial) endTrial(); S.good = clone(d); return; }
  if (!S.trial) { S.trial = { left: KEEP_S, top: over }; clearInterval(tick); tick = setInterval(count, 1000); drawNotices(); }
  else if (over > S.trial.top + 0.5) { S.trial = { left: KEEP_S, top: over }; drawNotices(); }
}
function count() {
  if (!S.trial) return clearInterval(tick);
  if (--S.trial.left <= 0) return goBack('The level was not confirmed and has been restored.');
  const c = $('.count'); if (c) c.textContent = S.trial.left;
}
function endTrial() { S.trial = null; clearInterval(tick); drawNotices(); }
function keepLevel() {
  S.okBoost = E.resolve(dev(), true, rate()).over + STEP_BOOST; S.good = clone(dev()); endTrial();
}
function goBack(msg) {
  S.prof[S.cur] = clone(S.good); endTrial(); drawPanel(); refresh(); if (msg) flash(msg);
}
function arm() {
  const d = dev();
  S.level = E.resolve(d, false, rate()).over; S.rampAt = performance.now();
  d.amp = d.sub = 0; S.armed = true;
  S.okBoost = Math.max(FREE_BOOST, E.resolve(d, true, rate()).over); S.good = clone(d);
  plate(); drawAll();
}
function disarm(redraw = true) {
  if (!S.armed) return;
  const d = dev();
  if (S.trial) S.prof[S.cur] = clone(S.good);
  const k = dev();
  if (k.amp || k.sub || k.bands.some(b => Math.abs(b.g) > E.LIMIT.normal)) k.last = { amp: k.amp, sub: k.sub, bands: clone(k.bands) };
  k.amp = k.sub = 0;
  for (const b of k.bands) b.g = Math.max(-E.LIMIT.normal, Math.min(E.LIMIT.normal, b.g));
  delete past[S.cur];
  S.armed = false; clearTimeout(rampT); endTrial();
  document.body.style.setProperty('--arm', 0);
  if (redraw) { plate(); drawAll(); }
  send();
}
const night = matchMedia('(prefers-color-scheme: dark)');
night.onchange = () => plate();
function plate() {
  document.body.dataset.plate = S.armed ? 'danger' : isMix() ? (S.page === 'mix' && S.mixTab === 'routing' ? 'expert' : 'simple') : S.mode === 'simple' ? 'simple' : 'expert';
  document.body.dataset.theme = S.set.theme === 'system' ? (night.matches ? 'dark' : 'light') : S.set.theme;
}

function setMode(m) {
  if (S.page === 'mix') { if (m !== S.mixTab) { S.mixTab = m; plate(); drawAll(); save(); } return; }
  if (m === S.mode) return;
  if (S.armed) disarm(false);
  S.mode = m; S.sel = -1; plate(); drawAll();
}
function pick(guid) {
  if (S.page === 'out' && guid === S.cur) return;
  if (S.armed) disarm(false);
  leaveMic(); S.page = 'out'; if (S.mode === 'plugins') S.mode = 'expert';
  S.cur = guid; S.sel = -1; ensure(guid); call('meter', { guid }); plate(); drawAll();
}
const ensure = g => { S.prof[g] ||= E.newDevice(); };

/* Drawing: rail, header, notices, footer */
const ICON = {
  mixer: '<path d="M5 3v18M12 3v18M19 3v18M2.500 8h5M9.500 15h5M16.500 6h5"/>', devices: '<path d="M9 2v5M15 2v5M6 7h12v4a6 6 0 0 1-12 0zM12 17v5"/>',
  settings: '<circle cx="12" cy="12" r="3.200"/><path d="M12 2.500v3.200M12 18.300v3.200M2.500 12h3.200M18.300 12h3.200M5.300 5.300l2.250 2.250M16.450 16.450l2.250 2.250M5.300 18.700l2.250-2.250M16.450 7.550l2.250-2.250"/>',
  scenes: '<path d="M12 3l9 4.800-9 4.800-9-4.800zM3.500 12.200L12 16.700l8.500-4.500M3.500 16.500L12 21l8.500-4.500"/>',
  speaker: '<path d="M3 9v6h4l6 5V4L7 9zM16.500 8.500a5 5 0 0 1 0 7M19 6a9 9 0 0 1 0 12"/>', phones: '<path d="M4 15v-3a8 8 0 0 1 16 0v3M4 14h3.500v6H5.500A1.500 1.500 0 0 1 4 18.500zM20 14h-3.500v6h2a1.500 1.500 0 0 0 1.500-1.500z"/>',
  screen: '<path d="M3 4h18v12H3zM8 21h8M12 16v5"/>', mic: '<path d="M12 2.500a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0v-6a3 3 0 0 0-3-3zM5.500 11a6.500 6.500 0 0 0 13 0M12 17.500V22"/>', jack: '<path d="M9 2h6v7H9zM7.500 9h9v7h-9zM12 16v6"/>',
};
const icon = k => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${ICON[k]}</svg>`;
const kindOf = (d, input) => { const t = `${d.sys || d.name} ${d.driver}`.toLowerCase(); return input ? (/line|aux|mix|digital|spdif|jack/.test(t) ? 'jack' : 'mic') : /head|casque|[ée]cout|airpod|buds/.test(t) ? 'phones' : /nvidia|amd high|display|monitor|hdmi|[ée]cran|intel\(r\) d/.test(t) ? 'screen' : 'speaker'; };
function item(d, input, here, st, tone) {
  return `<button class="dev" data-guid="${esc(d.guid)}" aria-current="${here}">${icon(kindOf(d, input))}<span class="txt"><b>${esc(d.name)}</b><span title="${esc(d.driver)}">${esc(d.driver)}</span>${st ? `<span class="state ${tone}">${esc(st)}</span>` : ''}</span>${d.isDefault ? '<span class="tag" title="Windows default device">Default</span>' : ''}${here ? `<div class="level" ${input ? 'id="miclevel" title="Microphone level"' : 'title="Output level"'}><i></i></div>` : ''}</button>`;
}
function drawRail() {
  $('#places').innerHTML = [['mix', 'mixer', 'Mixer'], ['devices', 'devices', 'Devices'], ['scenes', 'scenes', 'Scenes'], ['settings', 'settings', 'Settings']].map(([p, i, n]) => `<button data-page="${p}" aria-current="${S.page === p}">${icon(i)}${n}</button>`).join('');
  const v = vis(S.devs);
  $('#devices').innerHTML = v.map(d => {
    const p = S.prof[d.guid];
    const st = !S.status?.installed ? ['', ''] : !d.attached ? ['Setup required', 'warn'] : d.enhancementsOff ? ['Audio enhancements disabled', 'warn'] : !p ? ['Not configured', 'idle'] : !p.on ? ['EQ off', 'idle'] : [presetName(p), 'good'];
    return item(d, false, S.page === 'out' && d.guid === S.cur, ...st);
  }).join('') || `<p class="none">${S.devs.length ? 'All output devices are hidden.' : 'No active output devices.'}</p>`;
  drawMicRail();
  $('#railnote').textContent = S.set.tray ? 'Passband continues to run in the notification area when closed.' : 'EQ and microphone effects remain active after exit. Routing stops.';
}
const presetName = p => (p.preset === null ? 'Custom' : (E.PRESETS.concat(S.mine).find(x => x.id === p.preset)?.name || 'Custom') + (Object.values(p.tone).some(Boolean) ? ', adjusted' : ''));

function drawHead() {
  const i = info(), d = dev();
  document.body.classList.toggle('mix', isMix());
  const tabs = { out: ['simple', 'expert', 'danger'], mic: ['simple', 'expert', 'plugins'], mix: ['volumes', 'routing', 'loudness'] }[S.page] || [];
  document.querySelectorAll('.modes button').forEach(b => { b.hidden = !tabs.includes(b.dataset.mode); });
  $('.modes').hidden = !tabs.length;
  if (isMix()) {
    const [t, u] = { mix: ['Mixer', S.mixTab === 'routing' ? 'Configure sources, destinations and levels' : S.mixTab === 'loudness' ? 'Compare your level with the targets used by streaming services and broadcasters' : 'Set application volumes and choose which sources are sent to your microphone'], devices: ['Devices', 'Enable, rename and organize audio devices'], scenes: ['Scenes', 'Save complete setups and switch between them'], settings: ['Settings', ''] }[S.page];
    $('#dname').textContent = t; $('#ddriver').textContent = u; document.body.classList.remove('off');
    document.querySelectorAll('.modes button').forEach(b => { const on = b.dataset.mode === S.mixTab; b.setAttribute('aria-selected', on); b.tabIndex = on ? 0 : -1; }); return;
  }
  $('#dname').textContent = i ? i.name : isMic() ? 'No microphone found' : 'No output device found';
  $('#ddriver').textContent = i ? `${i.driver}, ${i.sampleRate / 1000} kHz` : '';
  $('#on').checked = !!d?.on; $('#on').disabled = !d;
  $('#onlabel').textContent = (isMic() ? 'Effects ' : 'EQ ') + (d?.on ? 'on' : 'off');
  document.body.classList.toggle('off', !!d && !d.on);
  document.querySelectorAll('.modes button').forEach(b => { const s = b.dataset.mode === S.mode; b.setAttribute('aria-selected', s); b.tabIndex = s ? 0 : -1; });
}

let flashT = 0;
function flash(m) { S.notice = m; drawNotices(); clearTimeout(flashT); flashT = setTimeout(() => { S.notice = null; drawNotices(); }, 7000); }
function drawNotices() {
  const s = S.status, i = isMix() ? null : info(), out = [];
  const n = (html, acts = '') => out.push(`<div class="notice"><p>${html}</p>${acts}</div>`);
  if (S.trial) n(`<b>Keep this gain setting?</b> Peak gain is ${db(S.trial.top)}. The previous setting is restored automatically if you do not confirm.`,
    `<span class="count" role="timer">${S.trial.left}</span><button class="btn" data-act="back">Revert</button><button class="btn main" data-act="keep">Keep</button>`);
  else if (S.notice) n(esc(S.notice));
  if (S.engine) n(S.engine[0] === 'prepare' ? '<b>Verifying the audio engine.</b>' : S.engine[0] === 'download' ? `<b>Downloading the audio engine</b> ${S.engine[1] || 0}%` : '<b>Installing the audio engine.</b> Approve the Windows prompt, select your devices in the Device Selector window, then select OK.');
  else if (s && !s.installed) n(`<b>The audio engine is not installed.</b> ${S.engineErr ? esc(S.engineErr) : `Passband requires Equalizer APO, a free audio engine${s.bundled ? ', which is included' : ' (12 MB download)'}.`}`,
    `${S.engineErr ? '<button class="btn" data-act="download">Open website</button>' : ''}<button class="btn main" data-act="engine">${S.engineErr ? 'Try again' : 'Install audio engine'}</button>`);
  else if (s && i && !i.attached) n(`<b>${esc(i.name)} requires setup.</b> ${isMic() ? 'In Device Selector, select this microphone on the Capture devices tab. Restart the computer if prompted.' : 'Select this device in Device Selector and restart the computer if prompted. You can configure its EQ in the meantime.'}`,
    '<button class="btn main" data-act="selector">Open Device Selector</button>');
  else if (s && i?.enhancementsOff) n('<b>Audio enhancements are disabled for this device,</b> which prevents the EQ from working. Enable them in the device\u2019s properties in Windows sound settings.');
  if (isMic() && S.micStuck && i?.attached && dev()?.on) n('<b>Microphone processing is not active yet.</b> Restart the computer to load the effects.');
  const raw = S.inputs.find(d => d.guid === (isMic() ? S.mic : S.page === 'mix' ? fedMic() : null));
  if (raw?.rawSkips && !S.set.rawok && (S.mics[raw.guid]?.on || fedMic() === raw.guid)) n(`<b>Browsers may bypass ${esc(raw.name)}\u2019s effects.</b> Brave, Chrome, Edge and apps built on them can record this microphone without its effects or added audio.`,
    '<button class="btn" data-act="rawok">Dismiss</button><button class="btn main" data-act="rawfix">How to fix</button>');
  if (s?.problem) n(esc(s.problem));
  if (s?.others) n('<b>Another EQ configuration is active.</b> Existing Equalizer APO settings, such as those from Peace, are being applied in addition to Passband.',
    '<button class="btn main" data-act="mute">Disable other settings</button>');
  $('#notices').innerHTML = out.slice(0, 2).join('');
}
function drawFoot() {
  const d = dev(), g = $('#guardline'), s = $('#saved'); g.className = s.className = '';
  if (!d) { g.textContent = S.page === 'mix' && S.desk.src.some(x => x.to.slice(0, 3).some(Boolean)) ? 'Audio routed to another output has a latency of about 50 ms.' : ''; s.className = S.applyErr ? 'hot' : ''; s.textContent = S.applyErr || ''; return; }
  if (isMic()) return drawMicFoot(d, g, s);
  const r = E.resolve(d, S.armed, rate());
  const guard = S.armed ? d.dangerGuard : d.guard;
  g.className = !guard && r.over > 0.05 ? 'hot' : '';
  g.textContent = !d.on ? 'EQ is bypassed for this device.'
    : guard ? (r.cut > 0.05 ? `Clipping protection has reduced the level by ${r.cut.toFixed(1)} dB.` : 'Clipping protection is on. No reduction needed.')
      : r.over > 0.05 ? `Clipping possible: peaks may exceed full scale by ${r.over.toFixed(1)} dB.` : 'Clipping protection is off. Current settings do not clip.';
  s.className = S.applyErr ? 'hot' : '';
  s.textContent = S.applyErr || (!S.status?.installed ? 'Inactive: the audio engine is not installed' : !info()?.attached ? 'Saved. Active after device setup' : S.set.panic && !S.badKeys.includes('panic') ? `Applied. ${keyName(S.set.panic)} disables all EQ` : 'Applied');
}

/* Graph */
const G = { w: 800, h: 240, lo: -15, hi: 15, l: 44, r: 14, t: 14, b: 26 };
const X = f => G.l + Math.log10(f / 20) / 3 * (G.w - G.l - G.r);
const F = x => 20 * 1000 ** Math.max(0, Math.min(1, (x - G.l) / (G.w - G.l - G.r)));
const Y = g => G.t + (G.hi - g) / (G.hi - G.lo) * (G.h - G.t - G.b);
const Ginv = y => G.hi - (y - G.t) / (G.h - G.t - G.b) * (G.hi - G.lo);
const clampY = y => Math.max(G.t - 4, Math.min(G.h - G.b + 4, y));
const path = (c, o = 0) => c.map((v, i) => `${i ? 'L' : 'M'}${X(E.FREQS[i]).toFixed(1)} ${clampY(Y(v + o)).toFixed(1)}`).join('');

function drawGraph() {
  const el = $('#graph'), d = dev();
  if (!isMic()) $('#meters').hidden = true;
  el.hidden = isMix() || S.mode === 'plugins';
  if (!d || el.hidden) { el.innerHTML = ''; return; }
  const box = el.getBoundingClientRect(); G.w = box.width || 800; G.h = box.height || 240;
  const r = E.resolve(isMic() ? micShape(d) : d, S.armed, rate());
  const loud = Math.max(...r.L, ...r.R), off = S.armed ? r.pre : 0;
  if (S.armed) { if (!drag) { G.hi = Math.max(36, Math.ceil((Math.max(loud, loud + off) + 6) / 12) * 12); G.lo = -36; } }
  else { const m = S.mode === 'simple' ? 15 : 18; if (!drag) { G.hi = Math.max(m, Math.ceil((loud + 2) / 6) * 6); G.lo = -G.hi; } }
  const step = (G.hi - G.lo) > 48 ? 12 : 6;
  let s = '';
  if (S.armed) s += `<rect class="clip" x="${G.l}" y="${G.t}" width="${G.w - G.l - G.r}" height="${Y(0) - G.t}"/>`;
  for (let g = Math.ceil(G.lo / step) * step; g <= G.hi; g += step) s += `<path class="${g ? 'grid' : 'zero'}" d="M${G.l} ${Y(g)}H${G.w - G.r}"/><text x="${G.l - 8}" y="${Y(g) + 4}" text-anchor="end">${g > 0 ? '+' : g < 0 ? '\u2212' : ''}${Math.abs(g)}</text>`;
  const ticks = [50, 100, 200, 500, 1000, 2000, 5000, 10000];
  for (const f of ticks) s += `<path class="grid" d="M${X(f)} ${G.t}V${G.h - G.b}"/>`;
  if (S.mode === 'simple') for (const [f, t] of [[36, 'Sub-bass'], [130, 'Bass'], [500, 'Low mids'], [1900, 'Mids'], [5600, 'Presence'], [14000, 'Treble']]) s += `<text x="${X(f)}" y="${G.h - 8}" text-anchor="middle">${t}</text>`;
  else for (const f of ticks) s += `<text x="${X(f)}" y="${G.h - 8}" text-anchor="middle">${f < 1000 ? f : f / 1000 + 'k'}</text>`;
  const zero = Y(0);
  s += `<path class="fill" d="${path(r.L, off)}L${X(20000)} ${zero}L${X(20)} ${zero}Z"/>`;
  const split = r.filters.some(x => x.ch !== 'both');
  if (S.armed) s += `<path class="line raw" d="${path(r.L)}"/>`;
  s += `<path class="line" d="${path(r.L, off)}"/>`;
  if (split) s += `<path class="line r" d="${path(r.R, off)}"/><text class="key" x="${G.w - G.r - 8}" y="${G.t + (S.armed ? 36 : 18)}" text-anchor="end">Solid: left. Dashed: right</text>`;
  if (S.armed) s += `<text class="cliptext" x="${G.w - G.r - 8}" y="${G.t + 18}" text-anchor="end">Full-scale audio clips in this region</text>`;
  if (S.mode !== 'simple') d.bands.forEach((b, i) => {
    const y = Math.max(G.t + 2, Math.min(G.h - G.b - 2, Y(E.hasGain(b.t) ? b.g : 0)));
    s += `<g class="node ${i === S.sel ? 'sel' : ''} ${b.on ? '' : 'offb'}" data-i="${i}" tabindex="0" role="slider" aria-label="Band ${i + 1}" aria-valuenow="${b.g.toFixed(1)}" aria-valuetext="${Math.round(b.f)} hertz, ${db(b.g)}" transform="translate(${X(b.f).toFixed(1)} ${y.toFixed(1)})"><circle r="11" fill="${cap(i)}"/><text y="4">${i + 1}</text></g>`;
  });
  const had = document.activeElement?.closest?.('.node')?.dataset.i;
  el.innerHTML = `<svg viewBox="0 0 ${G.w} ${G.h}" aria-label="Frequency response">${s}</svg>${S.mode !== 'simple' && !d.bands.length ? '<p class="hint">Double-click the graph to add a band</p>' : ''}`;
  if (had != null) el.querySelector(`.node[data-i="${had}"]`)?.focus();
}

let drag = null;
const at = e => { const b = $('#graph').getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; };
const lim = () => (S.armed ? E.LIMIT.danger : E.LIMIT.normal);
const cl = (v, a, b) => Math.max(a, Math.min(b, v));
function touched(d) { d.preset = null; }
$('#graph').addEventListener('pointerdown', e => {
  const n = e.target.closest('.node'); if (!n) return;
  const i = +n.dataset.i, b = dev().bands[i], [x, y] = at(e);
  select(i); $('#graph').setPointerCapture(e.pointerId); lastEdit = 0;
  drag = { i, dx: X(b.f) - x, dy: Y(E.hasGain(b.t) ? b.g : 0) - y };
});
$('#graph').addEventListener('pointermove', e => {
  if (!drag) return;
  const [x, y] = at(e);
  edit(d => { const b = d.bands[drag.i]; b.f = F(x + drag.dx); if (E.hasGain(b.t)) b.g = cl(Ginv(y + drag.dy), -lim(), lim()); touched(d); });
  lastEdit = Date.now(); refresh();
});
for (const ev of ['pointerup', 'pointercancel']) $('#graph').addEventListener(ev, () => { if (drag) { drag = null; drawGraph(); drawRail(); } });
$('#graph').addEventListener('dblclick', e => {
  if (S.mode === 'simple' || (S.mode === 'danger' && !S.armed) || e.target.closest('.node')) return;
  const [x, y] = at(e); addBand(F(x), cl(Ginv(y), -lim(), lim()));
});
$('#graph').addEventListener('wheel', e => {
  const n = e.target.closest('.node'); if (!n) return; e.preventDefault();
  edit(d => { const b = d.bands[+n.dataset.i]; b.q = cl(b.q * (e.deltaY < 0 ? 1.12 : 1 / 1.12), 0.1, 20); touched(d); }); refresh();
}, { passive: false });
$('#graph').addEventListener('keydown', e => {
  const n = e.target.closest('.node'); if (!n) return;
  const i = +n.dataset.i, big = e.shiftKey ? 4 : 1;
  if (e.key === 'Delete') { e.preventDefault(); return delBand(i); }
  const m = { ArrowUp: [0, .5], ArrowDown: [0, -.5], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[e.key]; if (!m) return;
  e.preventDefault(); select(i);
  edit(d => { const b = d.bands[i]; b.f = cl(b.f * 1.02 ** (m[0] * big), 20, 20000); if (E.hasGain(b.t)) b.g = cl(b.g + m[1] * big, -lim(), lim()); touched(d); }); refresh();
});
function select(i) { S.sel = i; document.querySelectorAll('.band[data-i]').forEach(r => r.classList.toggle('sel', +r.dataset.i === i)); drawGraph(); $(`.band[data-i="${i}"]`)?.scrollIntoView({ block: 'nearest' }); }
const SPOTS = [1000, 100, 4000, 250, 8000, 500, 2000, 60, 12000, 160];
const spot = () => SPOTS.find(f => !dev().bands.some(b => Math.abs(Math.log2(b.f / f)) < 0.2)) || 1000;
function addBand(f = spot(), g = 0) {
  const most = isMic() ? M.MAX_BANDS : 40;
  if (dev().bands.length >= most) return flash(`${most} bands is the maximum.`);
  edit(d => { d.bands.push(E.cleanBand({ f, g, q: 1 })); touched(d); }, { step: true });
  S.sel = dev().bands.length - 1; drawPanel(); refresh(); drawRail();
}
function delBand(i) { edit(d => { d.bands.splice(i, 1); touched(d); }, { step: true }); S.sel = -1; drawPanel(); refresh(); drawRail(); }

/* Panels */
const spark = (() => { const c = {}; return p => (c[p.id] ||= (() => {
  const v = E.curve(p.bands.filter(b => b.on)), pts = v.filter((_, i) => i % 9 === 0);
  return `<svg viewBox="0 0 46 18" aria-hidden="true"><path d="${pts.map((y, i) => `${i ? 'L' : 'M'}${(i / (pts.length - 1) * 46).toFixed(1)} ${cl(9 - y * 1.05, 1, 17).toFixed(1)}`).join('')}"/></svg>`;
})()); })();

function bandTable(d) {
  if (!d.bands.length) return '<p class="empty">No bands. Add a band, choose a preset in Simple mode, or import a headphone correction profile.</p>';
  return `<div class="band th"><span></span><span>Type</span><span>Hz</span><span>Gain</span><span>dB</span><span>Q</span><span>Channel</span><span></span></div>` + d.bands.map((b, i) => `
    <div class="band ${i === S.sel ? 'sel' : ''} ${b.on ? '' : 'offb'}" data-i="${i}" style="--cap:${cap(i)}">
      <button class="cap" data-act="toggle" aria-pressed="${b.on}" title="${b.on ? 'Disable band' : 'Enable band'}">${i + 1}</button>
      <select data-k="t" aria-label="Filter type">${E.TYPES.map(([k, n]) => `<option value="${k}" ${k === b.t ? 'selected' : ''}>${n}</option>`).join('')}</select>
      <input class="num" data-k="f" aria-label="Frequency in hertz">
      <span class="h"><input type="range" data-k="gs" min="${-lim()}" max="${lim()}" step="0.1" aria-label="Gain" ${E.hasGain(b.t) ? '' : 'disabled'}></span>
      <input class="num" data-k="g" aria-label="Gain in decibels" ${E.hasGain(b.t) ? '' : 'disabled'}>
      <input class="num" data-k="q" aria-label="Q, higher is narrower">
      <select data-k="ch" aria-label="Channel">${[['both', 'Both'], ['L', 'Left'], ['R', 'Right']].map(([k, n]) => `<option value="${k}" ${k === b.ch ? 'selected' : ''}>${n}</option>`).join('')}</select>
      <button class="x" data-act="del" aria-label="Delete band ${i + 1}">\u00d7</button>
    </div>`).join('');
}
const bandHead = `<div class="colhead"><h2>${'Bands'}</h2><span><button class="btn" data-act="import">Import</button> <button class="btn" data-act="export">Export</button> <button class="btn main" data-act="add">Add band</button></span></div>`;
const row = (k, label, min, max, st) => `<label class="row h"><span>${label}</span><input type="range" data-d="${k}" min="${min}" max="${max}" step="${st}"><output data-o="${k}"></output></label>`;
const evenPick = d => `<label class="evenp" title="Automatically reduces the level difference between quiet and loud audio">Volume normalization<select data-even aria-label="Volume normalization" ${E.canEven(info()?.channels || 2) ? '' : 'disabled title="Available for mono and stereo devices only"'}>${['Off', 'Moderate', 'Strong'].map((n, i) => `<option value="${i}" ${d.even === i ? 'selected' : ''}>${n}</option>`).join('')}</select></label>`;
const sw = (k, label, title = '') => `<label class="switch" title="${title}"><input type="checkbox" data-c="${k}"><span class="track"></span>${label}</label>`;

function drawPanel() {
  const p = $('#panel'), d = dev();
  if (isMix()) return ({ mix: { routing: drawDesk, loudness: drawLoud }[S.mixTab] || drawEasy, scenes: drawScenes, devices: drawDevices, settings: drawSettings })[S.page]();
  if (!d) { p.innerHTML = ''; return; }
  if (isMic()) { drawMicPanel(p, d); return syncPanel(); }
  if (S.mode === 'simple') {
    const tile = x => `<button class="preset" data-preset="${x.id}"><b>${esc(x.name)}</b><small>${esc(x.hint || 'Custom preset')}</small>${spark(x)}</button>`;
    p.innerHTML = `<div class="simple"><div class="col"><div class="colhead"><h2>Presets</h2><button class="btn" data-act="savepreset">Save as preset</button></div>
      <div class="presets">${E.PRESETS.map(tile).join('')}${S.mine.map(x => `<div class="pwrap">${tile(x)}<button class="del" data-del="${x.id}" aria-label="Delete ${esc(x.name)}">Delete</button></div>`).join('')}</div></div>
      <div class="col"><div class="colhead"><h2>Tone</h2>${evenPick(d)}<button class="btn" data-act="zerotone">Reset</button></div>
      <div class="faders">${E.TONES.map((t, i) => `<label class="fader" style="--cap:${['#b8442a', '#c98a1b', '#2e6f8e', '#3f7f5f', '#5b6770'][i]}"><output data-o="${t.id}"></output><input type="range" data-tone="${t.id}" min="-10" max="10" step="0.5" aria-label="${t.label}"><span><b>${t.label}</b><small style="display:block">${t.hint}</small></span></label>`).join('')}</div></div></div>`;
  } else if (S.mode === 'expert') {
    const tone = Object.values(d.tone).some(Boolean);
    p.innerHTML = `<div class="expert"><div class="col">${bandHead}
      ${tone ? '<div class="notice"><p>Tone controls from Simple mode are also applied.</p><button class="btn" data-act="merge">Convert to bands</button></div>' : ''}
      <div class="scroll">${bandTable(d)}</div></div>
      <div class="col"><div class="colhead"><h2>Output</h2><button class="btn" data-act="copyto" ${vis(S.devs).length < 2 ? 'disabled' : ''}>Copy to device</button></div><div class="scroll">
      ${row('pre', 'Preamp', -30, 6, 0.5)}${row('bal', 'Balance', -100, 100, 1)}${row('width', 'Stereo width', 0, 200, 5)}
      <div class="row"><span>Delay (ms)</span><span class="pair"><input class="num" data-n="delayL" aria-label="Left delay in milliseconds"><input class="num" data-n="delayR" aria-label="Right delay in milliseconds"></span></div>
      <div class="row2">${evenPick(d)}</div><div class="row2">${sw('mono', 'Mono')}${sw('swap', 'Swap channels')}</div><div class="row2">${sw('guard', 'Clipping protection', 'Reduces the preamp level so that boosts do not clip')}</div></div></div></div>`;
  } else if (!S.armed) {
    p.innerHTML = `<div class="arm"><div><h2>Risk of hearing and speaker damage</h2>
      <p>Danger zone enables up to +30 dB of gain, +24 dB of sub-bass and \u00b130 dB per band, with clipping protection off by default. Small speakers can be permanently damaged well below the maximum.</p>
      <p>Remove your headphones and lower the volume before arming.</p>
      <p>Applies to ${esc(info()?.name || 'this device')} only. Large increases require confirmation. Changing mode, changing device or closing Passband disarms it.</p></div>
      <button id="armbtn">Hold to arm<small>Release to cancel</small></button></div>`;
  } else {
    p.innerHTML = `<div class="danger"><div class="col"><div class="scroll">
      <label class="big"><span class="top"><b>Gain</b><output data-o="amp"></output></span><input type="range" data-d="amp" min="0" max="30" step="0.5" aria-label="Gain"><p id="ampsay"></p></label>
      <label class="big sub"><span class="top"><b>Sub-bass</b><output data-o="sub"></output></span><input type="range" data-d="sub" min="0" max="24" step="0.5" aria-label="Sub-bass"></label>
      <div class="row2">${sw('dangerGuard', 'Clipping protection', 'Offsets most of the added gain')}</div>
      <div class="row2">${d.last ? `<button class="btn" data-act="restore">Restore previous (${db(d.last.amp, 0)} gain, ${db(d.last.sub, 0)} sub-bass)</button>` : ''}<button class="btn main" data-act="disarm">Disarm</button></div></div></div>
      <div class="col">${bandHead}<div class="scroll">${bandTable(d)}</div></div></div>`;
  }
  syncPanel();
}
const setv = (el, v) => { if (el && el !== document.activeElement) el.value = v; };
function syncPanel() {
  const d = dev(), P = $('#panel'); if (!d) return;
  if (isMic()) syncMic(P, d);
  P.querySelectorAll('[data-preset]').forEach(b => b.setAttribute('aria-pressed', b.dataset.preset === d.preset));
  if (!isMic()) P.querySelectorAll('[data-tone]').forEach(i => { i.value = d.tone[i.dataset.tone]; P.querySelector(`[data-o=${i.dataset.tone}]`).textContent = db(d.tone[i.dataset.tone]); });
  const say = isMic() ? MSAY : { pre: v => db(v), width: v => (v === 100 ? 'Normal' : v === 0 ? 'Mono' : v + '%'), bal: v => (v ? `${v < 0 ? 'L' : 'R'} ${Math.abs(v)}` : 'Center'), amp: v => db(v), sub: v => db(v) };
  P.querySelectorAll('[data-d]').forEach(i => { const k = i.dataset.d; i.value = d[k]; P.querySelector(`[data-o=${k}]`).textContent = (say[k] || db)(d[k]); i.style.setProperty('--p', `${(d[k] - i.min) / (i.max - i.min) * 100}%`); });
  P.querySelectorAll('[data-c]').forEach(i => { i.checked = d[i.dataset.c]; });
  P.querySelectorAll('[data-n]').forEach(i => setv(i, d[i.dataset.n]));
  P.querySelectorAll('.band[data-i]').forEach(r => {
    const b = d.bands[+r.dataset.i]; if (!b) return;
    setv(r.querySelector('[data-k=f]'), b.f < 1000 ? Math.round(b.f * 10) / 10 : Math.round(b.f)); setv(r.querySelector('[data-k=g]'), b.g.toFixed(1)); setv(r.querySelector('[data-k=q]'), b.q.toFixed(2)); r.querySelector('[data-k=gs]').value = b.g;
  });
  const a = $('#ampsay'); if (a) a.textContent = !d.amp ? 'No additional gain.' : `About ${(2 ** (d.amp / 10)).toFixed(1)} times the perceived loudness, and ${Math.round(10 ** (d.amp / 10))} times the speaker power, until clipping occurs.`;
}
function drawAll() { drawRail(); drawHead(); drawNotices(); drawGraph(); drawPanel(); refreshSoon(); if (isMix()) drawFoot(); }
function refreshSoon() { requestAnimationFrame(refresh); }

/* Panel events */
$('#panel').addEventListener('input', e => {
  const i = e.target, v = parseFloat(String(i.value).replace(',', '.'));
  const bandRow = i.closest('.band[data-i]');
  if (i.dataset.tone) edit(d => { if (isMic()) return M.KNOBS.find(k => k.id === i.dataset.tone).set(d, v); d.tone[i.dataset.tone] = Math.abs(v) < 0.6 ? 0 : v; });
  else if (i.dataset.d) edit(d => { const k = i.dataset.d; if (isMic()) d.preset = null; d[k] = k === 'bal' && Math.abs(v) < 4 ? 0 : v; });
  else if (i.dataset.k === 'gs' && bandRow) edit(d => { d.bands[+bandRow.dataset.i].g = v; touched(d); });
  else return;
  refresh();
});
$('#panel').addEventListener('change', e => {
  const i = e.target, v = parseFloat(String(i.value).replace(',', '.')), r = i.closest('.band[data-i]');
  if ('even' in i.dataset) { edit(d => { d.even = +i.value; }, { step: true }); i.blur(); }
  else if (i.dataset.c) edit(d => { d[i.dataset.c] = i.checked; if (isMic() && i.dataset.c !== 'auto') d.preset = null; }, { step: true });
  else if (i.dataset.n) { edit(d => { d[i.dataset.n] = Number.isFinite(v) ? cl(v, 0, 100) : 0; }, { step: true }); i.value = dev()[i.dataset.n]; }
  else if (r && i.dataset.k && i.dataset.k !== 'gs') {
    const k = i.dataset.k;
    edit(d => {
      const b = d.bands[+r.dataset.i]; touched(d);
      if (k === 't' || k === 'ch') b[k] = i.value;
      else if (Number.isFinite(v)) b[k] = k === 'f' ? cl(v, 20, 20000) : k === 'g' ? cl(v, -lim(), lim()) : cl(v, 0.1, 20);
    }, { step: true });
    if (k === 't') drawPanel(); else i.blur();
  } else if (!i.dataset.tone && !i.dataset.d && i.dataset.k !== 'gs') return;
  refresh(); drawRail();
});
$('#panel').addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.matches('.num')) e.target.blur(); });
$('#panel').addEventListener('focusin', e => { const r = e.target.closest('.band[data-i]'); if (r && +r.dataset.i !== S.sel) select(+r.dataset.i); });
$('#panel').addEventListener('click', e => {
  const p = e.target.closest('[data-preset]'), del = e.target.closest('[data-del]'), a = e.target.closest('[data-act]');
  if (del) { S.mine = S.mine.filter(x => x.id !== del.dataset.del); if (dev().preset === del.dataset.del) dev().preset = null; drawPanel(); drawRail(); return queue(); }
  if (p && isMic()) { edit(d => { Object.assign(d, M.preset(p.dataset.preset)); d.preset = p.dataset.preset; }, { step: true }); if (!dev().on) micOn(true); refresh(); drawRail(); return; }
  if (p) {
    const x = E.PRESETS.concat(S.mine).find(q => q.id === p.dataset.preset);
    edit(d => { d.preset = x.id; d.bands = clone(x.bands); for (const k in d.tone) d.tone[k] = 0; }, { step: true });
    refresh(); drawRail(); return;
  }
  if (!a) return;
  if (MICACTS[a.dataset.act]) return MICACTS[a.dataset.act](a);
  const r = a.closest('.band[data-i]'), i = r && +r.dataset.i;
  ({
    toggle: () => { edit(d => { d.bands[i].on = !d.bands[i].on; touched(d); }, { step: true }); drawPanel(); refresh(); },
    del: () => delBand(i), add: () => addBand(), import: importDlg, export: exportDlg, savepreset: saveDlg, copyto: copyDlg, disarm: () => disarm(),
    zerotone: () => { edit(d => { for (const k in d.tone) d.tone[k] = 0; }, { step: true }); refresh(); drawRail(); },
    merge: () => { edit(mergeTone, { step: true }); drawPanel(); refresh(); drawRail(); },
    restore: () => { edit(d => { const l = d.last; d.amp = l.amp; d.sub = l.sub; d.bands = clone(l.bands); touched(d); }, { step: true }); drawPanel(); refresh(); },
  })[a.dataset.act]?.();
});
function mergeTone(d) { for (const t of E.TONES) if (d.tone[t.id]) { d.bands.push(E.cleanBand({ t: t.t, f: t.f, g: d.tone[t.id], q: t.q })); d.tone[t.id] = 0; } touched(d); }

/* Microphones */
const MSAY = { nr: v => `${v}%`, deessA: v => `${v}%`, compR: v => `${v.toFixed(1)}:1`, compA: v => `${v} ms`, compRel: v => `${v} ms`, lowcut: v => (v ? `${v} Hz` : 'Off'), gateR: v => (v ? db(-v, 0) : 'None'), gateT: v => db(v, 0), compT: v => db(v, 0) };
const micShape = d => ({ ...E.newDevice(), guard: false, bands: d.lowcut > 10 ? d.bands.concat([{ on: true, t: 'HPQ', f: d.lowcut, g: 0, q: 0.5412, ch: 'both' }, { on: true, t: 'HPQ', f: d.lowcut, g: 0, q: 1.3066, ch: 'both' }]) : d.bands });
const nowDev = () => ({ out: S.devs.find(d => d.isDefault)?.guid, in: S.inputs.find(d => d.isDefault)?.guid });
const routes = () => R.allowed(S.desk, nowDev());
const fedMic = () => (routes().some(r => r[R.MIC] === 'on') ? S.desk.mic.id : null);
function takeSlot(g) {
  const m = (S.mics[g] ||= M.newMic());
  if (m.slot !== null && !Object.entries(S.mics).some(([k, x]) => k !== g && x.slot === m.slot)) return true;
  const busy = Object.entries(S.mics).filter(([k, x]) => k !== g && (x.on || k === fedMic())).map(([, x]) => x.slot);
  const free = [0, 1, 2, 3].find(i => !busy.includes(i));
  if (free === undefined) { flash('A maximum of four microphones can be processed. Disable one first.'); return false; }
  for (const k in S.mics) if (k !== g && S.mics[k].slot === free) S.mics[k].slot = null;
  m.slot = free; return true;
}
/* Settings go straight to the running plugin. Only structure changes rewrite the engine's config. */
function pushMics() {
  const ok = routes(), fed = fedMic(), feed = R.sends(S.desk, R.MIC, ok);
  S.desk.bus.forEach((b, i) => { if (b.id) call('bus_params', { bus: i, values: R.busParams(R.sends(S.desk, i, ok)) }).catch(() => {}); });
  if (!S.dll) return;
  for (const g in S.mics) { const m = S.mics[g]; if (m.slot !== null) call('mic_params', { slot: m.slot, values: M.params(m, { feed: fed === g ? feed : null, bypass: S.tuning && g === S.mic }) }).catch(() => {}); }
}
async function micConfig() {
  const fed = fedMic(), use = Object.keys(S.mics).filter(g => (S.mics[g].on || g === fed) && S.mics[g].slot !== null);
  if (!use.length) return '';
  S.dll ||= await call('mic_prepare'); pushMics();
  return '\r\n' + use.map(g => M.micText(g, S.mics[g], S.dll, { channels: S.inputs.find(d => d.guid === g)?.channels || 2, fed: g === fed, plain: S.tuning && g === S.mic })).join('\r\n') + '\r\nDevice: all\r\nChannel: all\r\n';
}
function micOn(on) {
  if (on && !takeSlot(S.mic)) { drawHead(); return; }
  edit(d => { d.on = on; }, { step: true }); drawHead(); drawRail(); watchMic(); refresh(); send();
}
const watchMic = () => { const m = S.mics[S.mic]; S.watching = S.mic; call('mic_watch', { guid: S.mic, slot: m?.slot ?? null }).catch(() => {}); };
function leaveMic() { S.notice = null; S.monitor = false; if (S.watching) { S.watching = null; call('mic_watch', { guid: '', slot: null }); } clearInterval(S.mixT); S.micStuck = false; }
function pickMic(g) {
  if (isMic() && g === S.mic && S.watching) return;
  if (S.armed) disarm(false);
  leaveMic(); S.page = 'mic'; S.mic = g; S.muted = false; checkMute(); S.mics[g] ||= M.newMic(); S.sel = -1; S.mm = []; S.beat = -1; S.beatAt = Date.now();
  if (S.mode === 'danger') S.mode = 'expert';
  watchMic(); plate(); drawAll(); drawMonitor();
}
function drawMicRail() {
  $('#mics').innerHTML = vis(S.inputs).map(d => {
    const m = S.mics[d.guid], fed = fedMic() === d.guid;
    const st = !S.status?.installed ? ['', ''] : !d.attached ? ['Setup required', 'warn'] : d.enhancementsOff ? ['Audio enhancements disabled', 'warn'] : [(m?.on ? M.PRESETS.find(p => p.id === m.preset)?.name || (m.preset === 'tuned' ? 'Calibrated' : 'Custom') : fed ? 'Effects off' : 'Not configured') + (fed ? ', mix on' : ''), m?.on || fed ? 'good' : 'idle'];
    return item(d, true, isMic() && d.guid === S.mic, ...st);
  }).join('') || `<p class="none">${S.inputs.length ? 'All input devices are hidden.' : 'No input devices connected.'}</p>`;
}
/* Live monitoring: the mic, after its effects, on the output you are using. */
const MONSAY = { loop: 'Live monitoring is not available while system audio is sent to this microphone, because it would create a feedback loop. Remove it from the microphone mix first.', twice: 'The Mixer is already playing this microphone on this output.' };
function drawMonitor() {
  const b = $('#monbtn'), t = S.monitor ? 'Stop listening' : 'Listen live'; if (b.textContent !== t) b.textContent = t;
  b.setAttribute('aria-pressed', !!S.monitor); b.classList.toggle('main', !!S.monitor); $('#monsay').textContent = S.monitor ? 'Use headphones' : '';
}
async function monitor(on) {
  if (on) { const no = R.monitorBlock(S.desk, routes(), S.mic, nowDev()); if (no) return flash(MONSAY[no]); }
  const g = S.mic; if (on) watchMic(); S.monitor = on; drawMonitor();
  try { await call('mic_monitor', { on }); } catch (e) { if (g === S.mic) { S.monitor = false; drawMonitor(); } flash(String(e)); }
}
async function checkMonitor() {
  if (!S.monitor) return; const st = await call('mic_monitoring'), no = R.monitorBlock(S.desk, routes(), S.mic, nowDev()); if (!S.monitor) return;
  if (st !== 'on' || no) { monitor(false); flash(no ? MONSAY[no] : st === 'howl' ? 'Live monitoring stopped because feedback was detected. Use headphones, or lower the speaker volume.' : st || 'Live monitoring stopped.'); }
}
setInterval(() => checkMonitor().catch(() => {}), 500);
const checkMute = async () => { const g = S.mic; if (!isMic() || document.hidden) return; try { const m = await call('mic_muted', { guid: g }); if (g === S.mic) { S.muted = m === true; drawMicLive(); } } catch { /* keep the last answer */ } };
setInterval(checkMute, 1000);
const meterX = v => (v <= 0.001 ? 0 : cl(1 + 20 * Math.log10(v) / 60, 0, 1));
function drawMicLive() {
  if (!isMic()) return;
  const m = S.mm, d = dev(), l = $('#miclevel');
  if (m[6] !== S.beat) { S.beat = m[6]; S.beatAt = Date.now(); }
  const stuck = Date.now() - S.beatAt > 6000; if (stuck !== !!S.micStuck) { S.micStuck = stuck; drawNotices(); }
  const fed = fedMic() === S.mic, v = M.levels(m, { live: !stuck && (d.on || fed), muted: S.muted }), fill = (e, x) => { e.style.transform = `scaleX(${meterX(x)})`; };
  if (l) { fill(l.firstElementChild, v.voice); l.classList.toggle('full', !S.muted && m[0] >= 0.99); }
  $('#meters').hidden = false; $('#mvoice').hidden = !(d.on || fed); $('#madded').hidden = !fed; fill($('#mvoice u'), v.voice); fill($('#madded u'), v.added);
  const mt = S.muted ? 'Muted in Windows' : ''; if ($('#mmuted').textContent !== mt) $('#mmuted').textContent = mt;
  const set = (id, t) => { const e = $(id); if (e && e.textContent !== t) e.textContent = t; }, on = d.on && !stuck;
  set('#lgate', on && d.gate ? (m[2] > 0.5 ? 'Open' : 'Closed') : ''); set('#lcomp', on && d.comp && m[3] > 0.3 ? `\u2212${m[3].toFixed(0)} dB` : ''); set('#less', on && d.deess && m[4] < -0.5 ? `\u2212${(-m[4]).toFixed(0)} dB` : ''); set('#lin', on ? (m[0] >= 0.99 ? 'Clipping' : db(20 * Math.log10(m[0] + 1e-6), 0)) : '');
}
function drawMicFoot(d, g, s) {
  const i = info(); g.className = S.applyErr ? 'hot' : '';
  g.textContent = !d.on ? 'Effects are off. Select a preset or turn on effects.' : d.nr ? `Noise suppression adds about ${i?.sampleRate === 48000 ? 31 : 11} ms of latency.${i?.sampleRate === 48000 ? '' : ' Set the device to 48 kHz in Windows for full noise suppression.'}` : 'No added latency.';
  s.className = S.applyErr ? 'hot' : ''; s.textContent = S.applyErr || (!S.status?.installed ? 'Inactive: the audio engine is not installed' : !i?.attached ? 'Saved. Active after device setup' : d.on ? 'Applied to all applications using this microphone' : '');
}
const mrow = (k, label, st = 1) => { const R = { gain: [-24, 36], lowcut: [0, 300], nr: [0, 100], gateT: [-80, -10], gateR: [0, 60], deessA: [0, 100], compT: [-50, 0], compR: [1, 12], compA: [1, 60], compRel: [20, 600], out: [-24, 24], ceil: [-12, -0.5] }[k]; return row(k, label, ...R, st); };
const rack = (k, name, live, body) => `<div class="rack"><div class="rackhead">${k ? sw(k, name) : `<b>${name}</b>`}<span class="live" id="${live}"></span></div>${body}</div>`;
const CHAIN = [['Noise suppression', d => d.nr > 0], ['Noise gate', d => d.gate], ['EQ', d => d.bands.length || d.lowcut > 10], ['De-esser', d => d.deess], ['Compressor', d => d.comp]];
function drawMicPanel(p, d) {
  if (S.mode === 'simple') {
    p.innerHTML = `<div class="simple micsimple"><div class="col"><div class="colhead"><h2>Presets</h2><span><button class="btn" data-act="hear">Test microphone</button> <button class="btn main" data-act="tune">Calibrate microphone</button></span></div>
      <div class="presets">${M.PRESETS.map(x => `<button class="preset" data-preset="${x.id}"><b>${x.name}</b><small>${x.hint}</small>${spark({ id: 'mic-' + x.id, bands: x.set.bands })}</button>`).join('')}</div></div>
      <div class="col"><div class="colhead"><h2>Voice</h2>${sw('auto', 'Volume normalization', 'Automatically keeps your voice at a consistent level')}</div><div class="faders">${M.KNOBS.map((k, i) => `<label class="fader" style="--cap:${['#5b6770', '#2e6f8e', '#3f7f5f', '#c98a1b', '#b8442a'][i]}"><output data-o="${k.id}"></output><input type="range" data-tone="${k.id}" min="${k.min}" max="${k.max}" step="${k.step}" aria-label="${k.label}"><span><b>${k.label}</b><small style="display:block">${k.hint}</small></span></label>`).join('')}</div></div></div>`;
  } else if (S.mode === 'expert') {
    p.innerHTML = `<div class="expert micexpert"><div class="col"><div class="colhead"><h2>EQ bands</h2><span><button class="btn" data-act="hear">Test microphone</button> <button class="btn" data-act="tune">Calibrate</button> <button class="btn main" data-act="add">Add band</button></span></div><div class="scroll nosides">${d.bands.length ? bandTable(d) : '<p class="empty">No bands. Double-click the graph to add one, or run calibration to generate them.</p>'}</div></div>
      <div class="col"><div class="colhead"><h2>Voice chain</h2></div><div class="scroll">
      ${rack('', 'Input', 'lin', mrow('gain', 'Gain', 0.5) + mrow('lowcut', 'Low cut', 5) + mrow('nr', 'Noise suppression'))}
      ${rack('gate', 'Noise gate', 'lgate', mrow('gateT', 'Threshold') + mrow('gateR', 'Reduction'))}
      ${rack('deess', 'De-esser', 'less', mrow('deessA', 'Amount'))}
      ${rack('comp', 'Compressor', 'lcomp', mrow('compT', 'Threshold') + mrow('compR', 'Ratio', 0.1) + mrow('compA', 'Attack') + mrow('compRel', 'Release', 5))}
      ${rack('', 'Output', 'lout', mrow('out', 'Gain', 0.5) + mrow('ceil', 'Ceiling', 0.5) + `<div class="row2">${sw('auto', 'Volume normalization', 'Automatically keeps your voice at a consistent level')}</div>`)}</div></div></div>`;
  } else {
    p.innerHTML = `<div class="plugins"><div class="col"><div class="colhead"><h2>Signal chain</h2></div><div class="scroll">
      <div class="fx own"><b>Built-in processing</b><span class="chips">${CHAIN.map(([n, f]) => `<span class="${f(d) ? 'lit' : ''}">${n}</span>`).join('')}</span><button class="btn" data-act="toexpert">Adjust</button></div>
      ${d.fx.map((x, i) => `<div class="fx" data-fx="${i}"><label class="switch"><input type="checkbox" data-fxon="${i}" ${x.on ? 'checked' : ''} aria-label="Use ${esc(x.name)}"><span class="track"></span></label><b title="${esc(x.path)}">${esc(x.name)}<small>${M.formatOf(x.path)}${x.delay >= 240 ? `, adds ${Math.round(x.delay / 48)} ms of latency` : ''}</small></b><span class="acts2"><button class="x" data-act="fxup" ${i ? '' : 'disabled'} aria-label="Move ${esc(x.name)} up">\u2191</button><button class="x" data-act="fxdown" ${i < d.fx.length - 1 ? '' : 'disabled'} aria-label="Move ${esc(x.name)} down">\u2193</button><button class="btn" data-act="fxedit" ${x.window && S.editing !== x.key ? '' : 'disabled'}>${S.editing === x.key ? 'Open' : 'Open window'}</button><button class="x" data-act="fxdel" aria-label="Remove ${esc(x.name)}">\u00d7</button></span></div>`).join('')}
      <div class="fx own"><b>Mixer input and limiter</b><span class="chips"><span class="lit">Fixed position</span></span><button class="btn" data-act="tomix">Open mixer</button></div></div></div>
      <div class="col"><div class="colhead"><h2>Add a plugin</h2><button class="btn main" data-act="fxpick" ${S.busy ? 'disabled' : ''}>${S.busy ? 'Verifying plugin' : 'Browse'}</button></div>${S.found?.length > 8 ? '<input class="num" id="fxq" placeholder="Search" aria-label="Search plugins" autocomplete="off">' : ''}<div class="scroll" id="fxlist">${!S.found ? '<p class="empty">Searching for plugins.</p>' : S.found.length ? foundList('') : '<p class="empty">No plugins found in the standard folders. Select Browse to choose a VST3, CLAP or 64-bit VST2 effect.</p>'}</div></div></div>`;
    if (!S.found) call('vst_scan').then(v => { S.found = v; if (S.mode === 'plugins') drawPanel(); });
  }
}
function syncMic(P, d) {
  if (S.mode === 'simple') for (const k of M.KNOBS) { const i = P.querySelector(`[data-tone=${k.id}]`); if (i) { i.value = k.get(d); P.querySelector(`[data-o=${k.id}]`).textContent = (k.say || (v => `${v}%`))(k.get(d)); } }
}
const foundList = q => S.found.filter(([n]) => n.toLowerCase().includes(q)).map(([n, f]) => `<button class="found" data-act="fxadd" data-path="${esc(f)}" title="${esc(f)}">${esc(n)}<small>${M.formatOf(f)}</small></button>`).join('') || '<p class="empty">No results.</p>';
$('#panel').addEventListener('input', e => { if (e.target.id === 'fxq') $('#fxlist').innerHTML = foundList(e.target.value.trim().toLowerCase()); });
const fxAt = a => +a.closest('[data-fx]').dataset.fx;
const fxDone = () => { drawPanel(); refresh(); send(); };
async function addFx(get) {
  const g = S.mic; S.busy = true; drawPanel();
  try {
    const got = await get();
    if (got?.choices?.length) { S.busy = false; drawPanel(); return chooseFx(got); } // one file with several plugins in it
    const p = M.cleanFx(got);
    if (p) { S.busy = false; if (S.mic === g && isMic()) { edit(d => { d.fx.push(p); }, { step: true }); if (!dev().on) micOn(true); fxDone(); flash(`${p.name} added. Open its editor to configure it.`); } }
  } catch (e) { flash(String(e)); }
  S.busy = false; if (isMic()) drawPanel();
}
function chooseFx(got) {
  open(`<h2>${esc(got.name)}</h2><p>This file contains ${got.choices.length} plugins. Select the one to add.</p><input class="num" id="pq" placeholder="Search" aria-label="Search" autocomplete="off"><div class="picker" id="plist"></div><div class="acts"><button type="button" class="btn" data-x="close">Cancel</button></div>`, { ok: () => { $('#plist button')?.click(); return false; } });
  const paint = () => { const q = $('#pq').value.trim().toLowerCase(); $('#plist').innerHTML = got.choices.filter(c => c[1].toLowerCase().includes(q)).map(([i, n]) => `<button type="button" class="found" data-v="${esc(i)}">${esc(n)}</button>`).join('') || '<p class="empty">No results.</p>'; };
  $('#pq').oninput = paint; paint(); $('#pq').focus();
  $('#plist').onclick = e => { const id = e.target.closest('[data-v]')?.dataset.v; if (id) { dlg.close(); addFx(() => call('vst_inspect', { path: got.path, id })); } };
}
function pluginChanged(tag, p) { const [g, key] = tag.split('|'), x = S.mics[g]?.fx.find(f => f.key === key), c = M.cleanFx(p); if (x && c) { x.chunk = c.chunk; x.params = c.params; clearTimeout(saveT); saveT = setTimeout(save, 400); send(); } }
const MICACTS = {
  tune: () => { monitor(false); tuneDlg(); }, hear: () => { monitor(false); hearDlg(); }, toexpert: () => setMode('expert'), tomix: () => { S.mixTab = 'volumes'; openPage('mix'); },
  fxpick: () => addFx(() => call('vst_pick')), fxadd: a => addFx(() => call('vst_inspect', { path: a.dataset.path })),
  fxdel: a => { edit(d => { d.fx.splice(fxAt(a), 1); }, { step: true }); fxDone(); },
  fxup: a => { edit(d => { const i = fxAt(a); [d.fx[i - 1], d.fx[i]] = [d.fx[i], d.fx[i - 1]]; }, { step: true }); fxDone(); },
  fxdown: a => { edit(d => { const i = fxAt(a); [d.fx[i + 1], d.fx[i]] = [d.fx[i], d.fx[i + 1]]; }, { step: true }); fxDone(); },
  fxedit: async a => {
    const x = dev().fx[fxAt(a)], tag = `${S.mic}|${x.key}`; S.editing = x.key; drawPanel();
    try { pluginChanged(tag, await call('vst_edit', { plugin: x, tag })); } catch (e) { flash(String(e)); }
    S.editing = null; if (isMic()) drawPanel();
  },
  mute: a => { const s = S.strips.find(q => q.kind === a.dataset.kind && q.id === a.dataset.id); if (s && s.kind === 'app' && P.groupOf(S.groups, s.id)) return muteMember(s.id); if (s) { s.mute = !s.mute; call('set_volume', { kind: s.kind, id: s.id, vol: null, mute: s.mute }); liveEasy(); } },
};
$('#panel').addEventListener('change', e => { const i = e.target.dataset.fxon; if (i !== undefined) { edit(d => { d.fx[i].on = e.target.checked; }, { step: true }); refresh(); send(); } });

/* Tuning. Recordings never leave the PC and are dropped afterwards. */
const wait = ms => new Promise(r => setTimeout(r, ms));
const READ = 'The quick show starts at eight, so please check your seats. Six small ships sailed past the shore while Jack mixed five big jugs of orange juice. I usually talk about this loud when I am with my friends.';
function bar(secs) { const i = $('#tbar i'); if (!i) return; i.style.transition = 'none'; i.style.transform = 'scaleX(0)'; i.offsetWidth; i.style.transition = `transform ${secs}s linear`; i.style.transform = 'scaleX(1)'; }
function tuneDlg() {
  const g = S.mic, before = clone(dev()); let dead = false;
  open(`<h2>Calibrate microphone</h2><p id="tsay">Calibration takes two recordings: 3 seconds of silence, then 11 seconds of speech at your normal distance and volume. Audio is analyzed on this computer and is not saved.</p><div id="tbar"><i></i></div><p id="tread" hidden>${READ}</p><div id="tnotes"></div><div class="acts"><button type="button" class="btn" data-x="close" id="tclose">Cancel</button><button type="button" class="btn main" data-x="go" id="tgo">Start</button></div>`, { go: () => { run(); return false; } });
  const raw = async on => { S.tuning = on; pushMics(); await send(); };
  dlg.addEventListener('close', () => { dead = true; if (S.tuning) raw(false); }, { once: true });
  async function run() {
    const go = $('#tgo'), say = t => { $('#tsay').textContent = t; }; go.hidden = true; $('#tnotes').innerHTML = '';
    try {
      watchMic(); await raw(true); await wait(700); if (dead) return;
      say('Remain silent. Measuring background noise.'); bar(3); await call('mic_record', { secs: 3, take: 0 }); if (dead) return;
      say('Read the following text aloud in your normal voice:'); $('#tread').hidden = false; await wait(900); bar(11); await call('mic_record', { secs: 11, take: 1 }); if (dead) return;
      $('#tread').hidden = true; say('Analyzing.');
      const t = await call('mic_tune'); if (dead || S.mic !== g) return;
      await raw(false);
      if (!takeSlot(g)) return;
      edit(d => { const { notes, noise_db, voice_db, noiseDb, voiceDb, ...v } = t; Object.assign(d, v, { compA: 6, compRel: 140, ceil: -1, preset: 'tuned', on: true }); Object.assign(d, M.cleanMic(d)); }, { step: true });
      drawAll(); send(); watchMic();
      say('Calibration complete. Changes made:'); $('#tbar').hidden = true;
      $('#tnotes').innerHTML = `<ul>${t.notes.map(n => `<li>${esc(n)}</li>`).join('')}</ul><p id="hsay"></p><div id="hplay"></div>`;
      $('#tclose').textContent = 'Undo'; $('#tclose').dataset.x = 'undo'; go.hidden = false; go.textContent = 'Keep'; go.dataset.x = 'close';
      const h = document.createElement('button'); h.type = 'button'; h.className = 'btn'; h.textContent = 'Test microphone'; h.onclick = () => listen(h); go.before(h);
      dlg.querySelector('#tclose').onclick = e => { e.preventDefault(); e.stopPropagation(); S.mics[g] = { ...before, slot: S.mics[g].slot }; dlg.close(); drawAll(); send(); };
    } catch (e) { if (dead) return; await raw(false); say(String(e)); $('#tread').hidden = true; bar(0); go.hidden = false; go.textContent = 'Try again'; }
  }
}
async function listen(b) {
  b.disabled = true; $('#hplay').innerHTML = ''; $('#hsay').textContent = 'Speak now. Recording for 5 seconds.';
  try {
    const w = await call('mic_record', { secs: 5, take: 2 });
    if ($('#hsay')) { $('#hsay').textContent = dev()?.on ? 'Recording with effects:' : 'Recording without effects:'; $('#hplay').innerHTML = `<audio controls autoplay src="data:audio/wav;base64,${w}"></audio>`; b.textContent = 'Record again'; }
  } catch (e) { if ($('#hsay')) $('#hsay').textContent = String(e); }
  b.disabled = false;
}
function hearDlg() {
  open('<h2>Test microphone</h2><p id="hsay">Records 5 seconds of audio and plays it back with the current effects.</p><div id="hplay"></div><div class="acts"><button type="button" class="btn" data-x="close">Close</button><button type="button" class="btn main" data-x="rec" id="hrec">Record</button></div>', { rec: () => { listen($('#hrec')); return false; } });
  watchMic();
}

/* Pages without an EQ: mixer, devices, settings */
function openPage(p) {
  if (S.page === p) return; if (S.armed) disarm(false);
  leaveMic(); S.page = p; S.strips = S.strips || []; plate(); drawAll(); save();
  if (p === 'mix') {
    const go = async () => {
      if (S.page !== 'mix' || S.mixBusy || document.hidden) return; S.mixBusy = true;
      try { const f = fedMic(); [S.strips, S.live] = await Promise.all([call('mixer'), call('feed_state', { slot: f ? S.mics[f]?.slot ?? null : null })]); learnApps(S.strips.filter(x => x.kind === 'app')); settle(); if (S.mixTab === 'routing') liveDesk(); else if (S.mixTab === 'loudness') await liveLoud(); else liveEasy(); } catch { /* next round */ }
      S.mixBusy = false;
    };
    go(); S.mixT = setInterval(go, 110);
  }
  if (p === 'devices') loadDevices();
}
const openMixer = () => openPage('mix');

/* Apps we have seen: their name and icon, so they stay recognisable when closed */
const asked = {};
function learnApps(l) {
  for (const a of l) {
    if (a.id === 'system') continue;
    const k = (S.known[a.id] ||= {}); k.name = a.name;
    if (!k.icon && Date.now() - (asked[a.id] || 0) > 30000) { asked[a.id] = Date.now(); call('app_icon', { id: a.id }).then(v => { if (v) { k.icon = v; document.querySelectorAll(`[data-face="${CSS.escape(a.id)}"]`).forEach(e => { e.outerHTML = face(a.id); }); } }).catch(() => {}); }
  }
}
const appName = id => (id === 'system' ? 'System sounds' : S.known[id]?.name || S.strips.find(x => x.kind === 'app' && x.id === id)?.name || id.replace(/\.exe$/, '').replace(/^./, c => c.toUpperCase()));
function face(id) {
  const k = S.known[id]; if (k?.icon) return `<img class="face" data-face="${esc(id)}" src="${k.icon}" alt="">`;
  const n = appName(id); return `<span class="face" data-face="${esc(id)}" style="--cap:${cap([...id].reduce((a, c) => a + c.charCodeAt(0), 0))}">${esc(n[0] || '?')}</span>`;
}
const UI = { chev: '<path d="M6 9l6 6 6-6"/>', on: ICON.speaker, off: '<path d="M3 9v6h4l6 5V4L7 9zM17 9.500l5 5M22 9.500l-5 5"/>', pc: '<path d="M3 4h18v12H3zM8 21h8M12 16v5M9 12.500V8l4-1v4.500"/>', plus: '<path d="M12 5v14M5 12h14"/>' };
const pic = k => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${UI[k] || ICON[k]}</svg>`;

/* Simple mixer: one row per sound */
const rowKey = k => `${k.kind}|${k.i ?? k.id ?? ''}`;
const unKey = t => { const [kind, ...x] = t.split('|'), id = x.join('|'); return kind === 'slot' ? { kind, i: +id } : { kind, id }; };
function easyRows() {
  const D = S.desk, now = nowDev(), taken = new Set(), use = k => { const i = R.match(D, k, now); if (i >= 0) taken.add(i); return k; };
  const live = S.strips.filter(x => x.kind === 'app'), ids = [...new Set([...live.map(x => x.id), ...S.pins, ...D.src.filter(s => s.kind === 'app').map(s => s.id)])];
  const apps = ids.sort((a, b) => (a === 'system') - (b === 'system') || appName(a).localeCompare(appName(b))).map(id => ({ key: use({ kind: 'app', id }), name: appName(id), face: id === 'system' ? pic('pc') : face(id), strip: live.find(x => x.id === id), send: id !== 'system' }));
  const all = { key: use({ kind: 'all', id: '' }), name: 'All system audio', face: pic('pc'), send: true };
  const ins = vis(S.inputs).map(d => ({ key: use({ kind: 'in', id: d.guid }), name: d.name, sub: d.driver, face: icon(kindOf(d, true)), strip: S.strips.find(x => x.kind === 'in' && x.id === d.guid), vol: ['in', d.guid], send: true, mine: d.guid === D.mic.id }));
  const outs = vis(S.devs).map(d => ({ key: { kind: 'vol', id: d.guid }, name: d.name, sub: d.driver, face: icon(kindOf(d, false)), strip: S.strips.find(x => x.kind === 'out' && x.id === d.guid), main: d.isDefault }));
  const more = D.src.map((s, i) => [s, i]).filter(([s, i]) => s.kind !== 'off' && !taken.has(i)).map(([s, i]) => ({ key: { kind: 'slot', i }, name: s.kind === 'out' ? `All audio on ${srcName(s)}` : srcName(s), face: pic('pc'), send: true }));
  return { apps: [...apps, ...more], all, ins, outs };
}
function easyRow(r) {
  const k = rowKey(r.key), w = R.where(S.desk, r.key, nowDev()), s = w.i >= 0 ? S.desk.src[w.i] : null, on = w.mic || w.outs.length > 0, wide = r.send && (S.wide[k] ?? on), x = r.strip;
  const sound = r.key.kind === 'vol' ? ['out', r.key.id] : r.vol || (x ? ['app', r.key.id] : null);
  return `<div class="snd ${on ? 'lit' : ''} ${wide ? 'wide' : ''}" data-key="${esc(k)}"><div class="main">${r.face}
    <div class="nm"><b title="${esc(r.name)}">${esc(r.name)}</b><small data-st>${esc(r.sub || '')}</small></div>
    ${x && sound ? `<div class="vol h"><input type="range" min="0" max="100" data-vol="${sound[0]}" data-id="${esc(sound[1])}" aria-label="${esc(r.name)} volume"><i class="lv"><u></u></i></div><output></output><button class="ib" data-act="mute" data-kind="${sound[0]}" data-id="${esc(sound[1])}" aria-label="Mute ${esc(r.name)}"></button>` : `<div class="vol none">${r.key.kind === 'all' ? '' : r.key.kind === 'app' ? 'Not playing' : ''}</div><output></output><span></span>`}
    ${r.mine ? '<span class="mine">Microphone</span>' : r.send ? `<button class="share" data-act="share" aria-pressed="${w.mic}">${icon('mic')}${w.mic ? 'Sending' : 'Send to mic'}</button>` : r.key.kind !== 'vol' ? '<span></span>' : r.main ? '<span class="mine">Default</span>' : `<button class="share plain" data-act="hearon" data-id="${esc(r.key.id)}">Set as default</button>`}
    ${r.send ? `<button class="ib chev" data-act="widen" aria-expanded="${wide}" aria-label="More options for ${esc(r.name)}" title="More options">${pic('chev')}</button>` : '<span></span>'}</div>
    ${wide ? easyMore(r, w, s) : ''}</div>`;
}
function easyMore(r, w, s) {
  const now = nowDev(), app = r.key.kind === 'app', outs = vis(S.devs);
  const chips = outs.map(d => {
    const on = w.outs.includes(d.guid), cur = d.guid === now.out, why = !on && app && cur ? 'Already playing on this device' : !on && R.place(S.desk, r.key, d.guid, true, now).error === 'loop' ? 'Unavailable: this would create a feedback loop' : '';
    return `<button class="chip" data-act="also" data-id="${esc(d.guid)}" aria-pressed="${on}" ${why ? 'disabled' : ''} title="${esc(why || d.driver)}">${icon(kindOf(d, false))}${esc(d.name)}${cur ? ' (default)' : ''}</button>`;
  }).join('');
  const calls = [...new Set([...(s?.kind === 'except' ? [s.id] : []), ...S.strips.filter(x => x.kind === 'app' && x.id !== 'system').map(x => x.id), ...S.pins])];
  return `<div class="more">${r.key.kind === 'all' ? `<div class="ln"><span>Exclude</span><select data-leave aria-label="Application to exclude"><option value="">None</option>${calls.map(id => `<option value="${esc(id)}" ${s?.kind === 'except' && s.id === id ? 'selected' : ''}>${esc(appName(id))}</option>`).join('')}</select><small>Exclude your call application to prevent echo for other participants.</small></div>` : ''}
    ${s ? `<div class="ln h"><span>${w.mic && !w.outs.length ? 'Microphone send level' : 'Send level'}</span><input type="range" min="0" max="200" step="5" data-pct value="${R.toPct(s.gain)}" style="--p:${R.toPct(s.gain) / 2}%" aria-label="Level sent"><output data-pctout>${R.toPct(s.gain)}%</output><button class="ib" data-act="hush" aria-pressed="${s.mute}" title="${s.mute ? 'Resume' : 'Pause'}" aria-label="${s.mute ? 'Resume' : 'Pause'}">${pic(s.mute ? 'off' : 'on')}</button></div>` : ''}
    ${w.mic ? `<label class="ln switch"><span>Lower while speaking</span><input type="checkbox" data-duck ${s.duck ? 'checked' : ''}><i class="track"></i></label>` : ''}
    ${s ? `<label class="ln switch" title="Automatically reduces the level difference between quiet and loud audio"><span>Volume normalization</span><input type="checkbox" data-srceven ${s.even ? 'checked' : ''}><i class="track"></i></label>` : ''}
    ${r.key.kind === 'all' && !chips.includes('aria-pressed="true"') && outs.every(d => R.place(S.desk, r.key, d.guid, true, now).error) ? '' : `<div class="ln"><span>${app ? 'Also play on' : r.key.kind === 'in' ? 'Monitor on' : 'Also play on'}</span><div class="chips2">${chips || '<small>No output devices listed.</small>'}</div></div>`}
    ${app ? `<div class="ln"><span>Group</span><select data-join aria-label="Group"><option value="">None</option>${S.groups.map(g => `<option value="${g.id}" ${Object.hasOwn(g.apps, r.key.id) ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}${S.groups.length < P.MAX_GROUPS ? '<option value="new">New group</option>' : ''}</select></div>` : ''}
    ${app && !w.mic && !w.outs.length && S.pins.includes(r.key.id) ? '<div class="ln"><span></span><button class="btn" data-act="unpin">Remove from list</button></div>' : ''}</div>`;
}
function drawEasy() {
  const D = S.desk, ins = vis(S.inputs); pickTarget();
  const { apps, all, ins: inputs, outs } = easyRows(), now = nowDev(), ok = routes();
  const shared = D.src.map((s, i) => [s, i]).filter(([s, i]) => ok[i][R.MIC] === 'on');
  const keep = $('.easy')?.scrollTop || 0;
  $('#panel').innerHTML = `<div class="easy">${sceneBar()}<section class="hear"><div class="top"><h2>Microphone mix</h2><label>Microphone <select id="emic" aria-label="Microphone">${ins.map(d => `<option value="${esc(d.guid)}" ${d.guid === D.mic.id ? 'selected' : ''}>${esc(d.name)}, ${esc(d.driver)}</option>`).join('') || '<option>No device connected</option>'}</select></label></div>
      <div class="cast"><span class="who2">${icon('mic')}Voice</span>${shared.map(([s, i]) => `<span class="who2 ${s.mute ? 'hush' : ''}">${s.kind === 'app' ? face(s.id) : (s.kind === 'in' ? icon('mic') : pic('pc'))}${esc(easyName(s))}<button data-act="unshare" data-i="${i}" aria-label="Remove ${esc(easyName(s))}">\u00d7</button></span>`).join('')}${shared.length ? '' : '<small>Select Send to mic on any source below to include it in calls, games or streams.</small>'}</div>
      <p id="enote"></p>
</section>
    <section><div class="top"><h2>Groups</h2>${S.groups.length < P.MAX_GROUPS ? '<button class="btn" data-act="gnew">New group</button>' : ''}</div>${S.groups.map(groupRow).join('') || '<p class="empty">Create a group to control several applications with one slider, for example Games, Voice chat and Music.</p>'}</section>
    <section><div class="top"><h2>Applications</h2><button class="btn" data-act="addapp">Add application</button></div>${easyRow(all)}${apps.map(easyRow).join('')}</section>
    <section><div class="top"><h2>Input devices</h2><button class="btn" data-page2="devices">Manage inputs</button></div>${inputs.map(easyRow).join('') || '<p class="empty">No input devices listed.</p>'}</section>
    <section><div class="top"><h2>Output devices</h2></div>${outs.map(easyRow).join('') || '<p class="empty">No output devices listed.</p>'}</section></div>`;
  $('.easy').scrollTop = keep; S.sig = easySig(); liveEasy();
}
const easyName = s => (s.kind === 'except' ? `All system audio except ${appName(s.id)}` : s.kind === 'out' ? (s.id === 'default' ? 'All system audio' : `All audio on ${srcName(s)}`) : srcName(s));
const easySig = () => JSON.stringify([S.groups.map(g => [g.id, g.name, Object.keys(g.apps)]), S.scenes.map(c => [c.id, c.name]), S.strips.map(x => [x.kind, x.id, x.name]), S.devs.map(d => [d.guid, d.name, d.isDefault]), S.inputs.map(d => [d.guid, d.name, d.isDefault])]);
function pickTarget() { const D = S.desk, ins = vis(S.inputs); if (!D.mic.id || !S.inputs.some(d => d.guid === D.mic.id)) { const a = ins.filter(d => d.attached); D.mic.id = (a.find(d => d.isDefault) || a[0] || ins[0])?.guid || D.mic.id; } }
function liveEasy() {
  const box = $('.easy'); if (!box) return;
  // Never rebuild under someone's hand: wait until they let go of a slider or close a menu.
  if (easySig() !== S.sig && !S.holding && !box.contains(document.activeElement?.closest?.('select'))) return drawEasy();
  const now = nowDev();
  liveGroups();
  box.querySelectorAll('.snd[data-key]').forEach(e => {
    const i = e.querySelector('[data-vol]'), st = e.querySelector('[data-st]'), k = unKey(e.dataset.key);
    if (i) {
      const x = S.strips.find(q => q.kind === i.dataset.vol && q.id === i.dataset.id); if (!x) return;
      const own = x.kind === 'app' && P.groupOf(S.groups, x.id)?.apps[x.id]; if (S.holding !== i) i.value = Math.round((own ? own.vol : x.vol) * 100);
      i.style.setProperty('--p', `${i.value}%`); e.querySelector('.main > output').textContent = `${i.value}%`; e.querySelector('.lv u').style.transform = `scaleX(${x.mute ? 0 : meterX(x.peak)})`;
      const m = e.querySelector('.ib[data-act=mute]'); if (m.dataset.on !== String(x.mute)) { m.dataset.on = x.mute; m.innerHTML = pic(x.mute ? 'off' : 'on'); m.setAttribute('aria-pressed', x.mute); m.title = x.mute ? 'Unmute' : 'Mute'; } e.classList.toggle('quiet', x.mute);
    }
    if (k.kind === 'vol') return;
    const w = R.where(S.desk, k, now), l = w.i >= 0 ? S.live.src?.[w.i] : null, fail = l?.state && l.state !== 'on', hush = k.kind === 'app' && l && !fail ? R.appSilence(S.strips.find(q => q.kind === 'app' && q.id === k.id), l, (S.quiet ||= {})[k.id] || 0) : ['', 0], bad = fail || !!hush[0];
    if (k.kind === 'app' && S.quiet) S.quiet[k.id] = hush[1];
    const base = k.kind === 'app' && P.groupOf(S.groups, k.id) ? `In ${P.groupOf(S.groups, k.id).name}` : k.kind === 'in' ? S.inputs.find(d => d.guid === k.id)?.driver || '' : k.kind === 'all' ? 'Audio from every application' : '';
    const t = fail ? l.state : hush[0] ? hush[0] : w.outs.length ? `Also on ${w.outs.map(g => S.devs.find(d => d.guid === g)?.name || 'a disconnected output').join(', ')}` : base;
    if (st && st.textContent !== t) st.textContent = t; st?.classList.toggle('warn', !!bad);
  });
  const n = $('#enote'); if (n) { const [t, w] = deskSay(); n.textContent = w ? t : ''; n.className = 'warn'; }
}
const REFUSE = { loop: 'This route is not available because it would create a feedback loop.', full: 'A maximum of six sources can be routed. Remove one first.', outputs: 'A maximum of three outputs can be used. Remove one first.' };
function setPlace(key, dest, on) {
  const isLine = key.kind === 'in' && /line|aux|mix/i.test((S.inputs.find(d => d.guid === key.id) || {}).name || '');
  let extra = key.kind === 'in' ? { mono: !isLine } : {}, msg = '';
  if (key.kind === 'all' && on && R.match(S.desk, key, nowDev()) < 0) {
    const c = S.strips.find(x => x.kind === 'app' && R.CALLS.includes(x.id)); if (c) { extra = { kind: 'except', id: c.id }; msg = `${appName(c.id)} is excluded to prevent echo for other call participants.`; }
  }
  const x = R.place(S.desk, key, dest, on, nowDev(), extra); const own = S.desk.src.some(q => q.kind === 'in' && (q.id === 'default' ? nowDev().in : q.id) === S.desk.mic.id);
  if (x.error) return flash(x.error === 'loop' && own && dest === 'mic' ? 'This route is not available while microphone monitoring is on. Turn off \u201cMonitor on\u201d for the microphone first.' : REFUSE[x.error]);
  S.desk = x.desk; if (on) S.wide[rowKey(key)] = true; else if (R.match(S.desk, key, nowDev()) < 0) delete S.wide[rowKey(key)];
  if (on) S.pins = S.pins.filter(p => p !== key.id).concat(key.kind === 'app' ? [key.id] : []).slice(-20);
  drawEasy(); applyDesk(); if (msg) flash(msg);
}
const keyAt = a => unKey(a.closest('.snd').dataset.key);
Object.assign(MICACTS, {
  share: a => { const k = keyAt(a); setPlace(k, 'mic', !R.where(S.desk, k, nowDev()).mic); },
  also: a => { const k = keyAt(a); setPlace(k, a.dataset.id, a.getAttribute('aria-pressed') !== 'true'); },
  widen: a => { const k = a.closest('.snd').dataset.key; S.wide[k] = a.getAttribute('aria-expanded') !== 'true'; drawEasy(); },
  hush: a => { const s = S.desk.src[R.match(S.desk, keyAt(a), nowDev())]; s.mute = !s.mute; drawEasy(); deskLevel(); },
  unshare: a => setPlace({ kind: 'slot', i: +a.dataset.i }, 'mic', false),
  unpin: a => { const k = keyAt(a); S.pins = S.pins.filter(p => p !== k.id); delete S.wide[rowKey(k)]; drawEasy(); save(); },
  hearon: async a => { try { await call('default_device', { guid: a.dataset.id, input: false }); } catch (e) { flash(String(e)); } await poll().catch(() => {}); if ($('.easy')) drawEasy(); },
  addapp: () => pickDlg(false, x => { if (!S.pins.includes(x.id)) S.pins.push(x.id); S.wide[`app|${x.id}`] = true; drawEasy(); save(); document.querySelector(`.snd[data-key="${CSS.escape(`app|${x.id}`)}"]`)?.scrollIntoView({ block: 'center' }); }),
});
document.querySelector('#panel').addEventListener('click', e => { const p = e.target.closest('[data-page2]'); if (p) openPage(p.dataset.page2); });

/* One picker for both tabs: search, icons, what is playing first */
async function pickDlg(full, done) {
  open(`<h2>${full ? 'Choose a source' : 'Add application'}</h2><input class="num" id="pq" placeholder="Search" aria-label="Search" autocomplete="off"><div class="picker" id="plist"><p class="empty">Searching for open applications.</p></div><div class="acts"><button type="button" class="btn" data-x="close">Cancel</button></div>`, { ok: () => { $('#plist button:not(.but)')?.click(); return false; } });
  dlg.classList.add('tall'); dlg.addEventListener('close', () => dlg.classList.remove('tall'), { once: true }); $('#pq').focus();
  let apps = []; try { apps = await call('open_apps'); } catch { /* playing apps still show */ }
  if (!$('#plist')) return; learnApps(apps);
  const playing = S.strips.filter(x => x.kind === 'app' && x.id !== 'system').map(x => x.id), openNow = apps.map(a => a.id).filter(i => !playing.includes(i)), old = Object.keys(S.known).filter(i => !playing.includes(i) && !openNow.includes(i));
  const app = id => [`${appName(id)} ${id}`, `<div class="pi"><button type="button" data-v="app|${esc(id)}">${face(id)}<b>${esc(appName(id))}</b></button>${full ? `<button type="button" class="but" data-v="except|${esc(id)}" title="All system audio except ${esc(appName(id))}">Exclude this</button>` : ''}</div>`];
  const dev2 = (k, d, input) => [`${d.name} ${d.driver}`, `<div class="pi"><button type="button" data-v="${k}|${esc(d.guid)}">${icon(kindOf(d, input))}<b>${esc(d.name)}</b><small>${esc(d.driver)}</small></button></div>`];
  const groups = [['Playing audio', playing.map(app)], ['Open', openNow.map(app)], ...(full ? [['Input devices', vis(S.inputs).map(d => dev2('in', d, true))], ['System audio', [['everything desktop pc', `<div class="pi"><button type="button" data-v="out|default">${pic('pc')}<b>All system audio</b></button></div>`], ...vis(S.devs).map(d => dev2('out', d, false))]]] : []), ['Recent', old.map(app)]];
  const paint = () => { const q = $('#pq').value.trim().toLowerCase(); $('#plist').innerHTML = groups.map(([t, l]) => [t, l.filter(x => x[0].toLowerCase().includes(q))]).filter(g => g[1].length).map(([t, l]) => `<h3>${t}</h3><div class="pg">${l.map(x => x[1]).join('')}</div>`).join('') || `<p class="empty">${q ? 'No results. ' : ''}Applications appear here while they are open.</p>`; };
  $('#pq').oninput = paint; paint();
  $('#plist').onclick = e => { const v = e.target.closest('[data-v]')?.dataset.v; if (!v) return; const [kind, ...x] = v.split('|'); dlg.close(); done({ kind, id: x.join('|') }); };
}

/* Routing desk */
const gainText = v => (v <= R.FLOOR ? 'Off' : `${v > 0 ? '+' : v < 0 ? '\u2212' : ''}${Math.abs(v).toFixed(1)}`);
const devName = (l, id, d) => (id === 'default' ? d : l.find(x => x.guid === id)?.name || 'Disconnected');
function srcName(s) { return s.name || (s.kind === 'out' ? devName(S.devs, s.id, 'System audio') : s.kind === 'in' ? devName(S.inputs, s.id, 'Default microphone') : (s.kind === 'except' ? 'All except ' : '') + appName(s.id)); }
const busName = k => (k === R.MIC ? 'Microphone' : S.desk.bus[k].id ? devName(S.devs, S.desk.bus[k].id, S.devs.find(d => d.isDefault)?.name || 'Default output') : 'No output');
const sceneBar = () => `<div class="scenes"><b>Scenes</b>${S.scenes.map(c => `<button class="btn ${S.lastScene === c.id ? 'now' : ''}" data-act="scene" data-id="${c.id}">${esc(c.name)}</button>`).join('')}<button class="btn plain" data-act="scenenew" ${S.scenes.length >= P.MAX_SCENES ? 'disabled' : ''}>Save current setup</button></div>`;
const deskFader = (v, name, c) => `<output class="g">${gainText(v)}</output><div class="well"><input type="range" data-g min="${R.FLOOR}" max="12" step="0.5" value="${v}" style="--cap:${c}" aria-label="${esc(name)} level in decibels" title="Double-click for 0 dB"><i class="vu"><b></b></i></div>`;
function drawDesk() {
  pickTarget(); const D = S.desk, ins = vis(S.inputs), outs = vis(S.devs), ok = routes();
  const used = D.src.map((s, i) => [s, i]).filter(([s]) => s.kind !== 'off'), free = D.src.findIndex(s => s.kind === 'off'), buses = [0, 1, 2].filter(i => D.bus[i].id), spare = [0, 1, 2].find(i => !D.bus[i].id);
  const pickOut = (b, i) => `<select data-bus="${i}" aria-label="Output ${i + 1}"><option value="">${b.id ? 'Remove output' : 'Select an output'}</option><option value="default" ${b.id === 'default' ? 'selected' : ''}>Windows default output</option>${b.id && b.id !== 'default' && !outs.some(d => d.guid === b.id) ? `<option value="${esc(b.id)}" selected>${esc(devName(S.devs, b.id))}</option>` : ''}${outs.map(d => `<option value="${esc(d.guid)}" ${b.id === d.guid ? 'selected' : ''}>${esc(d.name)}, ${esc(d.driver)}</option>`).join('')}</select>`;
  $('#panel').innerHTML = `<div class="desk">${sceneBar()}
    <div class="bay"><div class="side"><h2>Sources</h2><div class="set">${used.map(([s, i]) => `<div class="chan" data-src="${i}"><button class="pick" data-act="repick" title="${esc(easyName(s))}. Select to change">${s.kind === 'app' || s.kind === 'except' ? face(s.id) : icon(s.kind === 'in' ? 'mic' : 'speaker')}<b>${esc(easyName(s))}</b></button>
        ${deskFader(s.gain, easyName(s), cap(i))}
        <div class="sends" role="group" aria-label="Destinations">${[...buses, R.MIC].map(b => `<button data-send="${b}" class="${ok[i][b]}" aria-pressed="${s.to[b]}" title="${ok[i][b] === 'loop' ? 'Blocked to prevent a feedback loop' : `${s.to[b] ? 'Stop sending' : 'Send'} to ${esc(busName(b))}`}">${esc(busName(b))}</button>`).join('')}</div>
        <div class="msm">${[['mute', 'Mute', 'Mute this source'], ['solo', 'Solo', 'Mute all other sources'], ['mono', 'Mono', 'Combine left and right channels'], ['duck', 'Duck', 'Lower this source while you speak'], ['even', 'Normalize', 'Automatically reduces the level difference between quiet and loud audio']].map(([k, t, n]) => `<button data-flag="${k}" aria-pressed="${!!s[k]}" title="${n}">${t}</button>`).join('')}</div>
        <button class="rm" data-act="dropsrc">Remove</button></div>`).join('')}
      ${free >= 0 ? `<button class="chan add" data-act="addsrc">${pic('plus')}<span>Add source</span></button>` : ''}</div></div>
    <div class="side buses"><h2>Destinations</h2><div class="set">${buses.map(i => `<div class="chan bus" data-b="${i}"><div class="pick">${icon('speaker')}<b>${esc(busName(i))}</b>${pickOut(D.bus[i], i)}</div>${deskFader(D.bus[i].gain, busName(i), '#5b6770')}<div class="msm one"><button data-bm aria-pressed="${D.bus[i].mute}">Mute</button></div></div>`).join('')}
      <div class="chan bus mic" data-b="3"><div class="pick">${icon('mic')}<b>${esc(devName(S.inputs, D.mic.id, 'Microphone'))}</b><select data-bus="3" aria-label="Microphone">${ins.map(d => `<option value="${esc(d.guid)}" ${D.mic.id === d.guid ? 'selected' : ''}>${esc(d.name)}, ${esc(d.driver)}</option>`).join('')}</select></div>${deskFader(D.mic.gain, 'Microphone mix', '#b8442a')}<div class="msm one"><button data-bm aria-pressed="${D.mic.mute}" title="Mutes added sources. Your voice is not affected.">Mute</button></div></div>
      ${spare !== undefined ? `<div class="chan bus add"><div class="pick">${pic('plus')}<span>Add output</span>${pickOut(D.bus[spare], spare)}</div></div>` : ''}</div></div></div>
    <p id="fnote"></p></div>`;
  deskNote(); liveDesk();
}
/* The one thing worth saying about the current routing: [text, is it a problem] */
function deskSay() {
  const D = S.desk, ok = routes(), now = nowDev(), mic = S.inputs.find(d => d.guid === D.mic.id);
  const loop = D.src.findIndex((s, i) => ok[i].includes('loop')), bad = D.src.map((s, i) => [s, S.live.src?.[i]]).find(([s, l], i) => ok[i].includes('on') && l?.state && l.state !== 'on'), busBad = [0, 1, 2].find(i => D.bus[i].id && S.live.bus?.[i]?.state && S.live.bus[i].state !== 'on' && ok.some(r => r[i] === 'on'));
  const twice = D.src.findIndex((s, i) => s.kind === 'app' && D.bus.some((b, k) => ok[i][k] === 'on' && (b.id === 'default' || b.id === now.out)));
  const every = D.src.findIndex((s, i) => ok[i][R.MIC] === 'on' && (s.kind === 'except' || (s.kind === 'out' && s.id === 'default')));
  const both = every < 0 ? -1 : D.src.findIndex((s, i) => s.kind === 'app' && ok[i][R.MIC] === 'on' && !(D.src[every].kind === 'except' && D.src[every].id === s.id));
  return fedMic() && !mic?.attached ? [`${mic?.name || 'This mic'} requires setup before added sources can be heard. Select it in the sidebar and follow the instructions.`, 1]
    : loop >= 0 ? [`${easyName(D.src[loop])} to ${busName(ok[loop].indexOf('loop'))} is blocked because it would create a feedback loop.`, 1]
    : bad ? [`${easyName(bad[0])}: ${bad[1].state}`, 1] : busBad !== undefined ? [`${busName(busBad)}: ${S.live.bus[busBad].state}`, 1]
    : D.src.some((s, i) => s.solo && s.kind !== 'off') && D.src.some(s => s.kind !== 'off' && !s.solo) ? ['Solo is active. Other sources are muted.', 1]
    : twice >= 0 ? [`${easyName(D.src[twice])} already plays on that output and will be heard twice.`, 1]
    : both >= 0 ? [`${easyName(D.src[both])} is already included in All system audio and will be heard twice. Remove one of them.`, 1]
    : D.src.some((s, i) => s.kind === 'out' && ok[i][R.MIC] === 'on') ? ['Call participants will hear an echo. Exclude your call application to prevent this.', 1]
    : !D.src.some(s => s.kind !== 'off') ? ['Add a source, then select its destinations.', 0]
    : S.set.tray ? ['Routing continues in the notification area when the window is closed.', 0] : ['Routing stops when Passband is closed. To keep it running, enable background operation in Settings.', 0];
}
function deskNote() { const n = $('#fnote'); if (!n) return; const [t, w] = deskSay(); n.textContent = t; n.className = w ? 'warn' : ''; }
function liveDesk() {
  const D = S.desk, L = S.live, ok = routes();
  document.querySelectorAll('.chan[data-src]:not(.add)').forEach(e => { const i = +e.dataset.src, b = e.querySelector('.vu b'); if (b) b.style.transform = `scaleY(${D.src[i].mute || !ok[i].includes('on') ? 0 : meterX((L.src?.[i]?.peak || 0) * 10 ** (D.src[i].gain / 20))})`; });
  document.querySelectorAll('.chan[data-b]').forEach(e => { const i = +e.dataset.b; e.querySelector('.vu b').style.transform = `scaleY(${meterX(i === 3 ? L.mic?.[8] || 0 : L.bus?.[i]?.peak || 0)})`; });
  deskNote();
}
let deskQ = Promise.resolve();
/* Starts and stops the real audio. Runs one at a time so quick clicks cannot cross over. */
const applyDesk = () => (deskQ = deskQ.then(async () => {
  const f = fedMic(); if (f && !takeSlot(f)) return;
  const ok = routes(), t = S.desk.src.map((s, i) => R.capture(s, ok[i]));
  pushMics(); await send();
  try {
    await call('buses_set', { ids: S.desk.bus.map((b, i) => (ok.some(r => r[i] === 'on') ? b.id : '')) }); await call('feed_set', { sources: t });
  } catch (e) { flash(String(e)); }
  pushMics(); drawRail(); drawNotices(); save();
}).catch(() => {}));
function deskLevel() { pushMics(); clearTimeout(saveT); saveT = setTimeout(save, 400); }
const redesk = () => { if (S.page === 'mix') drawPanel(); applyDesk(); };
function setSource(n, x) {
  const was = S.desk.src[n]; if (was.kind === 'off') was.gain = 0;
  Object.assign(was, { kind: x.kind, id: x.id, name: '' }); if (x.kind === 'in') was.mono = !/line|aux|mix/i.test(srcName(was)); redesk();
}
const slotAt = a => +a.closest('.chan').dataset.src;
Object.assign(MICACTS, {
  addsrc: () => pickDlg(true, x => setSource(S.desk.src.findIndex(s => s.kind === 'off'), x)), repick: a => { const n = slotAt(a); pickDlg(true, x => setSource(n, x)); },
  dropsrc: a => { S.desk.src[slotAt(a)] = R.newDesk().src[0]; redesk(); },
});
const PA = $('#panel');
PA.addEventListener('input', e => {
  const i = e.target, st = i.dataset.vol, sn = i.closest('.snd'), ch = i.closest('.chan');
  if (st) { S.holding = i; const x = S.strips.find(q => q.kind === st && q.id === i.dataset.id); if (x) x.vol = i.value / 100; i.style.setProperty('--p', `${i.value}%`); sn.querySelector('.main > output').textContent = `${i.value}%`; const g = st === 'app' && P.groupOf(S.groups, i.dataset.id); if (g) { g.apps[i.dataset.id].vol = i.value / 100; applyMember(g, i.dataset.id); } else { clearTimeout(S.volT); S.volT = setTimeout(() => call('set_volume', { kind: st, id: i.dataset.id, vol: i.value / 100, mute: null }), 25); } }
  if ('pct' in i.dataset) { S.holding = i; S.desk.src[R.match(S.desk, unKey(sn.dataset.key), nowDev())].gain = R.toDb(+i.value); i.style.setProperty('--p', `${i.value / 2}%`); sn.querySelector('[data-pctout]').textContent = `${i.value}%`; deskLevel(); }
  if (i.dataset.gvol) { S.holding = i; setGroup(S.groups.find(g => g.id === i.dataset.gvol), i.value / 100); }
  if (!ch || i.type !== 'range') return;
  const o = ch.dataset.b ? (+ch.dataset.b === 3 ? S.desk.mic : S.desk.bus[+ch.dataset.b]) : S.desk.src[+ch.dataset.src];
  if ('g' in i.dataset) { o.gain = Math.abs(+i.value) < 0.6 ? 0 : +i.value; ch.querySelector('.g').textContent = gainText(o.gain); }
  deskLevel();
});
PA.addEventListener('dblclick', e => { if (e.target.matches('[data-g]')) { e.target.value = 0; e.target.dispatchEvent(new Event('input', { bubbles: true })); } });
PA.addEventListener('change', e => {
  const i = e.target, ch = i.closest('.chan'); if (i.type === 'range') { setTimeout(() => { S.holding = null; }, 200); }
  if ('join' in i.dataset) { const a = keyAt(i).id, v = i.value; i.blur(); return v === 'new' ? (drawEasy(), groupDlg(null, a)) : v ? joinGroup(v, a) : leaveGroup(a); }
  if (i.id === 'emic') { S.desk.mic.id = i.value; i.blur(); return redesk(); }
  if ('srceven' in i.dataset) { S.desk.src[R.match(S.desk, keyAt(i), nowDev())].even = i.checked; return deskLevel(); }
  if ('duck' in i.dataset) { S.desk.src[R.match(S.desk, keyAt(i), nowDev())].duck = i.checked ? 50 : 0; return deskLevel(); }
  if ('leave' in i.dataset) {
    const k = { kind: 'all', id: '' }, n = R.match(S.desk, k, nowDev()), v = i.value; i.blur();
    if (n < 0) { const x = R.place(S.desk, k, 'mic', true, nowDev(), v ? { kind: 'except', id: v } : {}); if (x.error) return flash(REFUSE[x.error]); S.desk = x.desk; }
    else Object.assign(S.desk.src[n], v ? { kind: 'except', id: v } : { kind: 'out', id: 'default' });
    return redesk();
  }
  if (!ch) return;
  if (i.dataset.bus) { if (i.dataset.bus === '3') S.desk.mic.id = i.value; else { const n = +i.dataset.bus; S.desk.bus[n].id = i.value; if (!i.value) for (const x of S.desk.src) x.to[n] = false; } redesk(); }
});
PA.addEventListener('click', e => {
  const b = e.target.closest('button'), ch = b?.closest('.chan'); if (!ch) return;
  const s = S.desk.src[+ch.dataset.src];
  if (b.dataset.send) {
    const k = +b.dataset.send; s.to[k] = !s.to[k];
    if (s.to[k] && routes()[+ch.dataset.src][k] === 'loop') { s.to[k] = false; flash(REFUSE.loop); return; }
    redesk();
  } else if (b.dataset.flag) { s[b.dataset.flag] = b.dataset.flag === 'duck' ? (s.duck ? 0 : 50) : !s[b.dataset.flag]; b.setAttribute('aria-pressed', !!s[b.dataset.flag]); deskLevel(); liveDesk(); }
  else if ('bm' in b.dataset) { const o = +ch.dataset.b === 3 ? S.desk.mic : S.desk.bus[+ch.dataset.b]; o.mute = !o.mute; b.setAttribute('aria-pressed', o.mute); deskLevel(); }
});
/* Devices */
async function loadDevices() { try { S.all = await call('all_devices'); } catch (e) { S.applyErr = String(e); } if (S.page === 'devices') drawPanel(); }
function drawDevices() {
  if (!S.all) { $('#panel').innerHTML = '<p class="empty">Loading devices.</p>'; return; }
  const word = { on: '', off: 'Disabled', unplugged: 'Disconnected' };
  const list = (l, input) => {
    const rank = { on: 0, off: 1, unplugged: 2 }, show = l.filter(d => d.state !== 'unplugged' || S.loose).sort((a, b) => rank[a.state] - rank[b.state] || b.isDefault - a.isDefault || a.name.localeCompare(b.name));
    return `<div class="col"><div class="colhead"><h2>${input ? 'Input devices' : 'Output devices'}</h2><button class="btn" data-act="sound" data-tab="${input ? 'recording' : 'playback'}">Windows sound settings</button></div><div class="scroll">${show.map(d => `
      <div class="drow ${d.state}" data-guid="${esc(d.guid)}" data-input="${input ? 1 : ''}">${icon(kindOf(d, input))}<div class="dn"><input class="num" data-alias value="${esc(S.alias[d.guid] || d.name)}" maxlength="40" aria-label="Name for ${esc(d.name)}" title="Select to rename. The name changes in Passband only."><small>${esc(d.driver)}${word[d.state] ? `<em>${word[d.state]}</em>` : d.isDefault ? '<em class="ok">Default</em>' : ''}</small></div>
      <span class="dact">${d.state === 'on' ? `${d.isDefault ? '' : '<button class="btn" data-act="usedev">Set as default</button>'}<button class="btn" data-act="devoff">Disable</button>` : d.state === 'off' ? '<button class="btn main" data-act="devon">Enable</button>' : ''}</span>
      ${d.state === 'on' ? `<label class="switch" title="Show in sidebar"><input type="checkbox" data-show ${S.shown[d.guid] ?? !d.hidden ? 'checked' : ''} aria-label="Show ${esc(d.name)} in sidebar"><span class="track"></span></label>` : '<span></span>'}</div>`).join('') || '<p class="empty">No devices found.</p>'}</div></div>`;
  };
  const n = S.all.flat().filter(d => d.state === 'unplugged').length;
  $('#panel').innerHTML = `<div class="devpage"><div class="devcols">${list(S.all[0], false)}${list(S.all[1], true)}</div><p class="devnote"><span>Use the switch to show or hide a device in the sidebar. Clear a name to restore the original.</span>${n ? `<button class="btn" data-act="loose">${S.loose ? 'Hide' : 'Show'} ${n} disconnected</button>` : ''}</p></div>`;
}
const rowOf = a => { const r = a.closest('.drow'); return { guid: r.dataset.guid, input: !!r.dataset.input }; };
async function flip(a, on) {
  const d = rowOf(a), was = S.all[+d.input].find(x => x.guid === d.guid); a.disabled = true;
  let err = null; try { await call('enable_device', { ...d, on }); } catch (e) { err = String(e); }
  await wait(500); await loadDevices(); await poll().catch(() => {});
  const got = S.all[+d.input].find(x => x.guid === d.guid)?.state;
  if (err || (on ? got === 'off' : got === 'on')) { flash(`Windows did not allow this change. In the Sound window, right-click ${was.name} and select ${on ? 'Enable' : 'Disable'}.`); call('open_setup', { what: d.input ? 'recording' : 'playback' }); }
  else { if (on) S.shown[d.guid] = true; flash(on ? `${was.name} is enabled and shown in the sidebar.` : `${was.name} is disabled for all applications.`); save(); drawRail(); drawPanel(); }
}
Object.assign(MICACTS, {
  devon: a => flip(a, true), devoff: a => flip(a, false), loose: () => { S.loose = !S.loose; drawPanel(); }, sound: a => call('open_setup', { what: a.dataset.tab }),
  usedev: async a => { const d = rowOf(a); try { await call('default_device', d); } catch (e) { flash(String(e)); } await wait(250); await loadDevices(); poll().catch(() => {}); },
});
PA.addEventListener('change', e => {
  const i = e.target, r = i.closest('.drow'); if (!r) return; const g = r.dataset.guid;
  if ('show' in i.dataset) S.shown[g] = i.checked;
  if ('alias' in i.dataset) { const d = S.all.flat().find(x => x.guid === g), v = i.value.trim(); if (!v || v === d.name) delete S.alias[g]; else S.alias[g] = v; i.value = v || d.name; naming(); }
  drawRail(); save();
});
const naming = () => { for (const d of [...S.devs, ...S.inputs]) { d.sys ??= d.name; d.name = S.alias[d.guid] || d.sys; } };

/* Settings */
const THEMES = [['studio', 'Studio', 'Color varies by mode', ['#dce3e4', '#1b3f55', '#15313f']], ['light', 'Light', 'Light background', ['#eef1f1', '#dde3e3', '#1c3440']], ['dark', 'Dark', 'Dark background', ['#1d2124', '#2a3035', '#eceae4']], ['black', 'Black', 'For OLED displays', ['#000000', '#16181a', '#f4f2ec']], ['forest', 'Forest', 'Deep green', ['#1c3329', '#294a3b', '#f0eddc']], ['plum', 'Plum', 'Dark purple', ['#33203a', '#4a3054', '#f6eaf2']], ['ocean', 'Ocean', 'Deep blue-green', ['#0f3a40', '#1a5057', '#e9f3ec']], ['rosewood', 'Rosewood', 'Dark red-brown', ['#40201f', '#5a302d', '#f7e9dc']], ['sand', 'Sand', 'Warm light background', ['#e9dfc9', '#f7f0df', '#3a2e1c']], ['system', 'System', 'Follows the Windows setting', ['#eef1f1', '#1d2124', '#8a979c']]];
const keyName = k => k.split('+').map(p => ({ ctrl: 'Ctrl', shift: 'Shift', alt: 'Alt', super: 'Win' })[p] || p.replace(/^key|^digit|^arrow/, '').replace(/^./, c => c.toUpperCase())).join('+');
function drawSettings() {
  const x = S.set, on = (k, t, u) => `<label class="opt"><span><b>${t}</b><small>${u}</small></span><span class="switch"><input type="checkbox" data-set="${k}" ${x[k] ? 'checked' : ''}><span class="track"></span></span></label>`;
  const key = (k, t, u) => `<div class="opt"><span><b>${t}</b><small class="${S.badKeys.includes(k) ? 'warn' : ''}">${S.badKeys.includes(k) ? 'These keys are in use by another application.' : u}</small></span><span class="keys"><button class="btn" data-act="setkey" data-k="${k}">${S.catching === k ? 'Press keys' : x[k] ? keyName(x[k]) : 'Not set'}</button>${x[k] ? `<button class="x" data-act="nokey" data-k="${k}" aria-label="Remove shortcut">\u00d7</button>` : ''}</span></div>`;
  $('#panel').innerHTML = `<div class="setpage"><section><h2>Theme</h2><div class="themes">${THEMES.map(([id, n, u, c]) => `<button class="theme" data-act="theme" data-id="${id}" aria-pressed="${x.theme === id}"><i style="background:linear-gradient(105deg, ${c[0]} 50%, ${c[1]} 50%)"><u style="background:${c[2]}"></u></i><b>${n}</b><small>${u}</small></button>`).join('')}</div></section>
    <div class="setcols"><section><h2>General</h2>
      <div class="opt"><span><b>Display scale</b><small>Adjusts the size of text and controls</small></span><select data-zoom aria-label="Size">${[80, 90, 100, 110, 125, 140].map(z => `<option value="${z}" ${x.zoom === z ? 'selected' : ''}>${z}%</option>`).join('')}</select></div>
      ${on('tray', 'Run in background', 'Closing the window keeps Passband running in the notification area, so routing and shortcuts stay active.')}
      ${on('auto', 'Start with Windows', x.tray ? 'Starts minimized to the notification area' : 'Starts when you sign in')}
      <h2>Browsers</h2><div class="opt"><span><b>Cleanpass extension</b><small>Improves music and effects recorded on websites</small></span><button class="btn" data-act="browser">Set up</button></div></section>
    <section><h2>Global shortcuts</h2>${key('panic', 'Disable all EQ', 'Immediately bypasses EQ on every device')}${key('mute', 'Mute microphone', 'Toggles mute for the default microphone')}<p class="setnote">Scenes and groups have their own shortcuts. Open a scene, or a group in the Mixer, to set them.</p>
      <h2>MIDI controllers</h2>${midiSettings()}
      <h2>Data</h2><div class="opt"><span><b>Backup</b><small>Exports all presets, devices and routing to a file</small></span><span class="keys"><button class="btn" data-act="setout">Export</button><button class="btn" data-act="setin">Restore</button></span></div>
      <div class="opt"><span><b>Reset Passband</b><small>Removes all settings and presets</small></span><button class="btn" data-act="setreset">Reset</button></div></section></div>
    <p class="about">Passband 3.1 by M4TDOA. Audio processing by Equalizer APO.</p></div>`;
}
const getKey = k => (k === 'panic' || k === 'mute' ? S.set[k] : S.keys[k]) || '';
const setKey = (k, v) => { if (k === 'panic' || k === 'mute') S.set[k] = v; else if (v) S.keys[k] = v; else delete S.keys[k]; };
const useKeys = async () => { try { S.badKeys = await call('set_keys', { keys: { ...S.keys, panic: S.set.panic, mute: S.set.mute } }); } catch { S.badKeys = []; } };
const wipe = async json => { S.gone = true; clearTimeout(saveT); await call('save_state', { json }); location.reload(); };
Object.assign(MICACTS, {
  theme: a => { S.set.theme = a.dataset.id; plate(); drawPanel(); save(); },
  setkey: a => { S.catching = a.dataset.k; S.learning = null; call('set_keys', { keys: {} }); drawPanel(); $(`[data-act=setkey][data-k="${a.dataset.k}"]`)?.focus(); },
  nokey: async a => { setKey(a.dataset.k, ''); await useKeys(); drawPanel(); save(); },
  browser: () => browserDlg(),
  setout: async () => { await save(); try { if (await call('export_settings', { json: S.lastSave })) flash('Backup saved.'); } catch (e) { flash(String(e)); } },
  setin: async () => {
    try {
      const t = await call('import_settings'); if (!t) return; let j; try { j = JSON.parse(t); } catch { /* handled below */ }
      if (!j || typeof j !== 'object' || (!j.prof && !j.mics)) return flash('The selected file is not a Passband backup.');
      open(`<h2>Restore this backup?</h2><p>This replaces all current settings and presets.</p>${acts('Restore')}`, { ok: () => { wipe(t); } });
    } catch (e) { flash(String(e)); }
  },
  setreset: () => open(`<h2>Reset all settings?</h2><p>All presets, microphone settings, device names and routing will be deleted. Export a backup first if you want to keep them.</p>${acts('Reset')}`, { ok: () => { wipe('{}'); } }),
});
PA.addEventListener('change', async e => {
  const i = e.target;
  if ('zoom' in i.dataset) { S.set.zoom = +i.value; call('set_zoom', { scale: S.set.zoom / 100 }); save(); }
  if (i.dataset.set === 'tray') { S.set.tray = i.checked; call('set_stay', { on: i.checked }); if (S.set.auto) call('autostart', { on: true }); drawPanel(); drawRail(); save(); }
  if (i.dataset.set === 'auto') { try { S.set.auto = await call('autostart', { on: i.checked }); } catch (x) { flash(String(x)); } drawPanel(); save(); }
});
window.addEventListener('keydown', async e => {
  if (!S.catching) return; e.preventDefault(); e.stopPropagation(); if (e.repeat) return;
  const k = S.catching, done = async () => { S.catching = null; await useKeys(); if (isMix()) drawPanel(); save(); };
  if (e.key === 'Escape') return done();
  if (['Control', 'Shift', 'Alt', 'Meta', 'AltGraph'].includes(e.key)) return;
  const mods = [e.ctrlKey && 'ctrl', e.altKey && 'alt', e.shiftKey && 'shift', e.metaKey && 'super'].filter(Boolean), c = e.code, fn = /^F\d+$/.test(c);
  if (!fn && (!/^(Key[A-Z]|Digit\d|Numpad\w+|Arrow\w+|Insert|Home|End|PageUp|PageDown|Pause|ScrollLock)$/.test(c) || !mods.some(m => m !== 'shift'))) return flash('Use Ctrl, Alt or Win with a letter, number or arrow, or a function key.');
  if (!fn && e.ctrlKey && e.altKey) return flash('Ctrl+Alt is equivalent to AltGr on many keyboards. Choose a different combination.');
  const combo = [...mods, c.toLowerCase()].join('+');
  for (const o of ['panic', 'mute', ...Object.keys(S.keys)]) if (o !== k && getKey(o) === combo) setKey(o, ''); // one combination, one action
  setKey(k, combo); done();
}, true);

/* Groups */
const mixNow = async () => { try { S.strips = await call('mixer'); } catch { /* keep the last known levels */ } };
const sendVol = {}; // one waiting message per application, so a fast slider cannot flood Windows
function applyMember(g, app) {
  (S.joined ||= {})[app] = Date.now(); const x = S.strips.find(q => q.kind === 'app' && q.id === app), h = P.heard(g, app); if (x) Object.assign(x, h);
  sendVol[app] ||= setTimeout(() => { delete sendVol[app]; const now = P.groupOf(S.groups, app); if (now) call('set_volume', { kind: 'app', id: app, ...P.heard(now, app) }).catch(() => {}); }, 25);
}
const later = () => { clearTimeout(saveT); saveT = setTimeout(save, 400); };
function setGroup(g, vol, mute) {
  if (!g) return; if (vol !== undefined) g.vol = Math.round(cl(vol, 0, 1) * 100) / 100; if (mute !== undefined) g.mute = mute;
  for (const a in g.apps) applyMember(g, a); liveGroups(); later();
}
function muteMember(app) { const g = P.groupOf(S.groups, app); if (g.mute) return flash(`${g.name} is muted. Unmute the group first.`); g.apps[app].mute = !g.apps[app].mute; applyMember(g, app); liveEasy(); later(); }
/* Levels changed somewhere else become the level inside the group. Never right after Passband set them itself. */
function settle() {
  for (const g of S.groups) for (const a in g.apps) { const t = S.joined?.[a], x = S.strips.find(q => q.kind === 'app' && q.id === a); if (x && t && Date.now() - t > 1500 && !S.holding && !sendVol[a] && P.adopt(g, a, x)) { later(); liveGroups(); } }
}
async function joinGroup(id, app) {
  await mixNow(); const was = P.groupOf(S.groups, app), x = S.strips.find(q => q.kind === 'app' && q.id === app);
  if (!P.join(S.groups, id, app, x && was?.mute ? { ...x, mute: false } : x)) return;
  applyMember(S.groups.find(g => g.id === id), app); watchApps(); save(); if ($('.easy')) drawEasy();
}
function leaveGroup(app) { const g = P.groupOf(S.groups, app); if (!g) return; const own = g.apps[app]; delete g.apps[app]; if (g.mute && !own.mute) call('set_volume', { kind: 'app', id: app, vol: null, mute: false }).catch(() => {}); watchApps(); save(); if ($('.easy')) drawEasy(); }
/* One control: its keyboard shortcut and, when MIDI is on, its knob or pad. */
function bind(action, label) {
  const k = getKey(action), m = S.midi.map[action], bad = S.badKeys.includes(action);
  return `<div class="bind"><span>${label}${bad ? '<small class="warn">In use by another application</small>' : ''}</span>${P.isFader(action) ? '' : `<span class="keys"><button class="btn" data-act="setkey" data-k="${action}">${S.catching === action ? 'Press keys' : k ? keyName(k) : 'Set shortcut'}</button>${k ? `<button class="x" data-act="nokey" data-k="${action}" aria-label="Remove shortcut">\u00d7</button>` : ''}</span>`}${S.midi.on ? `<span class="keys"><button class="btn" data-act="learn" data-k="${action}">${S.learning === action ? (P.isFader(action) ? 'Move a knob' : 'Press a pad') : m ? P.controlName(m) : 'Assign MIDI'}</button>${m ? `<button class="x" data-act="unlearn" data-k="${action}" aria-label="Remove MIDI control">\u00d7</button>` : ''}</span>` : ''}</div>`;
}
function groupRow(g) {
  const apps = Object.keys(g.apps).sort((a, b) => appName(a).localeCompare(appName(b))), on = !!S.open[g.id];
  return `<div class="snd grp ${on ? 'wide' : ''}" data-group="${g.id}"><div class="main"><span class="stack">${apps.slice(0, 3).map(a => (a === 'system' ? pic('pc') : face(a))).join('') || icon('mixer')}</span>
    <div class="nm"><b title="${esc(g.name)}">${esc(g.name)}</b><small>${apps.length ? esc(apps.map(appName).join(', ')) : 'No applications yet'}</small></div>
    <div class="vol h"><input type="range" min="0" max="100" data-gvol="${g.id}" value="${Math.round(g.vol * 100)}" aria-label="${esc(g.name)} volume"><i class="lv"><u></u></i></div><output></output><button class="ib" data-act="gmute" aria-label="Mute ${esc(g.name)}"></button>
    <button class="share plain" data-act="gadd">Add application</button><button class="ib chev" data-act="gopen" aria-expanded="${on}" aria-label="More options for ${esc(g.name)}" title="More options">${pic('chev')}</button></div>
    ${on ? `<div class="more"><div class="ln"><span>Applications</span><div class="chips2">${apps.map(a => `<span class="chip">${a === 'system' ? pic('pc') : face(a)}${esc(appName(a))}<button data-act="gleave" data-id="${esc(a)}" aria-label="Remove ${esc(appName(a))} from ${esc(g.name)}">\u00d7</button></span>`).join('') || '<small>Applications keep their own level and rejoin the group each time they start.</small>'}</div></div>
      <div class="ln"><span>Controls</span><div class="binds">${S.midi.on ? bind(`gvol:${g.id}`, 'Volume') : ''}${bind(`gup:${g.id}`, 'Volume up')}${bind(`gdn:${g.id}`, 'Volume down')}${bind(`gmute:${g.id}`, 'Mute')}</div></div>
      <div class="ln"><span></span><div class="chips2"><button class="btn" data-act="gname">Rename</button><button class="btn" data-act="gdel">Delete group</button></div></div></div>` : ''}</div>`;
}
function liveGroups() {
  document.querySelectorAll('.grp').forEach(e => {
    const g = S.groups.find(x => x.id === e.dataset.group), i = e.querySelector('[data-gvol]'); if (!g) return; if (S.holding !== i) i.value = Math.round(g.vol * 100);
    i.style.setProperty('--p', `${i.value}%`); e.querySelector('output').textContent = `${i.value}%`;
    e.querySelector('.lv u').style.transform = `scaleX(${g.mute ? 0 : meterX(Math.max(0, ...S.strips.filter(x => x.kind === 'app' && !x.mute && Object.hasOwn(g.apps, x.id)).map(x => x.peak)))})`;
    const m = e.querySelector('[data-act=gmute]'); if (m.dataset.on !== String(g.mute)) { m.dataset.on = g.mute; m.innerHTML = pic(g.mute ? 'off' : 'on'); m.setAttribute('aria-pressed', g.mute); m.title = g.mute ? 'Unmute' : 'Mute'; } e.classList.toggle('quiet', g.mute);
  });
}
const groupAt = a => S.groups.find(g => g.id === a.closest('.grp').dataset.group);
function groupDlg(g, app) {
  open(`<h2>${g ? 'Rename group' : 'New group'}</h2><p>${g ? 'The name appears in the Mixer.' : 'The applications in a group share one volume slider and mute button.'}</p><input class="num" id="gname" maxlength="20" aria-label="Group name" placeholder="For example, Music" value="${esc(g?.name || '')}">${acts(g ? 'Rename' : 'Create group')}`, { ok: () => {
    const n = $('#gname').value.trim(); if (!n) { $('#gname').focus(); return false; }
    if (g) { g.name = n; drawEasy(); save(); return; }
    const id = P.newId([...S.groups, ...S.scenes].map(x => x.id)); S.groups.push({ id, name: n, vol: 1, mute: false, apps: {} }); S.open[id] = true; if (app) joinGroup(id, app); else { drawEasy(); save(); }
  } }); $('#gname').focus();
}
const forget = async id => { for (const o of [S.keys, S.midi.map]) for (const a in o) if (a.endsWith(`:${id}`)) delete o[a]; await useKeys(); };
Object.assign(MICACTS, {
  gnew: () => groupDlg(), gname: a => groupDlg(groupAt(a)), gopen: a => { const g = groupAt(a); S.open[g.id] = !S.open[g.id]; drawEasy(); },
  gmute: a => { const g = groupAt(a); setGroup(g, undefined, !g.mute); }, gleave: a => leaveGroup(a.dataset.id),
  gadd: a => { const g = groupAt(a); pickDlg(false, x => joinGroup(g.id, x.id)); },
  gdel: a => { const g = groupAt(a); open(`<h2>Delete ${esc(g.name)}?</h2><p>The applications keep their current volume.</p>${acts('Delete group')}`, { ok: () => { for (const x of Object.keys(g.apps)) leaveGroup(x); S.groups = S.groups.filter(x => x !== g); forget(g.id).then(save); watchApps(); drawEasy(); } }); },
});

/* Scenes */
async function snapshot(parts) {
  const o = {}, has = k => parts.includes(k);
  if (has('eq')) o.eq = Object.fromEntries(Object.entries(S.prof).map(([g, d]) => [g, P.safeDevice(S.armed && g === S.cur && S.trial ? S.good : d)]));
  if (has('mic')) o.mic = Object.fromEntries(Object.entries(S.mics).map(([g, m]) => [g, P.bareMic(m)]));
  if (has('route')) o.route = P.bareDesk(S.desk);
  if (has('vol')) {
    await mixNow(); const lv = k => Object.fromEntries(S.strips.filter(x => x.kind === k && !(k === 'app' && P.groupOf(S.groups, x.id))).map(x => [x.id, { vol: x.vol, mute: x.mute }]));
    o.vol = { groups: Object.fromEntries(S.groups.map(g => [g.id, { vol: g.vol, mute: g.mute, apps: clone(g.apps) }])), apps: lv('app'), outs: lv('out'), ins: lv('in') };
  }
  if (has('dev')) o.dev = Object.fromEntries(Object.entries(nowDev()).filter(([, v]) => v));
  return o;
}
/* Returns the names of devices that are not connected. */
async function restore(p) {
  p = clone(p); const gone = []; if (S.armed) disarm(false); if (S.monitor) monitor(false);
  if (p.dev) {
    for (const k of ['out', 'in']) { const l = k === 'out' ? S.devs : S.inputs, id = p.dev[k]; if (!id || id === nowDev()[k]) continue; if (l.some(d => d.guid === id)) await call('default_device', { guid: id, input: k === 'in' }).catch(() => gone.push(l.find(d => d.guid === id).name)); else gone.push(S.alias[id] || (k === 'out' ? 'the saved output' : 'the saved microphone')); }
    await poll().catch(() => {});
  }
  if (p.eq) for (const g in p.eq) { if (S.prof[g]) (past[g] ||= []).push(clone(S.prof[g])); S.prof[g] = p.eq[g]; }
  if (p.mic) for (const g in p.mic) { const was = S.mics[g]; if (was) (past[g] ||= []).push(clone(was)); S.mics[g] = { ...p.mic[g], slot: was?.slot ?? null }; if (S.mics[g].on && !takeSlot(g)) S.mics[g].on = false; }
  if (p.route) S.desk = R.cleanDesk(p.route);
  if (p.vol) {
    P.recallGroups(S.groups, p.vol.groups); for (const g of S.groups) for (const a in g.apps) applyMember(g, a);
    await mixNow(); for (const [k, l] of [['app', p.vol.apps], ['out', p.vol.outs], ['in', p.vol.ins]]) for (const id in l || {}) if (S.strips.some(x => x.kind === k && x.id === id) && !(k === 'app' && P.groupOf(S.groups, id))) call('set_volume', { kind: k, id, ...l[id] }).catch(() => {});
  }
  S.sel = -1; plate(); drawAll(); if (p.route || p.dev) applyDesk(); else { pushMics(); send(); } if (isMic()) watchMic(); save(); return gone;
}
let sceneQ = Promise.resolve();
const inTurn = f => (sceneQ = sceneQ.then(f).catch(e => flash(String(e)))); // quick presses run one after the other
const useScene = (c, auto) => inTurn(async () => {
  const before = await snapshot(Object.keys(c.parts)); if (!auto) { S.autoOn = null; S.before = { name: c.name, parts: before }; }
  const gone = await restore(c.parts); S.lastScene = c.id; if (isMix()) drawPanel();
  flash(`${auto ? `${appName(auto)} started. ` : ''}Switched to ${c.name}.${gone.length ? ` Not connected: ${gone.join(', ')}.` : ''}`); return before;
});
function askScene(name) { const c = P.findScene(S.scenes, name); if (c) useScene(c); else flash(`There is no scene named ${name}.`); }
const trayScenes = () => call('tray_scenes', { scenes: S.scenes.map(c => [c.id, c.name]) }).catch(() => {});
const watchApps = () => { const on = S.groups.some(g => Object.keys(g.apps).length) || S.scenes.some(c => c.auto); if (!on) S.playing = null; return call('watch_apps', { on }).catch(() => {}); };
function onApps(now) {
  const a = P.arrivals(S.playing, now), first = !S.playing; S.playing = now;
  for (const id of a.closed) if (S.joined) delete S.joined[id];
  for (const id of a.more) { const g = P.groupOf(S.groups, id); if (g) applyMember(g, id); }
  if (first) return; // what was already open when Passband started does not switch scenes
  const over = S.autoOn; if (over && a.closed.includes(over.app)) { S.autoOn = null; if (over.back) inTurn(async () => { await restore(over.before); S.lastScene = over.was; if (isMix()) drawPanel(); flash(`${appName(over.app)} closed. The previous setup is restored.`); }); }
  const c = S.scenes.find(x => x.auto && a.opened.includes(x.auto.app)); if (!c) return;
  const was = S.lastScene, app = c.auto.app; useScene(c, app).then(b => { if (b && S.playing.some(x => x[0] === app)) S.autoOn = { app, back: c.auto.back, was: over && S.autoOn === over ? over.was : was, before: over && S.autoOn === over ? over.before : b }; });
}
const says = p => P.PARTS.filter(([k]) => p[k]).map(x => x[1]).join(', ');
function sceneDlg(c) {
  const have = c ? Object.keys(c.parts) : P.PARTS.map(x => x[0]);
  open(`<h2>${c ? `Update ${esc(c.name)}` : 'Save scene'}</h2><p>${c ? 'Replaces the saved setup with the current one.' : 'Saves the current setup. Choose what the scene changes when you switch to it.'}</p>${c ? '' : '<input class="num" id="sname" maxlength="24" aria-label="Scene name" placeholder="For example, Gaming">'}
    <div class="parts">${P.PARTS.map(([k, n, u]) => `<label class="opt"><span><b>${n}</b><small>${u}</small></span><span class="switch"><input type="checkbox" data-part="${k}" ${have.includes(k) ? 'checked' : ''}><span class="track"></span></span></label>`).join('')}</div><p id="smsg" role="alert"></p>${acts(c ? 'Update scene' : 'Save scene')}`, { ok: () => {
    const n = c ? c.name : $('#sname').value.trim(), parts = [...dlg.querySelectorAll('[data-part]:checked')].map(i => i.dataset.part);
    if (!n) { $('#sname').focus(); return false; } const name = P.sceneName(n), twin = S.scenes.find(x => x !== c && x.name.toLowerCase() === name.toLowerCase());
    if (!parts.length || twin) { $('#smsg').textContent = twin ? 'Another scene has this name.' : 'Select at least one part.'; return false; }
    inTurn(async () => { const p = P.cleanParts(await snapshot(parts)); if (c) c.parts = p; else { c = { id: P.newId([...S.groups, ...S.scenes].map(x => x.id)), name, parts: p, auto: null }; S.scenes.push(c); } S.lastScene = c.id; trayScenes(); save(); if (isMix()) drawPanel(); flash(`${name} saved.`); });
  } }); $('#sname')?.focus();
}
function drawScenes() {
  const full = S.scenes.length >= P.MAX_SCENES, top = $('.scpage')?.scrollTop || 0;
  $('#panel').innerHTML = `<div class="scpage"><div class="top"><p>${S.scenes.length ? 'Switch here, from the notification area, or with a shortcut.' : ''}</p>${S.before ? `<button class="btn" data-act="sceneback">Undo switch to ${esc(S.before.name)}</button>` : ''}${S.scenes.length ? `<button class="btn main" data-act="scenenew" ${full ? 'disabled' : ''}>Save current setup</button>` : ''}</div>
    ${S.scenes.map(c => { const on = !!S.open[c.id]; return `<div class="sc ${S.lastScene === c.id ? 'lit' : ''}" data-scene="${c.id}"><div class="main"><div class="nm"><b>${esc(c.name)}</b><small>${esc(says(c.parts))}${c.auto ? `. Starts with ${esc(appName(c.auto.app))}` : ''}</small></div>${getKey(`scene:${c.id}`) ? `<kbd>${keyName(getKey(`scene:${c.id}`))}</kbd>` : ''}<button class="btn" data-act="scene" data-id="${c.id}">Switch</button><button class="ib chev" data-act="sceneopen" aria-expanded="${on}" aria-label="More options for ${esc(c.name)}" title="More options">${pic('chev')}</button></div>
      ${on ? `<div class="more"><div class="ln"><span>Controls</span><div class="binds">${bind(`scene:${c.id}`, 'Switch to this scene')}</div></div>
        <div class="ln"><span>Switch automatically</span><div class="chips2">${c.auto ? `<span class="chip">${face(c.auto.app)}${esc(appName(c.auto.app))}<button data-act="sceneoff" aria-label="Stop switching automatically">\u00d7</button></span>` : ''}<button class="btn" data-act="sceneapp">${c.auto ? 'Change' : 'Choose an application'}</button><small>${c.auto ? '' : 'Switches to this scene when the application starts playing audio.'}</small></div></div>
        ${c.auto ? `<label class="ln switch"><span>Restore afterwards</span><input type="checkbox" data-back ${c.auto.back ? 'checked' : ''}><i class="track"></i><small>Returns to the previous setup when ${esc(appName(c.auto.app))} closes.</small></label>` : ''}
        <div class="ln"><span>Stream Deck or script</span><div class="chips2"><button class="btn" data-act="scenecmd">Copy command</button><small>Paste it into a System: Open action, or run it from a script.</small></div></div>
        <div class="ln"><span></span><div class="chips2"><button class="btn" data-act="sceneupd">Update from current setup</button><button class="btn" data-act="scenename">Rename</button><button class="btn" data-act="scenedel">Delete</button></div></div></div>` : ''}</div>`; }).join('') || `<div class="blank"><h2>No scenes yet</h2><p>Set up your EQ, microphone and mixer for one activity, such as gaming or a call, then save it as a scene. One click brings all of it back.</p><button class="btn main" data-act="scenenew">Save current setup</button></div>`}</div>`;
  $('.scpage').scrollTop = top;
}
const sceneAt = a => S.scenes.find(c => c.id === a.closest('.sc').dataset.scene);
Object.assign(MICACTS, {
  scene: a => useScene(S.scenes.find(c => c.id === a.dataset.id)), scenenew: () => sceneDlg(), sceneupd: a => sceneDlg(sceneAt(a)), sceneopen: a => { const c = sceneAt(a); S.open[c.id] = !S.open[c.id]; drawScenes(); },
  sceneback: () => inTurn(async () => { const b = S.before; S.before = null; S.lastScene = null; await restore(b.parts); flash('The previous setup is restored.'); }),
  sceneoff: a => { sceneAt(a).auto = null; watchApps(); save(); drawScenes(); },
  sceneapp: a => { const c = sceneAt(a); pickDlg(false, x => { for (const o of S.scenes) if (o.auto?.app === x.id) o.auto = null; c.auto = { app: x.id, back: c.auto?.back ?? true }; watchApps(); save(); drawScenes(); }); },
  scenecmd: async a => { const c = sceneAt(a), t = `"${await call('program_path')}" --scene "${c.name}"`; navigator.clipboard.writeText(t).then(() => flash('Command copied.'), () => flash(t)); },
  scenename: a => { const c = sceneAt(a); open(`<h2>Rename scene</h2><p>Update any Stream Deck buttons or scripts that use the old name.</p><input class="num" id="sname" maxlength="24" aria-label="Scene name" value="${esc(c.name)}"><p id="smsg" role="alert"></p>${acts('Rename')}`, { ok: () => { const n = $('#sname').value.trim() && P.sceneName($('#sname').value); if (!n) return false; if (S.scenes.some(x => x !== c && x.name.toLowerCase() === n.toLowerCase())) { $('#smsg').textContent = 'Another scene has this name.'; return false; } c.name = n; trayScenes(); save(); drawScenes(); } }); },
  scenedel: a => { const c = sceneAt(a); open(`<h2>Delete ${esc(c.name)}?</h2><p>Your current settings do not change.</p>${acts('Delete scene')}`, { ok: () => { S.scenes = S.scenes.filter(x => x !== c); forget(c.id).then(save); trayScenes(); watchApps(); drawScenes(); } }); },
});

/* Loudness */
const loudFrom = () => { const [k, id] = S.loudOf.split('|'); return { kind: k, id }; };
function drawLoud() {
  const opt = (v, t) => `<option value="${esc(v)}" ${S.loudOf === v ? 'selected' : ''}>${esc(t)}</option>`;
  $('#panel').innerHTML = `<div class="loud"><div class="loudbar"><label>Measure <select id="lsrc">${opt('out|default', 'What you hear')}${vis(S.inputs).map(d => opt(`in|${d.guid}`, `${d.name}, as others hear it`)).join('')}${vis(S.devs).filter(d => !d.isDefault).map(d => opt(`out|${d.guid}`, `Output: ${d.name}`)).join('')}</select></label><label>Target <select id="laim">${P.TARGETS.map(([k, n, v]) => `<option value="${k}" ${S.aim === k ? 'selected' : ''}>${n}, \u2212${-v} LUFS</option>`).join('')}</select></label><span class="grow"></span><button class="btn" data-act="loudreset">Reset</button><button class="btn main" data-act="loudgo"></button></div>
    <div class="loudmain"><div class="loudnow"><span>Overall loudness</span><output id="lint"></output><p id="lsay" role="status"></p></div><dl>${[['lmom', 'Momentary', 'Last 0.4 seconds'], ['lsho', 'Short-term', 'Last 3 seconds'], ['lpk', 'Highest peak', 'Keep below \u22121 dBFS'], ['lsec', 'Elapsed', 'Silence does not affect the result']].map(([i, n, u]) => `<div><dt>${n}</dt><dd id="${i}"></dd><small>${u}</small></div>`).join('')}</dl></div>
    <div class="graph lgraph" id="lgraph"></div><p class="setnote">Overall loudness is what streaming services adjust to. Play or speak as usual for at least a minute for a reliable result. Measurement continues on other pages until you stop it.</p></div>`;
  liveLoud();
}
async function liveLoud() {
  let r; try { r = S.loud = await call('loud_read'); } catch { return; } if (!$('.loud')) return;
  const lu = v => (v === null || v === undefined ? '\u2013' : v.toFixed(1).replace('-', '\u2212')), aim = P.TARGETS.find(t => t[0] === S.aim)[2], put = (i, t) => { const e = $(`#${i}`); if (e.textContent !== t) e.textContent = t; }, fail = r.on && r.state && r.state !== 'on';
  put('lint', `${lu(r.integrated)}${r.integrated === null || r.integrated === undefined ? '' : ' LUFS'}`); put('lmom', lu(r.momentary)); put('lsho', lu(r.short)); put('lpk', r.peak === null || r.peak === undefined ? '\u2013' : lu(r.peak)); put('lsec', `${Math.floor(r.secs / 60)}:${String(r.secs % 60).padStart(2, '0')}`);
  const [t, tone] = P.verdict(r.integrated, aim), s = $('#lsay'); put('lsay', fail ? r.state : t || (r.on ? 'Waiting for audio.' : 'Select Start to measure.')); s.className = fail ? 'warn' : tone;
  $('#lpk').classList.toggle('warn', r.peak > -1); const b = $('[data-act=loudgo]'); if (b.dataset.on !== String(r.on)) { b.dataset.on = r.on; b.textContent = r.on ? 'Stop' : 'Start'; }
  const sig = JSON.stringify([r.history?.length, r.history?.at(-1), r.history?.[0], aim, innerWidth, innerHeight]); if (sig === S.loudSig && $('#lgraph svg')) return; S.loudSig = sig;
  const g = $('#lgraph'), W = g.clientWidth, H = g.clientHeight, x = i => 44 + i / 179 * (W - 58), y = v => 12 + (-v) / 48 * (H - 34), h = r.history || []; let d = '', pen = false;
  h.forEach((v, i) => { if (v === null) { pen = false; return; } d += `${pen ? 'L' : 'M'}${x(i + 180 - h.length).toFixed(1)} ${y(Math.max(-48, Math.min(0, v))).toFixed(1)}`; pen = true; });
  g.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Short-term loudness over the last three minutes">${[-10, -20, -30, -40].map(v => `<path class="grid" d="M44 ${y(v)}H${W - 14}"/><text x="36" y="${y(v) + 4}" text-anchor="end">\u2212${-v}</text>`).join('')}<rect class="aim" x="44" width="${Math.max(0, W - 58)}" y="${y(aim + 1)}" height="${y(aim - 1) - y(aim + 1)}"/><path class="line" d="${d}"/><text class="key" x="${W - 20}" y="${y(aim + 1) - 6}" text-anchor="end">Target \u2212${-aim} LUFS</text><text x="44" y="${H - 7}">3 minutes ago</text><text x="${W - 14}" y="${H - 7}" text-anchor="end">Now</text></svg>${h.some(v => v !== null) ? '' : `<p class="hint">${r.on ? 'Short-term loudness appears here.' : ''}</p>`}`;
}
Object.assign(MICACTS, { loudgo: async () => { await call(S.loud?.on ? 'loud_stop' : 'loud_start', S.loud?.on ? undefined : { source: loudFrom() }); liveLoud(); }, loudreset: async () => { await call('loud_reset'); liveLoud(); } });
PA.addEventListener('change', async e => {
  const i = e.target; if (i.id === 'laim') { S.aim = i.value; i.blur(); liveLoud(); save(); }
  if (i.id === 'lsrc') { S.loudOf = i.value; i.blur(); if (S.loud?.on) await call('loud_start', { source: loudFrom() }); else await call('loud_reset'); liveLoud(); }
  if ('back' in i.dataset) { sceneAt(i).auto.back = i.checked; save(); }
  if ('midi' in i.dataset) { S.midi.on = i.checked; S.learning = null; await useMidi(); drawPanel(); save(); }
});

/* Actions from shortcuts, the notification area and MIDI */
async function act(a) {
  const [k, id] = a.split(':'), g = S.groups.find(x => x.id === id);
  if (k === 'scene') { const c = S.scenes.find(x => x.id === id); if (c) useScene(c); }
  else if (k === 'gmute' && g) setGroup(g, undefined, !g.mute);
  else if ((k === 'gup' || k === 'gdn') && g) setGroup(g, g.vol + (k === 'gup' ? 0.05 : -0.05), k === 'gup' ? false : undefined);
  else if (k === 'micmute' || k === 'outmute') { await mixNow(); const s = S.strips.find(x => x.kind === (k === 'micmute' ? 'in' : 'out') && x.main); if (s) { await call('set_volume', { kind: s.kind, id: s.id, vol: null, mute: !s.mute }); if (k === 'micmute') flash(s.mute ? 'Microphone unmuted.' : 'Microphone muted.'); } }
}
const useMidi = async () => { try { S.pads = await call('midi', { on: S.midi.on }); } catch { S.pads = []; } };
const knob = {};
async function onMidi(l) {
  if (S.learning) {
    const hit = l.find(([c]) => !P.isFader(S.learning) || !c.startsWith('note')); if (!hit) return;
    for (const a in S.midi.map) if (S.midi.map[a] === hit[0]) delete S.midi.map[a];
    S.midi.map[S.learning] = hit[0]; knob[S.learning] = { down: true }; S.learning = null; drawPanel(); save(); return;
  }
  for (const [c, v] of l) for (const a in S.midi.map) if (S.midi.map[a] === c) {
    const k = (knob[a] ||= {}); if (!P.isFader(a)) { if (c.startsWith('note') || P.pressed(k, v)) act(a); continue; }
    if (a === 'outvol') { if (!S.strips.length || Date.now() - (S.outAt || 0) > 2000) await mixNow(); S.outAt = Date.now(); const s = S.strips.find(x => x.kind === 'out' && x.main); if (s && P.pickup(k, v, s.vol)) { s.vol = v; call('set_volume', { kind: 'out', id: s.id, vol: v, mute: null }); } }
    else { const g = S.groups.find(x => `gvol:${x.id}` === a); if (g && P.pickup(k, v, g.vol)) setGroup(g, v); }
  }
}
const midiSettings = () => `<label class="opt"><span><b>Use MIDI controllers</b><small>${S.midi.on ? (S.pads.length ? esc(S.pads.map(([n, ok]) => (ok ? n : `${n} (in use by another application)`)).join(', ')) : 'No controller connected') : 'Control volumes, mutes and scenes with knobs and pads'}</small></span><span class="switch"><input type="checkbox" data-midi ${S.midi.on ? 'checked' : ''}><span class="track"></span></span></label>${S.midi.on ? `<div class="binds">${bind('outvol', 'Main volume')}${bind('outmute', 'Mute main output')}${bind('micmute', 'Mute microphone')}</div>` : ''}`;
Object.assign(MICACTS, { learn: a => { S.learning = S.learning === a.dataset.k ? null : a.dataset.k; drawPanel(); }, unlearn: a => { delete S.midi.map[a.dataset.k]; drawPanel(); save(); } });
T.event.listen('action', e => act(e.payload)); T.event.listen('scene', e => askScene(e.payload)); T.event.listen('apps', e => onApps(e.payload)); T.event.listen('midi', e => onMidi(e.payload));

/* Hold to arm */
let hold = 0;
function startHold() {
  if (hold || S.armed) return;
  const t0 = performance.now();
  const step = t => {
    const k = Math.min(1, (t - t0) / ARM_MS); document.body.style.setProperty('--arm', k);
    if (k >= 1) { hold = 0; arm(); } else hold = requestAnimationFrame(step);
  };
  hold = requestAnimationFrame(step);
}
function stopHold() { if (!hold) return; cancelAnimationFrame(hold); hold = 0; document.body.style.setProperty('--arm', 0); }
$('#panel').addEventListener('pointerdown', e => { if (e.target.closest('#armbtn') && e.button === 0) startHold(); });
for (const ev of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(ev, stopHold);
document.addEventListener('pointerout', e => { if (e.target.id === 'armbtn') stopHold(); });
window.addEventListener('keydown', e => {
  if (e.target.id === 'armbtn' && (e.key === ' ' || e.key === 'Enter')) { e.preventDefault(); if (!e.repeat) startHold(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.target.matches('.num, textarea')) { e.preventDefault(); undo(); }
  if (e.key === 'Escape' && S.trial) goBack();
});
window.addEventListener('keyup', stopHold);

/* Dialogs */
const dlg = $('#dlg');
function open(html, on) { dlg.innerHTML = `<form method="dialog">${html}</form>`; dlg.showModal(); dlg.onclick = e => { const a = e.target.closest('[data-x]')?.dataset.x; if (a) { e.preventDefault(); if (a === 'close' || on[a]?.() !== false) dlg.close(); } }; dlg.querySelector('form').onsubmit = e => { e.preventDefault(); if (on.ok && on.ok() !== false) dlg.close(); }; }
const acts = (ok, extra = '') => `<div class="acts">${extra}<button type="button" class="btn" data-x="close">Cancel</button><button type="submit" class="btn main">${ok}</button></div>`;
function rawDlg() {
  const m = S.inputs.find(d => d.guid === (isMic() ? S.mic : fedMic()));
  open(`<h2>Use effects in browsers</h2><p>Brave, Chrome and Edge can open the microphone in a raw mode that skips Windows audio effects. Changing how the audio engine is installed on this microphone may resolve this.</p>
    <ol class="steps"><li>In Device Selector, open the <b>Capture devices</b> tab.</li><li>Select <b>${esc(m ? `${m.sys || m.name}, ${m.driver}` : 'your microphone')}</b> so that its row is highlighted.</li><li>Turn on <b>Troubleshooting options</b> and clear <b>Auto</b>.</li><li>Set the installation mode to <b>LFX/GFX</b>, then select OK.</li><li>Restart the computer, then test in the browser.</li></ol>
    <p>If the microphone stops working, change the mode back. If music sounds distorted in the browser, also set up the browser extension.</p>${acts('Open Device Selector', '<button type="button" class="btn left" data-x="ext">Browser extension</button>')}`,
    { ext: () => { setTimeout(browserDlg); }, ok: () => { call('open_setup', { what: 'selector' }).then(v => { if (!v) flash('Device Selector was not opened. It is available in the Start menu as Equalizer APO Device Selector.'); }); } });
}
function browserDlg() {
  open(`<h2>Cleanpass extension</h2><p>Browsers filter microphones for speech, which distorts music. This extension turns those filters off on the sites you choose. It works in all Chromium-based browsers. For Firefox, see the Passband website.</p>
    <ol class="steps"><li>Select <b>Open extension folder</b>. Passband saves the extension in Documents, under Passband.</li><li>In the browser, open the extensions page and turn on <b>Developer mode</b>.</li><li>Select <b>Load unpacked</b> and choose the <b>Browser extension</b> folder.</li><li>Open the website you record on, select the Cleanpass icon in the extensions menu, and turn it on for that site.</li><li>Reload the website.</li></ol>
    <p>Turn it off for calls without headphones. Websites may still compress recordings after they are sent.</p>${acts('Open extension folder')}`,
    { ok: () => { call('browser_extension').then(p => flash(`Saved in ${p}`)).catch(e => flash(String(e))); } });
}
function saveDlg() {
  open(`<h2>Save as preset</h2><p>Saves the current curve as a preset for any output device.</p><input class="num" id="pname" maxlength="28" aria-label="Preset name" placeholder="Name">${acts('Save preset')}`, {
    ok: () => { const n = $('#pname').value.trim(); if (!n) { $('#pname').focus(); return false; }
      const t = clone(dev()); mergeTone(t); const id = 'm' + Date.now(); S.mine.push({ id, name: n, bands: t.bands });
      edit(d => { d.bands = t.bands; for (const k in d.tone) d.tone[k] = 0; d.preset = id; }, { step: true }); drawPanel(); refresh(); drawRail(); } });
}
function importDlg() {
  open(`<h2>Import EQ settings</h2><p>Paste a ParametricEQ file from AutoEq, Room EQ Wizard or Equalizer APO. This replaces the current bands. Press Ctrl+Z to undo.</p>
    <textarea id="txt" spellcheck="false" placeholder="Preamp: -6.2 dB&#10;Filter 1: ON PK Fc 105 Hz Gain 4.5 dB Q 0.70"></textarea><p id="imsg" role="alert"></p><input type="file" id="file" accept=".txt" hidden>${acts('Import', '<button type="button" class="btn left" data-x="file">Browse</button>')}`, {
    file: () => { $('#file').click(); return false; },
    ok: () => {
      const r = E.parseText($('#txt').value);
      if (!r.bands.length) { $('#imsg').textContent = 'No valid filters found. Check that the text matches the expected format.'; return false; }
      edit(d => { d.bands = r.bands; if (!S.armed) for (const b of d.bands) b.g = cl(b.g, -lim(), lim()); d.pre = d.guard ? 0 : cl(r.pre, -30, 6); for (const k in d.tone) d.tone[k] = 0; touched(d); }, { step: true });
      drawPanel(); refresh(); drawRail(); flash(`Imported ${r.bands.length} ${r.bands.length === 1 ? 'band' : 'bands'}.${r.skipped ? ` Skipped ${r.skipped} ${r.skipped === 1 ? 'line' : 'lines'} that are not supported.` : ''}`);
    } });
  $('#file').onchange = async e => { const f = e.target.files[0]; if (f) $('#txt').value = await f.text(); };
}
function exportDlg() {
  open(`<h2>Export EQ settings</h2><p>Compatible with Equalizer APO, Peace and most parametric equalizers.</p><textarea id="txt" readonly spellcheck="false"></textarea>${acts('Copy text')}`, { ok: () => { navigator.clipboard.writeText($('#txt').value).then(() => flash('Settings copied.'), () => flash('Could not copy. Select the text and press Ctrl+C.')); } });
  const r = E.resolve(dev(), S.armed, rate());
  $('#txt').value = [`Preamp: ${r.pre.toFixed(2)} dB`, ...r.filters.map(E.filterLine)].join('\n');
}
function copyDlg() {
  open(`<h2>Copy to another device</h2><p>Replaces all EQ settings on the selected device.</p><select id="to" aria-label="Output">${vis(S.devs).filter(d => d.guid !== S.cur).map(d => `<option value="${esc(d.guid)}">${esc(d.name)}, ${esc(d.driver)}</option>`).join('')}</select>${acts('Copy settings')}`, {
    ok: () => { const g = $('#to').value; if (S.prof[g]) (past[g] ||= []).push(clone(S.prof[g])); const c = clone(dev()); delete c.last; S.prof[g] = c; drawRail(); queue(); flash('Settings copied.'); } });
}

/* Shell */
document.querySelectorAll('.modes button').forEach((b, i, all) => {
  b.onclick = () => setMode(b.dataset.mode);
  b.onkeydown = e => { const k = { ArrowRight: 1, ArrowLeft: -1 }[e.key]; if (k) { const l = [...all].filter(x => !x.hidden), n = l[(l.indexOf(b) + k + l.length) % l.length]; n.focus(); n.click(); } };
});
$('#on').onchange = e => { if (isMic()) return micOn(e.target.checked); edit(d => { d.on = e.target.checked; }, { step: true }); if (!dev().on && S.armed) disarm(); drawHead(); drawRail(); refresh(); };
$('#monbtn').addEventListener('click', () => monitor(!S.monitor));
$('#mics').addEventListener('click', e => { const b = e.target.closest('.dev'); if (b) pickMic(b.dataset.guid); });
document.querySelector('.rail').addEventListener('click', e => { const p = e.target.closest('[data-page]')?.dataset.page; if (p) openPage(p); });
$('#devices').addEventListener('click', e => { const b = e.target.closest('.dev'); if (b) pick(b.dataset.guid); });
$('#notices').addEventListener('click', async e => {
  const a = e.target.closest('[data-act]')?.dataset.act; if (!a) return;
  if (a === 'engine') {
    if (S.engine) return;
    S.engine = [S.status?.bundled ? 'prepare' : 'download', 0]; S.engineErr = null; drawNotices();
    try { await call('install_engine'); } catch (x) { S.engineErr = String(x); }
    S.engine = null; await poll().catch(() => {}); drawNotices();
  } else if (a === 'keep') keepLevel(); else if (a === 'rawok') { S.set.rawok = true; drawNotices(); save(); } else if (a === 'rawfix') rawDlg(); else if (a === 'back') goBack();
  else if (a === 'mute') { try { await call('mute_others', { mute: true }); await poll(); flash('Other settings are disabled. A backup was saved as config.before-passband.txt in the Equalizer APO config folder.'); } catch (x) { flash(String(x)); } }
  else if (!(await call('open_setup', { what: a }))) flash(a === 'selector' ? 'Device Selector was not opened. It is available in the Start menu as Equalizer APO Device Selector.' : 'The browser could not be opened. Equalizer APO is available on SourceForge.');
});
$('#author').onclick = () => call('open_setup', { what: 'author' });
const win = T.window.getCurrentWindow();
$('#wmin').onclick = () => win.minimize(); $('#wmax').onclick = () => win.toggleMaximize();
$('#wclose').onclick = async () => { clearTimeout(saveT); disarm(); await save(); win.close(); };

T.event.listen('peak', e => {
  const l = $('.level'); if (!l) return; const v = cl(e.payload, 0, 1);
  l.firstElementChild.style.transform = `scaleX(${v <= 0.001 ? 0 : cl(1 + 20 * Math.log10(v) / 60, 0, 1)})`; l.classList.toggle('full', v >= 0.99);
});
T.event.listen('engine', e => { if (S.engine) { S.engine = e.payload; drawNotices(); } });
T.event.listen('mic', e => { S.mm = e.payload; drawMicLive(); });
T.event.listen('muted', e => { flash(e.payload ? 'Microphone muted.' : 'Microphone unmuted.'); checkMute(); });
T.event.listen('hidden', () => { if (S.armed) disarm(); if (S.watching) leaveMic(); });
T.event.listen('vst', e => pluginChanged(e.payload[0], e.payload[1]));
T.event.listen('panic', () => {
  if (S.armed) disarm(false);
  for (const g in S.prof) S.prof[g].on = false;
  plate(); drawAll(); send(); flash('All EQ is disabled. Re-enable it on each device as needed.');
});

async function poll() {
  const [st, ds, ins] = await Promise.all([call('status'), call('devices'), call('inputs')]);
  for (const d of [...ds, ...ins]) { d.sys = d.name; d.name = S.alias[d.guid] || d.sys; }
  const was = JSON.stringify(nowDev()), changed = JSON.stringify([st, ds, ins]) !== JSON.stringify([S.status, S.devs, S.inputs]);
  S.inputs = ins;
  if (isMic() && !ins.some(d => d.guid === S.mic)) { S.page = 'out'; if (S.mode === 'plugins') S.mode = 'expert'; leaveMic(); }
  const rehook = st.installed && !st.connected;
  S.status = st; S.devs = ds;
  if (S.ready && was !== JSON.stringify(nowDev()) && S.desk.src.some(x => x.kind !== 'off')) applyDesk(); // a new default can open or close a loop
  if (changed && S.page === 'devices') loadDevices();
  if (S.page === 'out' && !vis(ds).some(d => d.guid === S.cur) && vis(ds).length) S.cur = null;
  if (!S.cur || !ds.some(d => d.guid === S.cur)) {
    if (S.armed) disarm(false);
    S.cur = (vis(ds).find(d => d.isDefault) || vis(ds)[0] || ds[0])?.guid || null;
    if (S.cur) { ensure(S.cur); call('meter', { guid: S.cur }); }
    plate(); drawAll();
  } else if (changed) { drawRail(); drawHead(); drawNotices(); drawFoot(); }
  if (rehook) queue();
}
(async () => {
  try {
    const j = JSON.parse(await call('load_state') || '{}');
    for (const g in j.prof || {}) {
      const c = E.cleanDevice(j.prof[g]);
      c.amp = c.sub = 0; for (const b of c.bands) b.g = cl(b.g, -E.LIMIT.normal, E.LIMIT.normal);
      const l = j.prof[g].last; if (l) { const x = E.cleanDevice(l); c.last = { amp: x.amp, sub: x.sub, bands: x.bands }; }
      S.prof[g] = c;
    }
    S.mine = (Array.isArray(j.mine) ? j.mine : []).map(m => ({ id: String(m.id).replace(/\W/g, ''), name: String(m.name).slice(0, 28), bands: (m.bands || []).map(E.cleanBand) }));
    if (j.mode === 'expert') S.mode = 'expert';
    S.cur = j.cur || null;
    for (const g in j.mics || {}) S.mics[g] = M.cleanMic(j.mics[g]);
    S.desk = R.cleanDesk(j.desk || j.feed); S.mixTab = ['routing', 'loudness'].includes(j.mixTab) ? j.mixTab : 'volumes';
    S.scenes = P.cleanScenes(j.scenes, S.desk.scenes); S.desk.scenes = []; S.groups = P.cleanGroups(j.groups); if (P.TARGETS.some(t => t[0] === j.aim)) S.aim = j.aim;
    const ids = [...S.scenes, ...S.groups].map(x => x.id); S.keys = P.prune(P.cleanBinds(j.keys, P.KEYS), ids); S.midi = { on: !!j.midi?.on, map: P.prune(P.cleanBinds(j.midi?.map, P.CONTROL), ids) };
    for (const [k, t] of [['shown', 'boolean'], ['alias', 'string']]) for (const g in j[k] || {}) if (typeof j[k][g] === t) S[k][g] = j[k][g];
    for (const g of Object.keys(j.known || {}).slice(-60)) { const k = j.known[g]; if (k && typeof k.name === 'string') S.known[g] = { name: k.name.slice(0, 80), ...(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(k.icon || '') ? { icon: k.icon } : {}) }; }
    S.pins = (Array.isArray(j.pins) ? j.pins : []).filter(p => typeof p === 'string').slice(0, 20);
    const q = j.set || {}; if (THEMES.some(t => t[0] === q.theme)) S.set.theme = q.theme; if (q.zoom >= 80 && q.zoom <= 140) S.set.zoom = q.zoom; if (typeof q.tray === 'boolean') S.set.tray = q.tray; for (const k of ['panic', 'mute']) if (typeof q[k] === 'string') S.set[k] = q[k];
    S.mic = j.mic || null; S.boot = j.page;
  } catch { /* unreadable settings: start fresh */ }
  call('set_stay', { on: S.set.tray }); if (S.set.zoom !== 100) call('set_zoom', { scale: S.set.zoom / 100 });
  call('autostart', { on: null }).then(v => { S.set.auto = v; }).catch(() => {}); await useKeys();
  if (S.cur) call('meter', { guid: S.cur });
  plate(); await poll();
  if (S.boot === 'mic' && S.inputs.some(d => d.guid === S.mic)) pickMic(S.mic); else if (['mix', 'devices', 'scenes', 'settings'].includes(S.boot)) openPage(S.boot); else drawAll();
  S.ready = true;
  if (S.desk.src.some(x => x.kind !== 'off')) applyDesk();
  pushMics();
  watchApps(); trayScenes(); if (S.midi.on) useMidi();
  call('wanted_scene').then(n => { if (n) askScene(n); }).catch(() => {});
  requestAnimationFrame(() => document.body.classList.add('settled'));
  setInterval(() => poll().catch(() => {}), 3000);
  new ResizeObserver(() => drawGraph()).observe($('#graph'));
})();
window.addEventListener('focus', () => { if (isMic() && !S.watching) watchMic(); });
