//! Works out microphone settings from two short recordings: the quiet room, then the voice.
//! Everything runs on this PC and the recordings stay in memory.
use rustfft::{num_complex::Complex, FftPlanner};
use serde::Serialize;

#[derive(Serialize, Clone, Debug)]
pub struct Band { pub on: bool, pub t: &'static str, pub f: f64, pub g: f64, pub q: f64, pub ch: &'static str }
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Tuned {
    pub gain: f64, pub lowcut: f64, pub nr: f64,
    pub gate: bool, pub gate_t: f64, pub gate_r: f64,
    pub deess: bool, pub deess_a: f64,
    pub comp: bool, pub comp_t: f64, pub comp_r: f64, pub out: f64,
    pub bands: Vec<Band>, pub notes: Vec<String>, pub noise_db: f64, pub voice_db: f64,
}

const N: usize = 4096;
/// Long-term average speech spectrum, male and female combined (Byrne et al. 1994), third octaves from 100 Hz.
const TARGET: [(f64, f64); 21] = [
    (100., 54.4), (125., 57.7), (160., 56.8), (200., 60.2), (250., 60.3), (315., 59.0), (400., 62.1), (500., 62.1), (630., 60.5), (800., 56.8), (1000., 53.7),
    (1250., 53.0), (1600., 52.0), (2000., 48.7), (2500., 48.1), (3150., 46.8), (4000., 45.6), (5000., 44.5), (6300., 44.3), (8000., 43.7), (10000., 43.4)];

fn db(p: f64) -> f64 { 10. * (p + 1e-14).log10() }
fn pct(v: &[f64], p: f64) -> f64 {
    let mut s = v.to_vec(); s.sort_by(|a, b| a.total_cmp(b));
    if s.is_empty() { -140. } else { s[((s.len() - 1) as f64 * p) as usize] }
}
fn levels(x: &[f32], sr: f64) -> Vec<f64> {
    x.chunks_exact((sr * 0.05) as usize).map(|c| db(c.iter().map(|v| (*v as f64).powi(2)).sum::<f64>() / c.len() as f64)).collect()
}
/// Average power in third-octave bands over the frames that `keep` accepts.
fn bands(x: &[f32], sr: f64, keep: impl Fn(f64) -> bool) -> Vec<f64> {
    let fft = FftPlanner::<f64>::new().plan_fft_forward(N);
    let win: Vec<f64> = (0..N).map(|i| 0.5 - 0.5 * (2. * std::f64::consts::PI * i as f64 / N as f64).cos()).collect();
    let (mut acc, mut n) = (vec![0f64; N / 2], 0);
    let mut at = 0;
    while at + N <= x.len() {
        let f = &x[at..at + N]; at += N / 2;
        if !keep(db(f.iter().map(|v| (*v as f64).powi(2)).sum::<f64>() / N as f64)) { continue; }
        let mut b: Vec<Complex<f64>> = f.iter().zip(&win).map(|(v, w)| Complex::new(*v as f64 * w, 0.)).collect();
        fft.process(&mut b); n += 1;
        for (a, c) in acc.iter_mut().zip(&b) { *a += c.norm_sqr(); }
    }
    let k = 1. / (n.max(1) as f64 * N as f64 * N as f64 * 0.1875);
    TARGET.iter().map(|(f, _)| {
        let (lo, hi) = (f / 2f64.powf(1. / 6.), f * 2f64.powf(1. / 6.));
        let (a, b) = ((lo * N as f64 / sr) as usize, ((hi * N as f64 / sr).ceil() as usize).min(N / 2));
        acc[a.min(N / 2 - 1)..b.max(a + 1).min(N / 2)].iter().sum::<f64>() * k
    }).collect()
}
/// Median voice pitch by autocorrelation.
fn pitch(x: &[f32], sr: f64, floor: f64) -> Option<f64> {
    let step = (sr / 8000.).max(1.) as usize; let r = sr / step as f64;
    let y: Vec<f64> = x.chunks_exact(step).map(|c| c.iter().map(|v| *v as f64).sum::<f64>() / step as f64).collect();
    let w = (r * 0.05) as usize; let mut out = vec![];
    for f in y.windows(w * 2).step_by(w) {
        let e: f64 = f[..w].iter().map(|v| v * v).sum(); if db(e / w as f64) < floor { continue; }
        let (mut best, mut lag) = (0., 0);
        for l in (r / 350.) as usize..(r / 70.) as usize {
            let (mut c, mut d) = (0., 0.); for i in 0..w { c += f[i] * f[i + l]; d += f[i + l] * f[i + l]; }
            let q = c / (e * d).sqrt().max(1e-12); if q > best + 0.02 { best = q; lag = l; }
        }
        if best > 0.6 { out.push(r / lag as f64); }
    }
    (out.len() > 5).then(|| pct(&out, 0.5))
}
/// Response in dB of one EQ band. Same formulas as the plugin.
pub fn response(t: &str, f0: f64, g: f64, q: f64, f: f64, sr: f64) -> f64 {
    let a = 10f64.powf(g / 40.); let w = 2. * std::f64::consts::PI * f0 / sr; let (s, c) = w.sin_cos(); let al = s / (2. * q); let be = 2. * a.sqrt() * al;
    let (n, d) = match t {
        "LSC" => ([a * ((a + 1.) - (a - 1.) * c + be), 2. * a * ((a - 1.) - (a + 1.) * c), a * ((a + 1.) - (a - 1.) * c - be)], [(a + 1.) + (a - 1.) * c + be, -2. * ((a - 1.) + (a + 1.) * c), (a + 1.) + (a - 1.) * c - be]),
        "HSC" => ([a * ((a + 1.) + (a - 1.) * c + be), -2. * a * ((a - 1.) + (a + 1.) * c), a * ((a + 1.) + (a - 1.) * c - be)], [(a + 1.) - (a - 1.) * c + be, 2. * ((a - 1.) - (a + 1.) * c), (a + 1.) - (a - 1.) * c - be]),
        _ => ([1. + al * a, -2. * c, 1. - al * a], [1. + al / a, -2. * c, 1. - al / a]),
    };
    let v = 2. * std::f64::consts::PI * f / sr;
    let m = |k: [f64; 3]| (k[0] + k[1] * v.cos() + k[2] * (2. * v).cos()).powi(2) + (k[1] * v.sin() + k[2] * (2. * v).sin()).powi(2);
    db(m(n) / m(d))
}

pub fn tune(noise: &[f32], voice: &[f32], sr: f64) -> Result<Tuned, String> {
    let (nl, vl) = (levels(noise, sr), levels(voice, sr));
    if nl.len() < 20 || vl.len() < 60 { return Err("The recording was too short. Try again.".into()); }
    let peak = voice.iter().fold(0f32, |a, v| a.max(v.abs()));
    if peak < 1e-5 { return Err("No signal detected. Check that the microphone is not muted and that Windows allows desktop apps to access it.".into()); }
    let floor = pct(&nl, 0.5).max(-100.);
    let loud = pct(&vl, 0.95);
    if loud < floor + 8. { return Err("Speech could not be separated from background noise. Move closer to the microphone, remain silent during the first step, and try again.".into()); }
    let cut = (floor + 6.).max(loud - 22.);
    let talk: Vec<f64> = vl.iter().copied().filter(|l| *l > cut).collect();
    if talk.len() < 40 { return Err("Not enough speech was detected. Continue reading aloud until the progress bar is full.".into()); }
    let rms = db(talk.iter().map(|l| 10f64.powf(l / 10.)).sum::<f64>() / talk.len() as f64);
    let snr = rms - floor;
    let mut notes = vec![];
    if peak > 0.985 { notes.push("The microphone input is clipping. Lower its level in Windows or on the device, then calibrate again.".into()); }

    // Shape: compare the voice with average speech, ignoring overall level and anything buried in noise.
    let room = bands(noise, sr, |_| true);
    let v = bands(voice, sr, |l| l > cut);
    let f0 = pitch(voice, sr, cut);
    // Below the speaker's own pitch there is nothing to correct, only rumble.
    let from = f0.unwrap_or(100.) * 0.85;
    let real: Vec<f64> = TARGET.iter().map(|(f, _)| if *f < from || *f > sr * 0.45 { 0. } else { 1. }).collect();
    let clean: Vec<f64> = v.iter().zip(&room).map(|(a, b)| (a - b).max(a * 0.05)).collect();
    let trust: Vec<f64> = v.iter().zip(&room).map(|(a, b)| ((db(*a) - db(*b) - 1.) / 5.).clamp(0., 1.)).collect();
    let raw: Vec<f64> = clean.iter().zip(&TARGET).map(|(p, (_, t))| t - db(*p)).collect();
    let mid: Vec<f64> = (3..18).map(|i| raw[i]).collect();
    let mean = pct(&mid, 0.5);
    let want: Vec<f64> = (0..raw.len()).map(|i| {
        let (mut s, mut n) = (0., 0.);
        for j in i.saturating_sub(2)..(i + 3).min(raw.len()) { let w = real[j] / (1. + (i as f64 - j as f64).abs()); s += (raw[j] - mean) * w; n += w; }
        let f = TARGET[i].0;
        let polish = if (250. ..=400.).contains(&f) { -1. } else if (2500. ..=5000.).contains(&f) { 1.5 } else { 0. };
        if real[i] == 0. || n == 0. { return 0.; }
        // Voices differ. Small differences are character, not faults, so they are left alone.
        let e = s / n; let d = 0.9 * e.signum() * (e.abs() - 1.5).max(0.) + polish;
        d * trust[i]
    }).collect();
    let spec: [(&str, f64, f64); 6] = [("LSC", 140., 0.7), ("PK", 300., 1.0), ("PK", 750., 0.9), ("PK", 1900., 0.9), ("PK", 4200., 0.9), ("HSC", 8000., 0.7)];
    let top = sr * 0.45;
    let mut g = [0f64; 6];
    for _ in 0..40 {
        for k in 0..6 {
            if spec[k].1 > top { continue; }
            let (mut num, mut den) = (0., 0.);
            for (i, (f, _)) in TARGET.iter().enumerate() {
                if *f > top { continue; }
                let have: f64 = (0..6).map(|j| response(spec[j].0, spec[j].1, g[j], spec[j].2, *f, sr)).sum();
                let s = response(spec[k].0, spec[k].1, 1., spec[k].2, *f, sr);
                num += s * (want[i] - have); den += s * s;
            }
            g[k] = (g[k] + 0.7 * num / den.max(1e-6)).clamp(if k == 5 { -5. } else { -8. }, if k == 0 { 4. } else { 7. });
        }
    }
    let out_bands: Vec<Band> = (0..6).filter(|k| g[*k].abs() >= 0.5).map(|k| Band { on: true, t: spec[k].0, f: spec[k].1, g: (g[k] * 2.).round() / 2., q: spec[k].2, ch: "both" }).collect();
    let power = |b: &[Band]| db(clean.iter().zip(&TARGET).map(|(p, (f, _))| p * 10f64.powf(b.iter().map(|x| response(x.t, x.f, x.g, x.q, *f, sr)).sum::<f64>() / 10.)).sum());
    let eq_change = power(&out_bands) - power(&[]);

    let lowcut = (f0.unwrap_or(115.) * 0.68).clamp(60., 120.).round();
    let gain = ((-24. - rms).clamp(-12., 30.) * 2.).round() / 2.;
    let nr: f64 = if snr > 48. { 30. } else if snr > 36. { 60. } else if snr > 25. { 80. } else { 95. };
    // Noise removal pushes the room down before the gate sees it.
    let left = floor + gain + (20. * (1. - nr / 100.).log10()).max(-30.);
    // The gate watches peaks, and noise peaks reach about 13 dB above their average.
    let gate_t = (left + 16.).clamp(-68., -36.).round();
    let gate_r = if snr > 30. { 18. } else { 10. };

    // Sharp S sounds: how much louder the hiss band gets in the sharpest moments than on average.
    let hiss: Vec<f64> = voice.chunks_exact(N).filter_map(|c| {
        let b = bands(c, sr, |l| l > cut); let all: f64 = b.iter().sum(); (all > 1e-12).then(|| b[17..].iter().sum::<f64>() / all)
    }).collect();
    let sharp = db(pct(&hiss, 0.95));
    let boost = out_bands.iter().map(|b| response(b.t, b.f, b.g, b.q, 6500., sr)).sum::<f64>();
    let deess_a = (((sharp + boost + 14.) / 18.).clamp(0., 0.6) * 20.).round() * 5.;

    let (comp_t, comp_r) = (-24., 3.);
    let squeezed: Vec<f64> = talk.iter().map(|l| { let x = l + gain + eq_change; let o = (x + 3. - comp_t).max(0.); 10f64.powf((x - o * (1. - 1. / comp_r)) / 10.) }).collect();
    let out = (((-18. - db(squeezed.iter().sum::<f64>() / squeezed.len() as f64)).clamp(-6., 14.)) * 2.).round() / 2.;

    notes.push(if gain > 1. { format!("Input gain increased by {gain:.0} dB.") } else if gain < -1. { format!("Input gain reduced by {:.0} dB to provide headroom.", -gain) } else { "Input gain did not need adjustment.".into() });
    notes.push(if snr > 48. { "Low background noise detected. Light noise suppression applied.".into() } else if snr > 25. { format!("Noise suppression applied. Background noise was {snr:.0} dB below your voice.") } else { "High background noise detected. Strong noise suppression applied. Moving closer to the microphone will improve quality.".into() });
    if let Some(b) = out_bands.iter().max_by(|a, b| a.g.abs().total_cmp(&b.g.abs())).filter(|b| b.g.abs() >= 1.5) {
        let place = if b.f < 200. { "boominess" } else if b.f < 500. { "muddiness" } else if b.f < 1200. { "boxiness" } else if b.f < 3000. { "nasal tone" } else if b.f < 6000. { "clarity" } else { "air" };
        notes.push(if b.g < 0. { format!("Main EQ correction: reduced {}.", if b.f < 3000. { place } else { "harshness" }) } else { format!("Main EQ correction: increased {}.", match place { "boominess" => "low-end warmth", "muddiness" => "body", "boxiness" => "midrange", "nasal tone" => "presence", p => p }) });
    }
    if deess_a >= 25. { notes.push("De-esser enabled to reduce sibilance.".into()); }
    Ok(Tuned { gain, lowcut, nr, gate: snr > 14., gate_t, gate_r, deess: deess_a >= 10., deess_a, comp: true, comp_t, comp_r, out, bands: out_bands, notes, noise_db: floor.round(), voice_db: rms.round() })
}
