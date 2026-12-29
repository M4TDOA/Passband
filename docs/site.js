// The demo equalizer. The drawn curve is read back from the same filters that process the sound.
{
  const $ = s => document.querySelector(s), svg = $('#plot svg'), cv = $('#plot canvas'), g2 = cv.getContext('2d');
  const CAPS = ['#f0b429', '#7db7d9', '#e8795a', '#7fc29b', '#c4a9e0'], FULL = 18;
  const START = [['lowshelf', 80, 0, 0.7], ['peaking', 300, 0, 0.9], ['peaking', 1000, 0, 0.9], ['peaking', 3500, 0, 0.9], ['highshelf', 9000, 0, 0.7]];
  const PRESETS = [['Flat', [0, 0, 0, 0, 0]], ['Bass boost', [9, -2, 0, 0, 0]], ['Voice', [-9, -3, 2, 5, -2]], ['Footsteps', [-7, -3, 0, 7, 3]], ['Movie night', [6, -3, 1, 4, 2]]];
  const bands = START.map(([type, f, g, q]) => ({ type, f, g, q }));
  const N = 220, freqs = Float32Array.from({ length: N }, (_, i) => 20 * 1000 ** (i / (N - 1)));
  const Off = window.OfflineAudioContext || window.webkitOfflineAudioContext, off = Off && new Off(1, 1, 44100);
  const probe = off && bands.map(() => off.createBiquadFilter());
  const set = (n, b, t) => { n.type = b.type; n.Q.value = b.q; if (t === undefined) { n.frequency.value = b.f; n.gain.value = b.g; } else { n.frequency.setTargetAtTime(b.f, t, 0.02); n.gain.setTargetAtTime(b.g, t, 0.02); } };
  function response() {
    const out = new Float32Array(N); if (!probe) return out; const m = new Float32Array(N), p = new Float32Array(N);
    bands.forEach((b, i) => { set(probe[i], b); probe[i].getFrequencyResponse(freqs, m, p); m.forEach((v, k) => { out[k] += 20 * Math.log10(v); }); }); return out;
  }

  let W = 800, H = 300, ctx = null, live = null, src = null, pre = null, dry = null, wet = null, an = null, raf = 0, shape = response();
  const X = f => 40 + Math.log10(f / 20) / 3 * (W - 56), F = x => 20 * 1000 ** Math.max(0, Math.min(1, (x - 40) / (W - 56)));
  const Y = g => 12 + (FULL - g) / (2 * FULL) * (H - 40), G = y => FULL - (y - 12) / (H - 40) * 2 * FULL;
  const signed = v => `${v > 0.05 ? '+' : v < -0.05 ? '\u2212' : ''}${Math.abs(v).toFixed(1)}`;
  function draw() {
    const b = $('#plot').getBoundingClientRect(); W = b.width; H = b.height; const r = Math.min(2, devicePixelRatio || 1); cv.width = W * r; cv.height = H * r; g2.setTransform(r, 0, 0, r, 0, 0);
    shape = response(); const held = document.activeElement?.closest?.('.knob')?.dataset.i;
    let s = ''; for (const g of [-12, 0, 12]) s += `<path class="grid" d="M40 ${Y(g)}H${W - 16}"/><text x="32" y="${Y(g) + 4}" text-anchor="end">${signed(g).replace('.0', '')}</text>`;
    for (const [f, t] of W < 520 ? [[60, 'Bass'], [900, 'Mids'], [7000, 'Treble']] : [[45, 'Deep bass'], [150, 'Bass'], [500, 'Low mids'], [1800, 'Voices'], [5200, 'Detail'], [13000, 'Air']]) s += `<text x="${X(f)}" y="${H - 6}" text-anchor="middle">${t}</text>`;
    const d = [...shape].map((v, i) => `${i ? 'L' : 'M'}${X(freqs[i]).toFixed(1)} ${Math.max(4, Math.min(H - 26, Y(v))).toFixed(1)}`).join('');
    s += `<path class="area" d="${d}L${X(20000)} ${Y(0)}L${X(20)} ${Y(0)}Z"/><path class="curve" d="${d}"/>`;
    bands.forEach((q, i) => { s += `<g class="knob" data-i="${i}" tabindex="0" role="slider" aria-label="Band ${i + 1}" aria-valuemin="-15" aria-valuemax="15" aria-valuenow="${q.g.toFixed(1)}" aria-valuetext="${Math.round(q.f)} hertz, ${signed(q.g)} decibels" transform="translate(${X(q.f)} ${Y(q.g)})"><circle r="24" fill="transparent" stroke="none" style="stroke:none"/><circle r="14" fill="${CAPS[i]}"/><text y="5">${i + 1}</text></g>`; });
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.innerHTML = s; if (held !== undefined) svg.querySelector(`[data-i="${held}"]`)?.focus();
  }
  function change() {
    draw(); if (!ctx) return; const t = ctx.currentTime; live.forEach((n, i) => set(n, bands[i], t));
    pre.gain.setTargetAtTime(10 ** (-Math.max(0, ...shape) / 20), t, 0.03);
  }
  const tell = i => { const b = bands[i]; $('#say').textContent = `Band ${i + 1}: ${signed(b.g)} dB around ${b.f < 1000 ? Math.round(b.f) + ' Hz' : (b.f / 1000).toFixed(1) + ' kHz'}.`; };
  const mark = n => document.querySelectorAll('#presets button').forEach((b, i) => b.setAttribute('aria-pressed', i === n));

  let drag = null;
  svg.addEventListener('pointerdown', e => { const k = e.target.closest('.knob'); if (!k) return; e.preventDefault(); drag = +k.dataset.i; svg.setPointerCapture(e.pointerId); });
  svg.addEventListener('pointermove', e => { if (drag === null) return; const r = svg.getBoundingClientRect(); bands[drag].f = F(e.clientX - r.left); bands[drag].g = Math.max(-15, Math.min(15, G(e.clientY - r.top))); mark(-1); change(); tell(drag); });
  for (const n of ['pointerup', 'pointercancel']) svg.addEventListener(n, () => { drag = null; });
  svg.addEventListener('keydown', e => { const k = e.target.closest('.knob'), m = { ArrowUp: [0, 1], ArrowDown: [0, -1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[e.key]; if (!k || !m) return; e.preventDefault(); const b = bands[+k.dataset.i]; b.f = Math.max(20, Math.min(20000, b.f * 1.06 ** m[0])); b.g = Math.max(-15, Math.min(15, b.g + m[1])); mark(-1); change(); tell(+k.dataset.i); });

  $('#presets').innerHTML = PRESETS.map(([n], i) => `<button aria-pressed="${i === 4}">${n}</button>`).join('');
  const use = n => { bands.forEach((b, i) => { [, b.f, , b.q] = START[i]; b.g = PRESETS[n][1][i]; }); mark(n); };
  document.querySelectorAll('#presets button').forEach((b, i) => { b.onclick = () => { use(i); change(); $('#say').textContent = i ? `${PRESETS[i][0]}. Drag any point to change it.` : 'Flat: nothing is changed. Drag a point to start.'; }; });

  /* An eight-second loop made here, so there is nothing to download: drums, bass, chords and a small melody. */
  function loop(c) {
    const sr = c.sampleRate, beat = 60 / 112, len = Math.round(sr * beat * 16), buf = c.createBuffer(2, len, sr), L = buf.getChannelData(0), R = buf.getChannelData(1);
    const add = (at, dur, fn, pan = 0) => { const s = Math.round(at * beat * sr), n = Math.round(dur * sr); for (let i = 0; i < n; i++) { const v = fn(i / sr, i / n), k = (s + i) % len; L[k] += v * (1 - Math.max(0, pan)); R[k] += v * (1 + Math.min(0, pan)); } };
    const hz = m => 440 * 2 ** ((m - 69) / 12), saw = (f, t) => 2 * ((f * t) % 1) - 1, soft = (f, t, n) => { let v = 0; for (let k = 1; k <= n; k++) v += Math.sin(2 * Math.PI * f * k * t) / k ** 1.4; return v; };
    for (let b = 0; b < 16; b++) {
      add(b, 0.32, t => Math.sin(2 * Math.PI * (48 * t + 5.5 * (1 - Math.exp(-t * 32)))) * Math.exp(-t * 9) * 0.5);
      if (b % 2) { let z = 0; add(b, 0.2, t => { const w = Math.random() * 2 - 1, h = w - z; z = w; return (h * 0.12 + Math.sin(2 * Math.PI * 190 * t) * 0.12) * Math.exp(-t * 20); }); }
      for (const o of [0, 0.5]) { let z = 0; add(b + o, 0.07, t => { const w = Math.random() * 2 - 1, h = w - z; z = w; return h * 0.055 * Math.exp(-t * (o ? 42 : 75)); }, o ? 0.35 : -0.35); }
    }
    [[45, [57, 60, 64, 67]], [41, [57, 60, 65, 69]], [48, [55, 60, 64, 67]], [43, [55, 59, 62, 67]]].forEach(([root, ch], n) => {
      for (const s of [0, 0.75, 1.5, 2.5, 3.5]) add(n * 4 + s, 0.3, (t, p) => soft(hz(root), t, 5) * 0.15 * Math.min(1, t * 200) * (1 - p) ** 0.7);
      ch.forEach((m, i) => { for (const s of [0.5, 2]) add(n * 4 + s, 0.75, (t, p) => (soft(hz(m), t, 7) + soft(hz(m) * 1.004, t, 7)) * 0.024 * Math.min(1, t * 90) * (1 - p) ** 1.3, i % 2 ? 0.4 : -0.4); });
    });
    [[1, 76], [1.5, 79], [2.5, 81], [5, 81], [5.5, 79], [6.5, 77], [9, 79], [9.5, 76], [10.5, 72], [12.5, 74], [13.5, 79], [14.5, 71]].forEach(([at, m]) => add(at, 0.42, (t, p) => (Math.sin(2 * Math.PI * hz(m) * t + 1.6 * Math.exp(-t * 9) * Math.sin(2 * Math.PI * hz(m) * 2 * t)) * 0.1 + saw(hz(m), t) * 0.012) * Math.min(1, t * 150) * (1 - p)));
    return buf;
  }
  function spectrum() {
    const d = new Uint8Array(an.frequencyBinCount), still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const frame = () => {
      an.getByteFrequencyData(d); g2.clearRect(0, 0, W, H); const n = Math.max(24, Math.round(W / 15)), w = (W - 56) / n; g2.fillStyle = '#4b86a6';
      for (let i = 0; i < n; i++) { const a = F(40 + i * w), z = F(40 + (i + 1) * w), k = ctx.sampleRate / an.fftSize; let v = 0; for (let q = Math.floor(a / k); q <= Math.ceil(z / k) && q < d.length; q++) v = Math.max(v, d[q]); const h = Math.min(1, (v / 255) ** 1.5 * (0.75 + 0.6 * i / n)) * (H - 40) * 0.9; g2.fillRect(41 + i * w, H - 28 - h, w - 3, h); }
      if (src) raf = setTimeout(() => requestAnimationFrame(frame), still ? 400 : 0); else g2.clearRect(0, 0, W, H);
    }; frame();
  }
  const route = () => { const on = $('#eqon').checked, t = ctx.currentTime; wet.gain.setTargetAtTime(on ? 1 : 0, t, 0.02); dry.gain.setTargetAtTime(on ? 0 : 1, t, 0.02); };
  let buffer = null;
  $('#play').onclick = async () => {
    if (src) { src.stop(); src = null; clearTimeout(raf); $('#play').textContent = 'Play'; return; }
    const AC = window.AudioContext || window.webkitAudioContext; if (!AC) { $('#say').textContent = 'This browser cannot play the demo, but you can still move the points.'; return; }
    try {
      if (!ctx) {
        ctx = new AC(); live = bands.map(() => ctx.createBiquadFilter()); live.forEach((n, i) => set(n, bands[i])); pre = ctx.createGain(); dry = ctx.createGain(); wet = ctx.createGain(); an = ctx.createAnalyser(); an.fftSize = 4096; an.smoothingTimeConstant = 0.82; an.minDecibels = -92; an.maxDecibels = -18;
        pre.connect(live[0]); live.forEach((n, i) => { if (live[i + 1]) n.connect(live[i + 1]); }); live[4].connect(wet); const out = ctx.createGain(), safe = ctx.createDynamicsCompressor(); out.gain.value = 0.6; safe.threshold.value = -6; safe.ratio.value = 12; wet.connect(out); dry.connect(out); out.connect(an); out.connect(safe); safe.connect(ctx.destination); buffer = loop(ctx);
      }
      await ctx.resume(); change(); route(); src = ctx.createBufferSource(); src.buffer = buffer; src.loop = true; src.connect(pre); src.connect(dry); src.start();
      $('#play').textContent = 'Stop'; $('#say').textContent = 'Try a preset, or switch EQ off and on to compare.'; spectrum();
    } catch { src = null; $('#say').textContent = 'The browser blocked the sound. Press Play again.'; }
  };
  $('#eqon').onchange = () => { if (ctx) route(); document.querySelectorAll('.curve, .area').forEach(e => { e.style.opacity = $('#eqon').checked ? '' : 0.15; }); };
  use(4); const watch = new ResizeObserver(draw); watch.observe($('#plot')); draw();

  /* Danger zone: the same hold-to-arm gesture as the app */
  const zone = $('#danger'), arm = $('#arm'); let hold = 0, armed = false;
  const level = v => zone.style.setProperty('--arm', v);
  const begin = () => { if (armed) { armed = false; zone.classList.remove('armed'); arm.textContent = 'Hold to arm'; level(0); return; } if (hold) return; const t0 = performance.now(); const step = t => { const k = Math.min(1, Math.max(0, (t - t0) / 1300)); level(k); if (k < 1) hold = requestAnimationFrame(step); else { hold = 0; armed = true; zone.classList.add('armed'); arm.textContent = 'Armed. Press to disarm'; } }; hold = requestAnimationFrame(step); };
  const end = () => { if (hold) { cancelAnimationFrame(hold); hold = 0; level(0); } };
  arm.addEventListener('pointerdown', e => { if (e.button === 0) begin(); }); arm.addEventListener('contextmenu', e => e.preventDefault());
  for (const n of ['pointerup', 'pointercancel', 'pointerleave', 'blur']) arm.addEventListener(n, end);
  arm.addEventListener('keydown', e => { if ((e.key === ' ' || e.key === 'Enter')) { e.preventDefault(); if (!e.repeat) begin(); } }); arm.addEventListener('keyup', end);
}
