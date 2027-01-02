// Groups, scenes, loudness targets and hardware controls. No page code here.
import { cleanDevice, LIMIT } from './engine.js';
import { cleanMic } from './mic.js';
import { cleanDesk } from './route.js';

const num = (v, lo, hi, d) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
const obj = x => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
const text = (v, n, d) => String(typeof v === 'string' && v.trim() ? v.trim() : d).slice(0, n);
const ident = v => (/^[a-z0-9]{1,24}$/.test(v) ? v : null);
export const newId = (taken = []) => { let i; do i = Math.random().toString(36).slice(2, 10) || 'a'; while (taken.includes(i)); return i; };

/* Groups: several applications under one fader. Each keeps its own level, and hears that times the group's. */
export const MAX_GROUPS = 8, MAX_SCENES = 16;
const member = x => ({ vol: num(x?.vol, 0, 1, 1), mute: !!x?.mute });
export function cleanGroups(l) {
  const seen = new Set(), out = [];
  for (const g of Array.isArray(l) ? l : []) {
    const id = ident(g?.id); if (!id || out.length >= MAX_GROUPS || out.some(x => x.id === id)) continue;
    const apps = {}; for (const a in obj(g.apps)) if (!seen.has(a) && a.length < 200) { seen.add(a); apps[a] = member(g.apps[a]); } // an application is in one group only
    out.push({ id, name: text(g.name, 20, 'Group'), vol: num(g.vol, 0, 1, 1), mute: !!g.mute, apps });
  }
  return out;
}
export const groupOf = (groups, app) => groups.find(g => Object.hasOwn(g.apps, app));
/** What Windows should be set to for an application in this group. */
export const heard = (g, app) => ({ vol: Math.round(g.vol * g.apps[app].vol * 1000) / 1000, mute: g.mute || g.apps[app].mute });
/** Puts an application in a group without changing how loud it is now. Returns false if that is not possible. */
export function join(groups, id, app, now) {
  const g = groups.find(x => x.id === id); if (!g) return false;
  for (const x of groups) delete x.apps[app];
  g.apps[app] = { vol: now ? Math.min(1, now.vol / Math.max(g.vol, 0.01)) : 1, mute: !!now?.mute && !g.mute }; return true;
}
/** Someone moved the application in Windows or in its own window: keep that as its level in the group. */
export function adopt(g, app, now) {
  const want = heard(g, app), m = g.apps[app]; let did = false;
  if (Math.abs(now.vol - want.vol) > 0.015 && g.vol > 0.02) { m.vol = Math.min(1, now.vol / g.vol); did = true; }
  if (!g.mute && now.mute !== m.mute) { m.mute = now.mute; did = true; }
  return did;
}
/** Compares two lists of [application, streams]. */
export function arrivals(was, now) {
  const a = new Map(was || []), b = new Map(now);
  return { opened: [...b.keys()].filter(k => !a.has(k)), more: [...b].filter(([k, n]) => n > (a.get(k) || 0)).map(x => x[0]), closed: [...a.keys()].filter(k => !b.has(k)) };
}

/* Scenes: a saved setup. Each part is optional. Danger zone gain is never part of one. */
export const PARTS = [['eq', 'EQ', 'Settings of every output device'], ['mic', 'Microphone', 'Effects and plugins of every microphone'], ['route', 'Routing', 'Sources, destinations and send levels'], ['vol', 'Volumes', 'Groups, open applications and devices'], ['dev', 'Default devices', 'Windows default output and microphone']];
export function safeDevice(d) {
  const c = cleanDevice(d); c.amp = c.sub = 0; delete c.last;
  for (const b of c.bands) b.g = Math.min(LIMIT.normal, Math.max(-LIMIT.normal, b.g)); return c;
}
export const bareMic = m => ({ ...cleanMic(m), slot: null }); // which slot a microphone uses belongs to now, not to the scene
export const bareDesk = d => { const { scenes, ...x } = cleanDesk(d); return x; };
const mapOf = (x, f) => Object.fromEntries(Object.entries(obj(x)).filter(([k]) => k.length < 200).map(([k, v]) => [k, f(v)]));
export function cleanParts(p) {
  const o = {}; p = obj(p);
  if (p.eq) o.eq = mapOf(p.eq, safeDevice);
  if (p.mic) o.mic = mapOf(p.mic, bareMic);
  if (p.route) o.route = bareDesk(p.route);
  if (p.vol) o.vol = { groups: mapOf(p.vol.groups, g => ({ ...member(g), apps: mapOf(g?.apps, member) })), apps: mapOf(p.vol.apps, member), outs: mapOf(p.vol.outs, member), ins: mapOf(p.vol.ins, member) };
  if (p.dev) o.dev = Object.fromEntries(['out', 'in'].filter(k => typeof p.dev[k] === 'string').map(k => [k, p.dev[k]]));
  return o;
}
/** Names go on a command line, so quotation marks are left out. */
export const sceneName = s => text(String(s ?? '').replace(/["\r\n]/g, ''), 24, 'Scene');
export function cleanScenes(l, old = []) {
  const out = [];
  for (const s of (Array.isArray(l) ? l : old.map(s => ({ name: s.name, parts: { route: s.desk } }))).slice(0, MAX_SCENES)) { // before 3.0 a scene was routing only
    const parts = cleanParts(s?.parts); if (!Object.keys(parts).length) continue;
    const id = ident(s.id); out.push({ id: id && !out.some(x => x.id === id) ? id : newId(out.map(x => x.id)), name: sceneName(s.name), parts, auto: typeof s.auto?.app === 'string' && s.auto.app ? { app: s.auto.app.slice(0, 200), back: s.auto.back !== false } : null });
  }
  return out;
}
/** Levels to set for the groups that still exist. Who is in a group is not changed by a scene. */
export function recallGroups(groups, saved) {
  for (const g of groups) { const s = saved?.[g.id]; if (!s) continue; g.vol = s.vol; g.mute = s.mute; for (const a in g.apps) if (s.apps[a]) g.apps[a] = { ...s.apps[a] }; }
}
export const findScene = (scenes, name) => scenes.find(s => s.name === name) || scenes.find(s => s.name.toLowerCase() === String(name).trim().toLowerCase());

/* Loudness */
export const TARGETS = [['music', 'Streaming', -14], ['podcast', 'Podcasts', -16], ['tv', 'EU broadcast', -23], ['ustv', 'US and Canada broadcast', -24]];
export function verdict(i, target) {
  if (i === null || i === undefined) return ['', ''];
  const d = target - i, a = Math.abs(d).toFixed(1);
  return Math.abs(d) <= 1 ? ['On target', 'good'] : d > 0 ? [`${a} LU too quiet. Raise the level by ${a} dB.`, 'low'] : [`${a} LU too loud. Lower the level by ${a} dB.`, 'high'];
}

/* Shortcuts and MIDI */
const ACTION = /^(scene|gmute|gup|gdn|gvol):[a-z0-9]{1,24}$|^(outvol|outmute|micmute)$/;
export const isFader = a => a === 'outvol' || a.startsWith('gvol:');
export const cleanBinds = (x, ok) => Object.fromEntries(Object.entries(obj(x)).filter(([a, v]) => ACTION.test(a) && typeof v === 'string' && ok.test(v)).slice(0, 64));
export const KEYS = /^((ctrl|alt|shift|super)\+)*[a-z0-9]+$/, CONTROL = /^(cc|note|bend):\d{1,2}:\d{1,3}$/;
/** Drops shortcuts of groups and scenes that are gone. */
export const prune = (binds, ids) => Object.fromEntries(Object.entries(binds).filter(([a]) => !a.includes(':') || ids.includes(a.split(':')[1])));
export const controlName = c => { const [k, ch, n] = c.split(':'); return `${{ cc: 'Control', note: 'Pad', bend: 'Fader' }[k]}${k === 'bend' ? '' : ` ${n}`}, ch. ${+ch + 1}`; };
/** A knob that is not where the volume is must first reach it. Otherwise the sound would jump. */
export function pickup(state, to, now) {
  const near = Math.abs(to - now) < 0.04, held = state.set !== undefined && Math.abs(state.set - now) < 0.02, crossed = state.last !== undefined && (state.last - now) * (to - now) <= 0;
  state.last = to; if (!near && !held && !crossed) { delete state.set; return false; }
  state.set = to; return true;
}
/** Buttons count once, when pressed. */
export function pressed(state, to) { const was = state.down; state.down = to > 0.5; return state.down && !was; }
