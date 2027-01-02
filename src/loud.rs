//! Loudness in LUFS, measured the way ITU-R BS.1770 and EBU R 128 describe it.
use crate::audio::{capture, Source};
use serde::Serialize;
use std::{collections::VecDeque, f64::consts::PI, sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex}, thread, time::{Duration, Instant}};

#[derive(Clone, Copy, Default)]
struct Biquad { b: [f64; 3], a: [f64; 2], z: [[f64; 2]; 2] }
impl Biquad {
    fn run(&mut self, c: usize, x: f64) -> f64 {
        let z = &mut self.z[c]; let y = self.b[0] * x + z[0];
        z[0] = self.b[1] * x - self.a[0] * y + z[1]; z[1] = self.b[2] * x - self.a[1] * y; y
    }
}
/// The K-weighting curve: a high shelf for the head, then a high-pass.
fn weighting(rate: f64) -> [Biquad; 2] {
    let (k, q) = ((PI * 1681.974450955533 / rate).tan(), 0.7071752369554196);
    let vh = 10f64.powf(3.999843853973347 / 20.); let vb = vh.powf(0.4996667741545416); let a0 = 1. + k / q + k * k;
    let shelf = Biquad { b: [(vh + vb * k / q + k * k) / a0, 2. * (k * k - vh) / a0, (vh - vb * k / q + k * k) / a0], a: [2. * (k * k - 1.) / a0, (1. - k / q + k * k) / a0], ..Default::default() };
    let (k, q) = ((PI * 38.13547087602444 / rate).tan(), 0.5003270373238773); let a0 = 1. + k / q + k * k;
    [shelf, Biquad { b: [1., -2., 1.], a: [2. * (k * k - 1.) / a0, (1. - k / q + k * k) / a0], ..Default::default() }]
}
fn lufs(power: f64) -> f64 { -0.691 + 10. * power.max(1e-12).log10() }

const BINS: usize = 800; // 0.1 LU each, from -70 up: hours of sound in a fixed amount of memory
const HISTORY: usize = 180;

struct Gauge { rate: u32, k: [Biquad; 2], sum: f64, n: usize, tenths: VecDeque<f64>, count: Vec<u64>, power: Vec<f64>, peak: f32, blocks: u64, history: VecDeque<Option<f32>> }
impl Default for Gauge { fn default() -> Self { Gauge { rate: 0, k: Default::default(), sum: 0., n: 0, tenths: VecDeque::new(), count: vec![0; BINS], power: vec![0.; BINS], peak: 0., blocks: 0, history: VecDeque::new() } } }
impl Gauge {
    fn feed(&mut self, x: &[f32], rate: u32) {
        if rate != self.rate { self.rate = rate; self.k = weighting(rate as f64); self.gap(); }
        for f in x.chunks_exact(2) {
            for (c, v) in f.iter().enumerate() {
                let v = if v.is_finite() { *v } else { 0. }; self.peak = self.peak.max(v.abs());
                let y = self.k[0].run(c, v as f64); let y = self.k[1].run(c, y); self.sum += y * y;
            }
            self.n += 1;
            if self.n >= (self.rate / 10).max(1) as usize { self.tenth(); }
        }
    }
    fn tenth(&mut self) {
        self.tenths.push_back(self.sum / self.n as f64); if self.tenths.len() > 30 { self.tenths.pop_front(); }
        self.sum = 0.; self.n = 0; self.blocks += 1;
        if let Some(p) = self.over(4) {
            let l = lufs(p); // blocks below -70 LUFS are silence and never count
            if l > -70. { let b = (((l + 70.) * 10.) as usize).min(BINS - 1); self.count[b] += 1; self.power[b] += p; }
        }
        if self.blocks % 10 == 0 { self.history.push_back(self.short()); if self.history.len() > HISTORY { self.history.pop_front(); } }
    }
    fn over(&self, n: usize) -> Option<f64> { (self.tenths.len() >= n).then(|| self.tenths.iter().rev().take(n).sum::<f64>() / n as f64) }
    /// Nothing arrives while an output is silent, so old sound must not linger in the short windows.
    fn gap(&mut self) { self.tenths.clear(); self.sum = 0.; self.n = 0; }
    fn show(p: Option<f64>) -> Option<f32> { p.map(lufs).filter(|l| *l > -70.).map(|l| l as f32) }
    fn momentary(&self) -> Option<f32> { Self::show(self.over(4)) }
    fn short(&self) -> Option<f32> { Self::show(self.over(30)) }
    fn integrated(&self) -> Option<f32> {
        let mean = |from: usize| { let n: u64 = self.count[from..].iter().sum(); (n > 0).then(|| self.power[from..].iter().sum::<f64>() / n as f64) };
        let gate = lufs(mean(0)?) - 10.; // the relative gate
        Self::show(mean((((gate + 70.) * 10.).max(0.) as usize).min(BINS - 1)))
    }
}

#[derive(Serialize, Default)]
pub struct Reading { on: bool, state: String, momentary: Option<f32>, short: Option<f32>, integrated: Option<f32>, peak: Option<f32>, secs: u64, history: Vec<Option<f32>> }

struct Job { stop: Arc<AtomicBool>, since: Instant }
struct Inner { g: Gauge, state: String, last: Instant }
#[derive(Default)]
pub struct Loudness { job: Option<Job>, held: u64, inner: Option<Arc<Mutex<Inner>>> }
impl Loudness {
    pub fn start(&mut self, src: Source) {
        self.stop();
        let (stop, inner) = (Arc::new(AtomicBool::new(false)), Arc::new(Mutex::new(Inner { g: Gauge::default(), state: String::new(), last: Instant::now() })));
        self.job = Some(Job { stop: stop.clone(), since: Instant::now() }); self.inner = Some(inner.clone()); self.held = 0;
        thread::spawn(move || {
            crate::win::com();
            while !stop.load(Ordering::Relaxed) {
                let r = capture(&src, &stop, &mut || inner.lock().unwrap().state = "on".into(), &mut |x, rate| {
                    let mut i = inner.lock().unwrap();
                    if i.last.elapsed() > Duration::from_millis(400) { i.g.gap(); }
                    i.last = Instant::now(); i.g.feed(x, rate);
                });
                if let Err(e) = r { inner.lock().unwrap().state = e; }
                for _ in 0..10 { if stop.load(Ordering::Relaxed) { break; } thread::sleep(Duration::from_millis(100)); }
            }
        });
    }
    /// Ends the measurement and keeps the result on screen.
    pub fn stop(&mut self) { if let Some(j) = self.job.take() { j.stop.store(true, Ordering::Relaxed); self.held = j.since.elapsed().as_secs(); } }
    pub fn reset(&mut self) {
        if let Some(i) = &self.inner { let mut i = i.lock().unwrap(); i.g = Gauge::default(); }
        self.held = 0; if let Some(j) = &mut self.job { j.since = Instant::now(); }
    }
    pub fn read(&self) -> Reading {
        let Some(i) = &self.inner else { return Reading::default() }; let i = i.lock().unwrap();
        let now = self.job.is_some() && i.last.elapsed() < Duration::from_millis(600);
        Reading { on: self.job.is_some(), state: i.state.clone(), momentary: i.g.momentary().filter(|_| now), short: i.g.short().filter(|_| now), integrated: i.g.integrated(),
            peak: (i.g.peak > 0.00001).then(|| 20. * i.g.peak.log10()), secs: self.job.as_ref().map_or(self.held, |j| j.since.elapsed().as_secs()), history: i.g.history.iter().copied().collect() }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn tone(g: &mut Gauge, rate: u32, secs: f64, db: f64, left: bool) {
        let a = 10f64.powf(db / 20.); let n = (rate as f64 * secs) as usize;
        let x: Vec<f32> = (0..n).flat_map(|i| { let v = (a * (2. * PI * 1000. * i as f64 / rate as f64).sin()) as f32; [v, if left { 0. } else { v }] }).collect();
        for c in x.chunks(882) { g.feed(c, rate); }
    }
    fn near(a: Option<f32>, b: f32) { let a = a.unwrap(); assert!((a - b).abs() < 0.11, "{a} is not {b}"); }
    #[test]
    fn matches_the_ebu_test_signals() { // EBU Tech 3341, cases 1 to 5
        for rate in [44100, 48000, 96000] { for db in [-23., -33.] { let mut g = Gauge::default(); tone(&mut g, rate, 20., db, false); near(g.integrated(), db as f32); near(g.momentary(), db as f32); near(g.short(), db as f32); } }
        let mut g = Gauge::default(); for (s, d) in [(10., -36.), (60., -23.), (10., -36.)] { tone(&mut g, 48000, s, d, false); } near(g.integrated(), -23.);
        let mut g = Gauge::default(); for (s, d) in [(10., -72.), (10., -36.), (60., -23.), (10., -36.), (10., -72.)] { tone(&mut g, 48000, s, d, false); } near(g.integrated(), -23.);
        let mut g = Gauge::default(); for (s, d) in [(20., -26.), (20.1, -20.), (20., -26.)] { tone(&mut g, 48000, s, d, false); } near(g.integrated(), -23.);
        let mut g = Gauge::default(); tone(&mut g, 48000, 5., 0., true); near(g.integrated(), -3.01); assert!((g.peak - 1.).abs() < 0.001);
    }
    #[test]
    fn silence_and_gaps() {
        let mut g = Gauge::default(); assert!(g.integrated().is_none() && g.momentary().is_none()); g.feed(&vec![0.; 96000 * 4], 48000); assert!(g.integrated().is_none() && g.short().is_none());
        tone(&mut g, 48000, 40., -20., false); g.gap(); assert!(g.momentary().is_none()); near(g.integrated(), -20.); assert_eq!(g.history.len(), 44);
        g.feed(&[f32::NAN, f32::INFINITY], 48000); assert!(g.peak.is_finite());
    }
    #[cfg(not(windows))]
    #[test]
    fn runs_and_stops() {
        let mut l = Loudness::default(); assert!(!l.read().on); l.start(Source::Out { id: "default".into() }); thread::sleep(Duration::from_millis(900)); let r = l.read(); assert!(r.on && r.state == "on" && r.momentary.is_some());
        l.stop(); let r = l.read(); assert!(!r.on && r.momentary.is_none() && r.integrated.is_some()); l.reset(); assert!(l.read().integrated.is_none());
    }
}
