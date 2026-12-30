// The routing desk: sources, the outputs A1 to A3, the mic, and the check that keeps sound from going in circles.
const num = (v, lo, hi, d) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
export const SOURCES = 6, MIC = 3, BUS = ['A1', 'A2', 'A3', 'Mic'], FLOOR = -60;
const KINDS = ['off', 'out', 'in', 'app', 'except'];

const source = () => ({ kind: 'off', id: '', name: '', gain: 0, mute: false, solo: false, mono: false, even: false, duck: 0, to: [false, false, false, false] });
export const newDesk = () => ({ src: Array.from({ length: SOURCES }, source), bus: [0, 1, 2].map(i => ({ id: i ? '' : 'default', gain: 0, mute: false })), mic: { id: null, gain: 0, mute: false }, scenes: [] });
const level = v => num(v, FLOOR, 12, 0);
export function cleanDesk(x) {
  const d = newDesk(); if (!x || typeof x !== 'object') return d;
  if (typeof x.mic === 'string' || (x.src?.length && !x.bus)) { // version 2.0 passthrough: up to three sources into one mic
    if (typeof x.mic === 'string') d.mic.id = x.mic;
    (x.src || []).slice(0, 3).forEach((s, i) => { if (KINDS.includes(s?.kind) && s.kind !== 'off') d.src[i] = { ...source(), kind: s.kind, id: String(s.id || ''), gain: Math.max(FLOOR, Math.round(40 * Math.log10(num(s.vol, 1, 100, 60) / 100))), duck: num(s.duck, 0, 100, 0), to: [false, false, false, !!s.on] }; });
    return d;
  }
  d.src = d.src.map((e, i) => { const s = x.src?.[i]; return s && KINDS.includes(s.kind) && s.kind !== 'off' ? { kind: s.kind, id: String(s.id || ''), name: String(s.name || '').slice(0, 24), gain: level(s.gain), mute: !!s.mute, solo: !!s.solo, mono: !!s.mono, even: !!s.even, duck: num(s.duck, 0, 100, 0), to: [0, 1, 2, 3].map(k => !!s.to?.[k]) } : e; });
  d.bus = d.bus.map((e, i) => { const b = x.bus?.[i]; return b ? { id: typeof b.id === 'string' ? b.id : e.id, gain: level(b.gain), mute: !!b.mute } : e; });
  d.mic = { id: typeof x.mic?.id === 'string' ? x.mic.id : null, gain: level(x.mic?.gain), mute: !!x.mic?.mute };
  d.scenes = (Array.isArray(x.scenes) ? x.scenes : []).slice(0, 8).filter(s => s && s.desk).map(s => { const { scenes, ...desk } = cleanDesk(s.desk); return { name: String(s.name || 'Scene').slice(0, 20), desk }; });
  return d;
}

/** Decides which routes may run. A route that would complete a circle is refused, because that howls.
    `now` = { out, in }: the devices Windows currently uses for "default". */
export function allowed(desk, now) {
  const real = (k, id) => `${k}:${id === 'default' ? now[k] || 'default' : id}`;
  const busNode = desk.bus.map(b => (b.id ? real('out', b.id) : null)), micNode = desk.mic.id ? real('in', desk.mic.id) : null;
  const node = b => (b === MIC ? micNode : busNode[b]);
  const from = s => (s.kind === 'out' || s.kind === 'in' ? [real(s.kind, s.id)] : s.kind === 'except' ? busNode.filter(Boolean) : []);
  const edges = [];
  const reach = (a, b, seen = new Set()) => a === b || (!seen.has(a) && (seen.add(a), edges.some(([x, y]) => x === a && reach(y, b, seen))));
  return desk.src.map(s => [0, 1, 2, 3].map(b => {
    const to = node(b); if (s.kind === 'off' || !s.to[b] || !to) return 'off';
    const f = from(s); if (f.some(x => reach(to, x))) return 'loop';
    f.forEach(x => edges.push([x, to])); return 'on';
  }));
}
const lin = db => (db <= FLOOR ? 0 : 10 ** (db / 20));
/** Levels for one destination, ready for the mixer core. */
export function sends(desk, bus, ok) {
  const solo = desk.src.some(s => s.solo && s.kind !== 'off'), b = bus === MIC ? desk.mic : desk.bus[bus];
  return {
    send: desk.src.map((s, i) => (ok[i][bus] === 'on' && !b.mute && !s.mute && (!solo || s.solo) ? Math.min(8, lin(s.gain) * lin(b.gain)) : 0)),
    duck: desk.src.map(s => (bus === MIC ? s.duck * 0.3 : 0)), mono: desk.src.map(s => (s.mono ? 1 : 0) + (s.even ? 2 : 0)), // two switches in one number, see P_MONO0 in shared.h
  };
}
/** Can this mic be played on the current output? '' yes, 'loop' it would feed itself, 'twice' the mixer already plays it. */
export function monitorBlock(desk, ok, mic, now) {
  const here = b => b.id && (b.id === 'default' || b.id === now.out);
  if (desk.mic.id === mic && desk.src.some((s, i) => ok[i][MIC] === 'on' && (s.kind === 'except' || (s.kind === 'out' && (s.id === 'default' || s.id === now.out))))) return 'loop';
  return desk.src.some((s, i) => s.kind === 'in' && (s.id === mic || (s.id === 'default' && now.in === mic)) && desk.bus.some((b, k) => here(b) && ok[i][k] === 'on')) ? 'twice' : '';
}
/** Why an app that is being sent stays silent. `quiet` counts how long it has played without anything arriving. */
export function appSilence(strip, live, quiet) {
  if (!strip) return ['', 0];
  if (strip.mute || strip.vol === 0) return ['Muted, so nothing is being sent', 0];
  if (live?.state !== 'on' || strip.peak < 0.01 || live.peak > 0.0005) return ['', 0];
  return [quiet >= 12 ? 'Playing, but Windows is not providing its audio. Restart the application.' : '', quiet + 1];
}
export const busParams = x => { const a = Array(96).fill(0); a[15] = -1; x.send.forEach((v, i) => { a[16 + i] = v; a[22 + i] = x.duck[i]; a[28 + i] = x.mono[i]; }); return a; };
export const capture = (s, ok) => (s.kind === 'off' || !ok.includes('on') ? { kind: 'off' } : s.kind === 'app' || s.kind === 'except' ? { kind: 'app', id: s.id, except: s.kind === 'except' } : { kind: s.kind, id: s.id });

/* The Simple mixer thinks in rows ("Spotify", "Line In", "everything") and places ("mic" or an output).
   These turn that into desk settings, and refuse anything that would loop. */
const realId = (id, now) => (id === 'default' ? now : id);
export function match(desk, key, now) {
  return desk.src.findIndex((s, i) => (key.kind === 'slot' ? i === key.i && s.kind !== 'off' : key.kind === 'all' ? s.kind === 'except' || (s.kind === 'out' && s.id === 'default')
    : s.kind === key.kind && (key.kind === 'app' ? s.id === key.id : realId(s.id, now[key.kind]) === key.id)));
}
export function where(desk, key, now) {
  const i = match(desk, key, now); if (i < 0) return { i, mic: false, outs: [] };
  const s = desk.src[i]; return { i, mic: s.to[MIC], outs: desk.bus.filter((b, k) => b.id && s.to[k]).map(b => realId(b.id, now.out)) };
}
const loops = (d, now) => allowed(d, now).flat().filter(x => x === 'loop').length;
/** Returns { desk } or { error: 'loop' | 'full' | 'outputs' }. The desk passed in is never changed. */
export function place(desk, key, dest, on, now, extra = {}) {
  const d = JSON.parse(JSON.stringify(desk)); let i = match(d, key, now);
  if (!on) {
    if (i < 0) return { desk: d };
    d.bus.forEach((b, k) => { if (dest !== 'mic' && b.id && realId(b.id, now.out) === dest) d.src[i].to[k] = false; });
    if (dest === 'mic') d.src[i].to[MIC] = false;
    if (!d.src[i].to.some(Boolean)) d.src[i] = source();
    return { desk: d };
  }
  if (i < 0) {
    i = d.src.findIndex(s => s.kind === 'off'); if (i < 0) return { error: 'full' };
    d.src[i] = { ...source(), ...(key.kind === 'all' ? { kind: 'out', id: 'default' } : { kind: key.kind, id: key.id }), ...extra };
  }
  let k = MIC;
  if (dest !== 'mic') {
    k = d.bus.findIndex(b => b.id && realId(b.id, now.out) === dest);
    if (k < 0) {
      k = d.bus.findIndex((b, n) => !d.src.some(s => s.kind !== 'off' && s.to[n])); if (k < 0) return { error: 'outputs' };
      d.bus[k] = { id: dest === now.out ? 'default' : dest, gain: 0, mute: false };
    }
  }
  d.src[i].to[k] = true; d.src[i].mute = false;
  return loops(d, now) > loops(desk, now) ? { error: 'loop' } : { desk: d };
}
/** Plain percent for people, decibels for the engine. 100% is unchanged. */
export const toPct = g => (g <= FLOOR ? 0 : Math.round(100 * 10 ** (g / 40)));
export const toDb = p => (p < 4 ? FLOOR : Math.min(12, 40 * Math.log10(p / 100)));
/** Call apps, left out of "everything" so callers do not hear themselves. */
export const CALLS = ['discord.exe', 'discordptb.exe', 'discordcanary.exe', 'ms-teams.exe', 'teams.exe', 'zoom.exe', 'slack.exe', 'skype.exe', 'webex.exe', 'ts3client_win64.exe', 'teamspeak.exe', 'whatsapp.exe', 'whatsapp.root.exe', 'telegram.exe', 'signal.exe'];
