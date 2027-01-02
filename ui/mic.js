// Microphone settings, presets, and the numbers handed to the plugin. No page code here.
import { cleanBand } from './engine.js';

export const MAX_BANDS = 12, MAX_MICS = 4;
const num = (v, lo, hi, d) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
const RANGE = {
  gain: [-24, 36, 0], lowcut: [0, 300, 0], nr: [0, 100, 0], gateT: [-90, 0, -50], gateR: [0, 60, 15], deessA: [0, 100, 0],
  compT: [-60, 0, -24], compR: [1, 12, 2], compA: [0.5, 100, 8], compRel: [20, 1000, 150], out: [-24, 24, 0], ceil: [-12, -0.3, -1],
};
export const newMic = () => ({
  on: false, auto: false, preset: 'natural', gate: false, deess: false, comp: true, bands: [], fx: [], slot: null,
  ...Object.fromEntries(Object.entries(RANGE).map(([k, r]) => [k, r[2]])), ...preset('natural'),
});
export function cleanMic(x) {
  const m = newMic(); if (!x || typeof x !== 'object') return m;
  for (const k in RANGE) m[k] = num(x[k], ...RANGE[k]);
  for (const k of ['on', 'auto', 'gate', 'deess', 'comp']) if (typeof x[k] === 'boolean') m[k] = x[k];
  if (typeof x.preset === 'string' || x.preset === null) m.preset = x.preset;
  if (Array.isArray(x.bands)) m.bands = x.bands.slice(0, MAX_BANDS).map(cleanBand);
  if (Number.isInteger(x.slot) && x.slot >= 0 && x.slot < MAX_MICS) m.slot = x.slot;
  m.fx = (Array.isArray(x.fx) ? x.fx : []).slice(0, 12).map(cleanFx).filter(Boolean);
  return m;
}
const FORMATS = /\.(dll|vst3|clap)$/i;
/** 'VST3', 'CLAP' or 'VST2', from the file name. */
export const formatOf = path => ({ '.vst3': 'VST3', '.clap': 'CLAP' })[String(path).slice(-5).toLowerCase()] || 'VST2';
export function cleanFx(p) {
  if (!p || typeof p.path !== 'string' || !FORMATS.test(p.path) || /["\r\n]/.test(p.path)) return null;
  const bridged = formatOf(p.path) !== 'VST2'; if (bridged && !/^UEJYM/.test(p.chunk || '')) return null; // without its settings the bridge would not know what to run
  return { key: typeof p.key === 'string' && /^[a-z0-9]{1,16}$/.test(p.key) ? p.key : Math.random().toString(36).slice(2, 10), on: p.on !== false, delay: num(p.delay, 0, 1e6, 0), path: p.path, name: String(p.name || 'Plugin').slice(0, 60), window: !!p.window,
    chunk: /^[A-Za-z0-9+/=]*$/.test(p.chunk || '') ? p.chunk || '' : '', params: (Array.isArray(p.params) ? p.params : []).filter(q => Array.isArray(q) && !/["\r\n]/.test(q[0]) && Number.isFinite(+q[1])).map(q => [String(q[0]), String(q[1])]), note: '' };
}

const b = (t, f, g, q) => ({ on: true, t, f, g, q, ch: 'both' });
export const PRESETS = [
  { id: 'natural', name: 'Natural', hint: 'Light noise suppression', set: { nr: 45, lowcut: 75, gate: false, deess: false, deessA: 0, comp: true, compT: -24, compR: 2, out: 3, bands: [b('PK', 300, -1.5, 1)] } },
  { id: 'stream', name: 'Streaming', hint: 'Clear, consistent speech', set: { nr: 65, lowcut: 85, gate: true, gateT: -52, gateR: 15, deess: true, deessA: 25, comp: true, compT: -26, compR: 3, out: 6, bands: [b('LSC', 150, 1.5, 0.7), b('PK', 330, -2.5, 1), b('PK', 3800, 3, 0.9)] } },
  { id: 'radio', name: 'Broadcast', hint: 'Full, compressed tone', set: { nr: 60, lowcut: 65, gate: true, gateT: -54, gateR: 15, deess: true, deessA: 40, comp: true, compT: -30, compR: 4.5, out: 8, bands: [b('LSC', 140, 4, 0.7), b('PK', 380, -3.5, 0.9), b('PK', 4500, 3, 0.8), b('HSC', 9500, 2, 0.7)] } },
  { id: 'noisy', name: 'Noisy environment', hint: 'Strong noise suppression', set: { nr: 95, lowcut: 110, gate: true, gateT: -46, gateR: 28, deess: false, deessA: 0, comp: true, compT: -24, compR: 2.5, out: 4, bands: [b('PK', 300, -2, 1), b('PK', 3200, 2, 0.9)] } },
  { id: 'headset', name: 'Headset', hint: 'Compensates for small mics', set: { nr: 65, lowcut: 90, gate: true, gateT: -50, gateR: 14, deess: true, deessA: 25, comp: true, compT: -26, compR: 3, out: 5, bands: [b('PK', 180, 4, 0.8), b('PK', 1100, -3, 1), b('PK', 2800, -2, 1.2), b('HSC', 8000, 2, 0.7)] } },
  { id: 'raw', name: 'Unprocessed', hint: 'No effects applied', set: { nr: 0, lowcut: 0, gate: false, deess: false, deessA: 0, comp: false, compR: 1, out: 0, bands: [] } },
];
export function preset(id) { const s = PRESETS.find(p => p.id === id)?.set; return s ? { ...JSON.parse(JSON.stringify(s)), gain: 0 } : {}; }

/** The five plain sliders of Simple. Each one is a real Expert control underneath. */
export const KNOBS = [
  { id: 'level', label: 'Gain', hint: 'Input level', min: -12, max: 24, step: 0.5, get: m => m.gain, set: (m, v) => { m.gain = v; }, say: v => `${v > 0 ? '+' : v < 0 ? '\u2212' : ''}${Math.abs(v).toFixed(1)} dB` },
  { id: 'noise', label: 'Noise', hint: 'Noise suppression', min: 0, max: 100, step: 1, get: m => m.nr, set: (m, v) => { m.nr = v; } },
  { id: 'gate', label: 'Gate', hint: 'Mutes pauses', min: 0, max: 40, step: 1, get: m => (m.gate ? m.gateR : 0), set: (m, v) => { m.gate = v > 0; if (v > 0) m.gateR = v; }, say: v => `${Math.round(v * 2.5)}%` },
  { id: 'even', label: 'Compressor', hint: 'Controls peaks', min: 0, max: 100, step: 1, get: m => (m.comp ? Math.round((m.compR - 1) * 20) : 0), set: (m, v) => { m.comp = v > 0; m.compR = 1 + v / 20; } },
  { id: 'ess', label: 'De-esser', hint: 'Softens S sounds', min: 0, max: 100, step: 1, get: m => (m.deess ? m.deessA : 0), set: (m, v) => { m.deess = v > 0; m.deessA = v; } },
];

const TYPE = { PK: 0, LSC: 1, HSC: 2, HPQ: 3, LPQ: 4, NO: 5 };
/** Order matches the enum in mic/shared.h. */
export function params(m, { feed = null, bypass = false } = {}) {
  const none = Array(6).fill(0), { send, duck, mono } = feed || { send: none, duck: none, mono: none };
  const a = [m.on && !bypass ? (m.auto ? 2 : 1) : 0, m.gain, m.lowcut, m.nr / 100, +m.gate, m.gateT, m.gateR, +m.deess, m.deessA / 100, +m.comp, m.compT, m.compR,
    m.compA, m.compRel, m.out, m.ceil, ...send, ...duck, ...mono, 0, m.bands.length];
  for (const x of m.bands) a.push(TYPE[x.t] ?? 0, x.f, x.g, x.q, x.on ? 1 : 0);
  while (a.length < 96) a.push(0);
  return a;
}
/** Voice and routed audio are metered apart, so music in the mix is not mistaken for the microphone. `m` is the plugin's meter block. */
export const levels = (m, { live, muted }) => ({ voice: live && !muted ? m[1] || 0 : 0, added: live ? Math.max(0, ...m.slice(9, 15)) : 0 });
/** VST3 and CLAP plugins run inside our bridge, which sits next to our own plugin. Their path is part of their settings. */
const library = (p, dll) => (formatOf(p.path) === 'VST2' ? p.path : dll.replace(/PassbandMic-(?=[^\\/]*$)/, 'PassbandBridge-'));
/** Equalizer APO lines: our voice chain, then the user's plugins, then mixing and the limiter. */
export function micText(guid, m, dll, { channels = 2, fed = false, plain = false } = {}) {
  if (!(m.on || fed) || m.slot === null || !dll || /["\r\n]/.test(dll) || !/^\{[0-9a-f-]{36}\}$/i.test(guid)) return '';
  const own = st => `VSTPlugin: Library "${dll}" Slot ${m.slot} Stage ${st} Mono ${channels === 1 ? 1 : 0}`;
  const fx = m.on && !plain ? m.fx.filter(p => p.on).map(p => `VSTPlugin: Library "${library(p, dll)}"${p.chunk ? ` ChunkData "${p.chunk}"` : p.params.map(([n, v]) => ` "${n}" ${v}`).join('')}`) : [];
  return [`Device: ${guid}`, 'Channel: all', own(0), ...fx, own(1), ''].join('\r\n');
}
