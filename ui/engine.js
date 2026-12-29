// Filter maths, presets and the Equalizer APO text. No page code here, so it runs under Node for tests.
// The formulas match Equalizer APO's own BiQuad.cpp, so the curve on screen is the curve you hear.

export const LIMIT = { normal: 15, danger: 30, tone: 10, preamp: 6, amp: 30, sub: 24 };

export const TYPES = [
  ['PK', 'Bell'], ['LSC', 'Low shelf'], ['HSC', 'High shelf'],
  ['HPQ', 'Low cut'], ['LPQ', 'High cut'], ['NO', 'Notch'],
];
export const hasGain = t => t === 'PK' || t === 'LSC' || t === 'HSC';

export const TONES = [
  { id: 'bass', label: 'Bass', hint: '95 Hz', t: 'LSC', f: 95, q: 0.7 },
  { id: 'body', label: 'Low mids', hint: '280 Hz', t: 'PK', f: 280, q: 0.8 },
  { id: 'voice', label: 'Mids', hint: '1.6 kHz', t: 'PK', f: 1600, q: 0.8 },
  { id: 'detail', label: 'Presence', hint: '4.5 kHz', t: 'PK', f: 4500, q: 0.9 },
  { id: 'air', label: 'Treble', hint: '10 kHz', t: 'HSC', f: 10000, q: 0.7 },
];

const b = (t, f, g, q) => ({ on: true, t, f, g, q, ch: 'both' });
export const PRESETS = [
  { id: 'flat', name: 'Flat', hint: 'No adjustment', bands: [] },
  { id: 'bass', name: 'Bass boost', hint: 'Enhanced low frequencies', bands: [b('LSC', 90, 7, 0.7), b('PK', 250, -1.5, 0.9)] },
  { id: 'warm', name: 'Warm', hint: 'Reduced high frequencies', bands: [b('LSC', 160, 3, 0.6), b('PK', 3500, -2, 0.9), b('HSC', 9000, -3, 0.7)] },
  { id: 'bright', name: 'Bright', hint: 'Enhanced high frequencies', bands: [b('PK', 300, -2, 0.8), b('PK', 4000, 2.5, 0.8), b('HSC', 9000, 4, 0.7)] },
  { id: 'steps', name: 'Competitive gaming', hint: 'Emphasizes footsteps', bands: [b('LSC', 110, -5, 0.7), b('PK', 350, -2, 1), b('PK', 2600, 4.5, 1), b('PK', 5200, 3.5, 1.4)] },
  { id: 'movie', name: 'Movies', hint: 'Deep bass, clear dialogue', bands: [b('LSC', 70, 5, 0.7), b('PK', 300, -2, 0.9), b('PK', 2200, 3, 0.9), b('HSC', 10000, 1.5, 0.7)] },
  { id: 'voice', name: 'Speech', hint: 'Calls and podcasts', bands: [b('HPQ', 85, 0, 0.71), b('PK', 220, -3, 0.9), b('PK', 2500, 4, 0.8), b('HSC', 9000, -2, 0.7)] },
  { id: 'elec', name: 'Electronic', hint: 'Boosted bass and treble', bands: [b('LSC', 65, 6, 0.8), b('PK', 420, -2.5, 0.8), b('HSC', 8000, 3.5, 0.7)] },
  { id: 'rock', name: 'Rock', hint: 'Emphasizes drums and guitar', bands: [b('PK', 95, 4, 0.9), b('PK', 500, -2, 0.9), b('PK', 2800, 2.5, 0.9), b('HSC', 9000, 2, 0.7)] },
  { id: 'small', name: 'Laptop speakers', hint: 'Optimized for small drivers', bands: [b('HPQ', 110, 0, 0.71), b('PK', 220, 4, 0.9), b('PK', 900, -2, 0.9), b('PK', 3000, 2.5, 0.9)] },
  { id: 'night', name: 'Night mode', hint: 'Reduced bass', bands: [b('LSC', 120, -9, 0.7), b('PK', 2200, 2.5, 0.8)] },
];

export const newDevice = () => ({
  on: true, preset: 'flat', tone: { bass: 0, body: 0, voice: 0, detail: 0, air: 0 }, bands: [],
  pre: 0, guard: true, bal: 0, width: 100, mono: false, swap: false, delayL: 0, delayR: 0,
  amp: 0, sub: 0, dangerGuard: false, even: 0,
});

const num = (v, lo, hi, d) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);

export function cleanBand(x) {
  return {
    on: x?.on !== false,
    t: TYPES.some(([k]) => k === x?.t) ? x.t : 'PK',
    f: num(x?.f, 20, 20000, 1000), g: num(x?.g, -30, 30, 0), q: num(x?.q, 0.1, 20, 1),
    ch: ['both', 'L', 'R'].includes(x?.ch) ? x.ch : 'both',
  };
}
/** Anything loaded from disk goes through here, so a damaged file cannot produce a loud setting. */
export function cleanDevice(x) {
  const d = newDevice();
  if (!x || typeof x !== 'object') return d;
  for (const k of ['on', 'guard', 'mono', 'swap', 'dangerGuard']) if (typeof x[k] === 'boolean') d[k] = x[k];
  if (typeof x.preset === 'string' || x.preset === null) d.preset = x.preset;
  for (const k in d.tone) d.tone[k] = num(x.tone?.[k], -LIMIT.tone, LIMIT.tone, 0);
  if (Array.isArray(x.bands)) d.bands = x.bands.slice(0, 40).map(cleanBand);
  d.pre = num(x.pre, -30, LIMIT.preamp, 0); d.bal = num(x.bal, -100, 100, 0); d.width = num(x.width, 0, 200, 100);
  d.delayL = num(x.delayL, 0, 100, 0); d.delayR = num(x.delayR, 0, 100, 0);
  d.amp = num(x.amp, 0, LIMIT.amp, 0); d.sub = num(x.sub, 0, LIMIT.sub, 0); d.even = [1, 2].includes(x.even) ? x.even : 0;
  return d;
}

export function coef({ t, f, g, q }, sr = 48000) {
  const A = 10 ** (g / 40), w = 2 * Math.PI * Math.min(f, sr * 0.49) / sr, s = Math.sin(w), c = Math.cos(w);
  const al = s / (2 * q), be = 2 * Math.sqrt(A) * al;
  let r;
  switch (t) {
    case 'LPQ': r = [(1 - c) / 2, 1 - c, (1 - c) / 2, 1 + al, -2 * c, 1 - al]; break;
    case 'HPQ': r = [(1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + al, -2 * c, 1 - al]; break;
    case 'NO': r = [1, -2 * c, 1, 1 + al, -2 * c, 1 - al]; break;
    case 'LSC': r = [A * ((A + 1) - (A - 1) * c + be), 2 * A * ((A - 1) - (A + 1) * c), A * ((A + 1) - (A - 1) * c - be), (A + 1) + (A - 1) * c + be, -2 * ((A - 1) + (A + 1) * c), (A + 1) + (A - 1) * c - be]; break;
    case 'HSC': r = [A * ((A + 1) + (A - 1) * c + be), -2 * A * ((A - 1) + (A + 1) * c), A * ((A + 1) + (A - 1) * c - be), (A + 1) - (A - 1) * c + be, 2 * ((A - 1) - (A + 1) * c), (A + 1) - (A - 1) * c - be]; break;
    default: r = [1 + al * A, -2 * c, 1 - al * A, 1 + al / A, -2 * c, 1 - al / A];
  }
  return r;
}
export function gainAt(k, f, sr = 48000) {
  const w = 2 * Math.PI * f / sr, c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  const n = (k[0] + k[1] * c1 + k[2] * c2) ** 2 + (k[1] * s1 + k[2] * s2) ** 2;
  const d = (k[3] + k[4] * c1 + k[5] * c2) ** 2 + (k[4] * s1 + k[5] * s2) ** 2;
  return 10 * Math.log10(Math.max(n, 1e-12) / d);
}

const N = 260;
export const FREQS = Array.from({ length: N }, (_, i) => 20 * 1000 ** (i / (N - 1)));
export function curve(filters, sr = 48000) {
  const ks = filters.map(x => coef(x, sr));
  return FREQS.map(f => (f < sr * 0.49 ? ks.reduce((a, k) => a + gainAt(k, f, sr), 0) : 0));
}

export function filtersOf(d, armed = false) {
  const lim = armed ? LIMIT.danger : LIMIT.normal;
  const out = d.bands.filter(x => x.on).map(x => ({ ...x, g: hasGain(x.t) ? num(x.g, -lim, lim, 0) : 0 }));
  for (const t of TONES) if (d.tone[t.id]) out.push({ t: t.t, f: t.f, q: t.q, g: d.tone[t.id], ch: 'both' });
  if (armed && d.sub) out.push({ t: 'LSC', f: 60, q: 0.8, g: d.sub, ch: 'both' });
  return out;
}

/** What actually gets sent out: filters, final preamp, and how far the loudest frequency sits above 0 dB. */
export function resolve(d, armed = false, sr = 48000) {
  const filters = filtersOf(d, armed);
  const side = s => curve(filters.filter(x => x.ch === 'both' || x.ch === s), sr);
  const L = side('L'), R = side('R');
  const eqPeak = Math.max(0, ...L, ...R);
  const widen = d.mono ? 0 : 20 * Math.log10(Math.max(1, d.width / 100));
  const asked = d.pre + (armed ? d.amp : 0);
  const loudest = Math.max(...L, ...R) + widen + asked;
  const guard = armed ? d.dangerGuard : d.guard;
  const cut = guard ? Math.max(0, eqPeak + widen + asked) : 0;
  const trim = Math.min(0, d.trim || 0);
  return { filters, L, R, pre: asked - cut + trim, cut, over: loudest - cut + trim };
}

const fmtF = f => (f < 1000 ? String(Math.round(f * 10) / 10) : String(Math.round(f)));
const fmtG = g => (Math.abs(g) < 0.005 ? '0.00' : g.toFixed(2));
export function filterLine(x) {
  return `Filter: ON ${x.t} Fc ${fmtF(x.f)} Hz${hasGain(x.t) ? ` Gain ${fmtG(x.g)} dB` : ''} Q ${x.q.toFixed(3)}`;
}

/** The volume normalizer listens to left and right together, so it only runs on stereo and mono outputs. */
export const canEven = channels => channels <= 2;
export function deviceText(guid, d, armed = false, sr = 48000, { dll = null, channels = 2 } = {}) {
  if (!d.on || !/^\{[0-9a-f-]{36}\}$/i.test(guid)) return '';
  const r = resolve(d, armed, sr);
  const out = [`Device: ${guid}`, 'Channel: all'];
  if (d.even && dll && canEven(channels) && !/["\r\n]/.test(dll)) out.push(`VSTPlugin: Library "${dll}" Stage 2 Mono ${channels === 1 ? 1 : 0} Level ${d.even}`);
  const usable = r.filters.filter(x => x.f < sr * 0.49);
  // Turn down before boosting, so nothing in the chain runs hotter than it has to.
  if (Math.abs(r.pre) >= 0.005) out.push(`Preamp: ${fmtG(r.pre)} dB`);
  out.push(...usable.filter(x => x.ch === 'both').map(filterLine));
  for (const s of ['L', 'R']) {
    const own = usable.filter(x => x.ch === s).map(filterLine);
    const bal = s === 'L' ? d.bal : -d.bal;
    if (bal > 0) own.unshift(`Preamp: ${bal >= 100 ? '-120.00' : fmtG(20 * Math.log10(1 - bal / 100))} dB`);
    const ms = s === 'L' ? d.delayL : d.delayR;
    if (ms > 0) own.push(`Delay: ${ms.toFixed(2)} ms`);
    if (own.length) out.push(`Channel: ${s}`, ...own);
  }
  const w = d.mono ? 0 : d.width / 100;
  if (w !== 1 || d.swap) {
    let a = (1 + w) / 2, c = (1 - w) / 2;
    if (d.swap) [a, c] = [c, a];
    const A = a.toFixed(4), C = c.toFixed(4);
    // On a mono output R does not exist and Equalizer APO would read the line as a constant signal.
    out.push('Channel: all', 'If: outputChannelCount >= 2', `Copy: L=${A}*L+${C}*R R=${C}*L+${A}*R`, 'EndIf:');
  }
  return out.join('\r\n') + '\r\n';
}

export function configText(devices, armedGuid = null, rates = {}, dll = null, channels = {}) {
  const head = '# Written by Passband. Changes made here are overwritten.\r\n';
  return head + Object.entries(devices).map(([g, d]) => deviceText(g, d, g === armedGuid, rates[g] || 48000, { dll, channels: channels[g] || 2 })).filter(Boolean).join('\r\n')
    + '\r\nDevice: all\r\nChannel: all\r\n';
}

// Same conversion as BiQuadFilter.cpp: plain LS/HS lines with a Q give the corner, not the centre.
function cornerToCenter(t, f, g, q) {
  const a = 10 ** (g / 40), s = 1 / ((1 / (q * q) - 2) / (a + 1 / a) + 1);
  const k = 10 ** (Math.abs(g) / 80 / s);
  const r = t === 'LSC' ? f * k : f / k;
  return Number.isFinite(r) ? r : f;
}

/** Reads Equalizer APO / AutoEq / Room EQ Wizard text. */
export function parseText(text) {
  const map = { PK: 'PK', PEQ: 'PK', MODAL: 'PK', LS: 'LSC', LSC: 'LSC', HS: 'HSC', HSC: 'HSC', LP: 'LPQ', LPQ: 'LPQ', HP: 'HPQ', HPQ: 'HPQ', NO: 'NO' };
  const bands = []; let pre = 0, skipped = 0;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim().replace(/(\d),(\d)/g, '$1.$2');
    if (!line || line.startsWith('#')) continue;
    let m = line.match(/^Preamp\s*:\s*([-+\d.]+)\s*dB/i);
    if (m) { pre += Number(m[1]) || 0; continue; }
    if (/^Filter[^:]*:\s*OFF/i.test(line) || /^Filter[^:]*:\s*ON\s+None/i.test(line)) continue;
    m = line.match(/^Filter[^:]*:\s*ON\s+([A-Za-z]+)(\s+[\d.]+\s*dB)?/i);
    const fs = line.match(/\sFc\s*([\d.]+)\s*Hz/i)?.[1] || '';
    const f = Number(fs) * (/^\d+\.\d{3}$/.test(fs) ? 1000 : 1), t = m && map[m[1].toUpperCase()];
    if (!t || m[2] || !(f > 0) || bands.length >= 40) { skipped++; continue; }
    const g = Number(line.match(/\sGain\s*([-+\d.]+)\s*dB/i)?.[1] ?? 0);
    let q = Number(line.match(/\sQ\s*([\d.]+)/i)?.[1]);
    const bw = Number(line.match(/\sBW\s+Oct\s*([\d.]+)/i)?.[1]);
    if (!(q > 0) && bw > 0) q = 1 / (2 * Math.sinh(Math.LN2 / 2 * bw));
    let fc = f;
    const A = 10 ** (g / 40), shelf = t === 'LSC' || t === 'HSC';
    if (shelf && !(q > 0)) q = 1 / Math.sqrt((A + 1 / A) * (1 / 0.9 - 1) + 2);
    else if (shelf && !/C$/i.test(m[1])) fc = cornerToCenter(t, f, g, q);
    if (!(q > 0)) q = t === 'NO' ? 20 : Math.SQRT1_2;
    bands.push(cleanBand({ t, f: fc, g, q }));
  }
  return { bands, pre, skipped };
}
