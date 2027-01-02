//! Microphone plugin files, audio capture for tuning and passthrough, and the Windows mixer.
use memmap2::MmapMut;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs, io, path::{Path, PathBuf}, sync::{atomic::{fence, AtomicBool, Ordering}, Arc, Mutex}, thread, time::{Duration, Instant}};

pub const PLUGIN: &[u8] = include_bytes!("../mic/out/PassbandMic.dll");
/// Runs VST3 and CLAP plugins inside Equalizer APO. Sits next to the other one, with the same tag.
pub const BRIDGE: &[u8] = include_bytes!("../mic/out/PassbandBridge.dll");
const MAGIC: u32 = 0x3243_4D50;
pub const PARAMS: usize = 96;
pub const METERS: usize = 32;
const SLOTS: usize = 4;
pub const SOURCES: usize = 6;
pub const BUSES: usize = 3;
/// Where the plugin and buses report the level they send out.
const M_FINAL: usize = 8;
const RING: usize = 32768;
const CONTROL_LEN: usize = 64 + SLOTS * (PARAMS + METERS) * 4;
const RING_LEN: usize = 64 + RING * 8;
const FEED_LEN: usize = SOURCES * RING_LEN;

/// The two files both sides keep in memory. Layout is mic/shared.h.
pub struct Shared { ctl: MmapMut, feed: MmapMut, pub plugin: PathBuf, pub bridge: PathBuf }

fn map(p: &Path, len: usize) -> io::Result<MmapMut> {
    let mut o = fs::OpenOptions::new();
    o.read(true).write(true).create(true).truncate(false);
    // "Temporary" asks Windows to keep it in memory instead of writing it to the disk over and over.
    #[cfg(windows)]
    { use std::os::windows::fs::OpenOptionsExt; o.attributes(0x100); }
    let f = o.open(p)?;
    if f.metadata()?.len() < len as u64 { f.set_len(len as u64)?; }
    unsafe { MmapMut::map_mut(&f) }
}

impl Shared {
    pub fn open(config: &Path) -> io::Result<Shared> {
        let d = config.join("passband");
        fs::create_dir_all(&d)?;
        // Windows audio keeps the plugin loaded, so a new version needs a new name.
        let tag: String = Sha256::new().chain_update(PLUGIN).chain_update(BRIDGE).finalize().iter().take(4).map(|b| format!("{b:02x}")).collect();
        let (plugin, bridge) = (d.join(format!("PassbandMic-{tag}.dll")), d.join(format!("PassbandBridge-{tag}.dll")));
        for (p, b) in [(&plugin, PLUGIN), (&bridge, BRIDGE)] { if fs::read(p).map(|x| x != b).unwrap_or(true) { fs::write(p, b)?; } }
        for e in fs::read_dir(&d)?.flatten() {
            let n = e.file_name().to_string_lossy().into_owned();
            if (n.starts_with("PassbandMic-") || n.starts_with("PassbandBridge-") || n == "mic.bin" || n == "feed.bin") && e.path() != plugin && e.path() != bridge { let _ = fs::remove_file(e.path()); }
        }
        let mut s = Shared { ctl: map(&d.join("mic2.bin"), CONTROL_LEN)?, feed: map(&d.join("feed2.bin"), FEED_LEN)?, plugin, bridge };
        if s.ctl[..4] != MAGIC.to_le_bytes() { s.ctl[..CONTROL_LEN].fill(0); s.ctl[..4].copy_from_slice(&MAGIC.to_le_bytes()); }
        Ok(s)
    }
    pub fn set_params(&mut self, slot: usize, p: &[f32]) {
        if slot >= SLOTS { return; }
        let at = unsafe { self.ctl.as_mut_ptr().add(64 + slot * (PARAMS + METERS) * 4) as *mut f32 };
        for (i, v) in p.iter().take(PARAMS).enumerate() { unsafe { at.add(i).write_volatile(if v.is_finite() { *v } else { 0. }) } }
    }
    pub fn meters(&self, slot: usize) -> Vec<f32> {
        if slot >= SLOTS { return vec![]; }
        let at = unsafe { self.ctl.as_ptr().add(64 + slot * (PARAMS + METERS) * 4 + PARAMS * 4) as *const f32 };
        (0..METERS).map(|i| { let v = unsafe { at.add(i).read_volatile() }; if v.is_finite() { v } else { 0. } }).collect()
    }
    fn ring(&mut self, i: usize) -> Ring { Ring { p: unsafe { self.feed.as_mut_ptr().add(i * RING_LEN) }, w: 0 } }
}

/// Write end of one source. The map lives as long as the program.
struct Ring { p: *mut u8, w: u32 }
unsafe impl Send for Ring {}
impl Ring {
    fn push(&mut self, s: &[f32], rate: u32) {
        unsafe {
            let (w, r, d) = (self.p as *mut u32, self.p.add(4) as *mut f32, self.p.add(64) as *mut f32);
            if self.w == 0 { self.w = w.read_volatile(); }
            r.write_volatile(rate as f32);
            for f in s.chunks_exact(2) {
                let i = (self.w as usize & (RING - 1)) * 2;
                d.add(i).write_volatile(f[0]); d.add(i + 1).write_volatile(f[1]); self.w = self.w.wrapping_add(1);
            }
            fence(Ordering::Release);
            w.write_volatile(self.w);
        }
    }
}

#[derive(Deserialize, Clone, PartialEq, Debug, Default)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Source { #[default] Off, Out { id: String }, In { id: String }, App { id: String, #[serde(default)] except: bool } }

struct Job { src: Source, stop: Arc<AtomicBool> }
/// What the mixer page shows for one strip.
#[derive(Serialize, Clone, Default)]
pub struct Live { pub state: String, pub peak: f32 }
pub struct Feeds { jobs: Vec<Option<Job>>, pub state: Arc<Mutex<Vec<Live>>> }
impl Default for Feeds { fn default() -> Self { Feeds { jobs: (0..SOURCES).map(|_| None).collect(), state: Arc::new(Mutex::new(vec![Live::default(); SOURCES])) } } }
impl Feeds {
    pub fn set(&mut self, want: Vec<Source>, sh: &mut Shared) {
        for i in 0..SOURCES {
            let w = want.get(i).cloned().unwrap_or_default();
            if self.jobs[i].as_ref().map(|j| &j.src) == Some(&w) { continue; }
            if let Some(j) = self.jobs[i].take() { j.stop.store(true, Ordering::Relaxed); }
            self.state.lock().unwrap()[i] = Live::default();
            if w == Source::Off { continue; }
            let stop = Arc::new(AtomicBool::new(false));
            self.jobs[i] = Some(Job { src: w.clone(), stop: stop.clone() });
            let (mut ring, state) = (sh.ring(i), self.state.clone());
            thread::spawn(move || {
                crate::win::com();
                while !stop.load(Ordering::Relaxed) {
                    let r = capture(&w, &stop, &mut || if !stop.load(Ordering::Relaxed) { state.lock().unwrap()[i].state = "on".into(); }, &mut |s, rate| if !stop.load(Ordering::Relaxed) {
                        ring.push(s, rate);
                        let p = s.iter().fold(0f32, |a, v| a.max(v.abs()));
                        let mut st = state.lock().unwrap(); st[i].peak = p.max(st[i].peak * 0.96);
                    });
                    if stop.load(Ordering::Relaxed) { break; }
                    let ok = r.is_ok(); // the source moved: follow it at once
                    if let Err(e) = r { state.lock().unwrap()[i] = Live { state: e, peak: 0. }; }
                    for _ in 0..if ok { 1 } else { 15 } { if stop.load(Ordering::Relaxed) { break; } thread::sleep(Duration::from_millis(100)); }
                }
            });
        }
    }
}

type Core = std::ffi::c_void;
extern "C" {
    fn pb_new() -> *mut Core;
    fn pb_free(m: *mut Core);
    fn pb_rate(m: *mut Core, rate: f32);
    fn pb_cushion(m: *mut Core, secs: f32);
    fn pb_attach(m: *mut Core, control: *mut u8, feed: *mut u8, slot: i32, stage: i32);
    fn pb_run(m: *mut Core, input: *mut *mut f32, output: *mut *mut f32, n: i32);
}
#[derive(Clone, Copy)]
struct Ptr(*mut u8);
unsafe impl Send for Ptr {}
impl Ptr { fn get(self) -> *mut u8 { self.0 } }

/// The A outputs: each one mixes the sources with its own levels and plays them on a device.
pub struct Buses { jobs: Vec<Option<(String, Arc<AtomicBool>)>>, control: Vec<Ptr>, pub state: Arc<Mutex<Vec<String>>> }
impl Default for Buses {
    fn default() -> Self {
        // Kept for the life of the program, because audio threads read it.
        let control = (0..BUSES).map(|_| Ptr(Box::leak(vec![0u32; CONTROL_LEN / 4].into_boxed_slice()).as_mut_ptr() as *mut u8)).collect();
        Buses { jobs: (0..BUSES).map(|_| None).collect(), control, state: Arc::new(Mutex::new(vec![String::new(); BUSES])) }
    }
}
impl Buses {
    pub fn params(&self, bus: usize, p: &[f32]) {
        let Some(c) = self.control.get(bus) else { return };
        let at = unsafe { c.get().add(64) as *mut f32 };
        for (i, v) in p.iter().take(PARAMS).enumerate() { unsafe { at.add(i).write_volatile(if v.is_finite() { *v } else { 0. }) } }
    }
    pub fn peak(&self, bus: usize) -> f32 { let v = unsafe { (self.control[bus].get().add(64 + (PARAMS + M_FINAL) * 4) as *const f32).read_volatile() }; if self.jobs[bus].is_some() && v.is_finite() { v } else { 0. } }
    pub fn set(&mut self, want: Vec<String>, sh: &mut Shared) {
        for i in 0..BUSES {
            let id = want.get(i).cloned().unwrap_or_default();
            if self.jobs[i].as_ref().map(|j| j.0.as_str()).unwrap_or("") == id { continue; }
            if let Some(j) = self.jobs[i].take() { j.1.store(true, Ordering::Relaxed); }
            self.state.lock().unwrap()[i].clear();
            if id.is_empty() { continue; }
            let stop = Arc::new(AtomicBool::new(false));
            self.jobs[i] = Some((id.clone(), stop.clone()));
            let (ctl, feed, state) = (self.control[i], Ptr(sh.feed.as_mut_ptr()), self.state.clone());
            thread::spawn(move || {
                crate::win::com();
                let core = unsafe { let c = pb_new(); if c.is_null() { return; } pb_attach(c, ctl.get(), feed.get(), 0, 1); pb_cushion(c, 0.028); c };
                let (mut rate, mut a, mut b, mut q) = (0u32, vec![], vec![], vec![]);
                while !stop.load(Ordering::Relaxed) {
                    let r = render(&id, &stop, &mut || if !stop.load(Ordering::Relaxed) { state.lock().unwrap()[i] = "on".into(); }, &mut |out, hz| {
                        let n = out.len() / 2;
                        if rate != hz { rate = hz; unsafe { pb_rate(core, hz as f32) } }
                        a.clear(); a.resize(n, 0f32); b.clear(); b.resize(n, 0f32); q.clear(); q.resize(n, 0f32);
                        let (mut i, mut o) = ([q.as_mut_ptr(), q.as_mut_ptr()], [a.as_mut_ptr(), b.as_mut_ptr()]);
                        unsafe { pb_run(core, i.as_mut_ptr(), o.as_mut_ptr(), n as i32) }
                        for (f, (l, r)) in out.chunks_exact_mut(2).zip(a.iter().zip(&b)) { f[0] = *l; f[1] = *r; }
                    });
                    if stop.load(Ordering::Relaxed) { break; }
                    if let Err(e) = r { state.lock().unwrap()[i] = e; }
                    for _ in 0..15 { if stop.load(Ordering::Relaxed) { break; } thread::sleep(Duration::from_millis(100)); }
                }
                unsafe { pb_free(core) }
            });
        }
    }
}

/// Keeps one microphone open while its page is showing, so meters move and recordings start at once.
#[derive(Default)]
pub struct Listener { guid: String, stop: Option<Arc<AtomicBool>>, rec: Arc<Mutex<Rec>>, live: Arc<Mutex<Option<Ring>>>, mon: Option<Arc<AtomicBool>>, mon_state: Arc<Mutex<String>> }
#[derive(Default)]
struct Rec { on: bool, rate: u32, data: Vec<f32>, error: String }
impl Listener {
    pub fn watch(&mut self, guid: &str) {
        if self.guid == guid { return; }
        self.monitor(false);
        if let Some(s) = self.stop.take() { s.store(true, Ordering::Relaxed); }
        self.guid = guid.into();
        self.rec = Default::default();
        if guid.is_empty() { return; }
        let (stop, rec, src, live) = (Arc::new(AtomicBool::new(false)), self.rec.clone(), Source::In { id: guid.into() }, self.live.clone());
        self.stop = Some(stop.clone());
        thread::spawn(move || {
            crate::win::com();
            while !stop.load(Ordering::Relaxed) {
                let e = capture(&src, &stop, &mut || rec.lock().unwrap().error.clear(), &mut |s, rate| {
                    if !stop.load(Ordering::Relaxed) { if let Some(r) = live.lock().unwrap().as_mut() { r.push(s, rate); } }
                    let mut r = rec.lock().unwrap();
                    r.rate = rate;
                    if r.on && r.data.len() < rate as usize * 40 {
                        let (l, rr) = s.chunks_exact(2).fold((0f32, 0f32), |a, f| (a.0.max(f[0].abs()), a.1.max(f[1].abs())));
                        // One-sided mics: take the side that carries the voice.
                        let (a, b) = if rr < l * 0.1 { (1., 0.) } else if l < rr * 0.1 { (0., 1.) } else { (0.5, 0.5) };
                        r.data.extend(s.chunks_exact(2).map(|f| f[0] * a + f[1] * b));
                    }
                });
                if let Err(e) = e { rec.lock().unwrap().error = e; }
                if !stop.load(Ordering::Relaxed) { thread::sleep(Duration::from_millis(700)); }
            }
        });
    }
    /// Plays the open microphone, after its effects, on the current output. Stops by itself if it starts to howl.
    pub fn monitor(&mut self, on: bool) {
        if let Some(s) = self.mon.take() { s.store(true, Ordering::Relaxed); *self.live.lock().unwrap() = None; }
        // A new cell each time, so a player that is still closing cannot report into the next one.
        self.mon_state = Default::default();
        if !on || self.guid.is_empty() { return; }
        // One source at full level, kept in the middle. Allocated once, because audio threads hold on to it.
        static MEM: std::sync::OnceLock<(usize, usize)> = std::sync::OnceLock::new();
        let (ctl, feed) = *MEM.get_or_init(|| {
            let zeros = |n: usize| Box::leak(vec![0u32; n / 4].into_boxed_slice()).as_mut_ptr() as usize;
            let (c, f) = (zeros(CONTROL_LEN), zeros(RING_LEN * SOURCES));
            for (i, v) in [(15, -1f32), (16, 1.), (28, 1.)] { unsafe { ((c + 64) as *mut f32).add(i).write_volatile(v) } }
            (c, f)
        });
        let (stop, state, live) = (Arc::new(AtomicBool::new(false)), self.mon_state.clone(), self.live.clone());
        self.mon = Some(stop.clone()); *state.lock().unwrap() = "on".into();
        *live.lock().unwrap() = Some(Ring { p: feed as *mut u8, w: 0 });
        thread::spawn(move || {
            crate::win::com();
            let core = unsafe { let c = pb_new(); if c.is_null() { *state.lock().unwrap() = "Not enough memory.".into(); return; } pb_attach(c, ctl as *mut u8, feed as *mut u8, 0, 1); pb_cushion(c, 0.02); c };
            let (mut rate, mut a, mut b, mut q, mut howl) = (0u32, vec![], vec![], vec![], Howl::default());
            while !stop.load(Ordering::Relaxed) {
                let r = render("default", &stop, &mut || {}, &mut |out, hz| {
                    let n = out.len() / 2;
                    if rate != hz { rate = hz; unsafe { pb_rate(core, hz as f32) } }
                    a.clear(); a.resize(n, 0f32); b.clear(); b.resize(n, 0f32); q.clear(); q.resize(n, 0f32);
                    let (mut i, mut o) = ([q.as_mut_ptr(), q.as_mut_ptr()], [a.as_mut_ptr(), b.as_mut_ptr()]);
                    unsafe { pb_run(core, i.as_mut_ptr(), o.as_mut_ptr(), n as i32) }
                    if howl.heard(&a, hz) { *state.lock().unwrap() = "howl".into(); stop.store(true, Ordering::Relaxed); }
                    if stop.load(Ordering::Relaxed) { return; }
                    for (f, (l, r)) in out.chunks_exact_mut(2).zip(a.iter().zip(&b)) { f[0] = *l; f[1] = *r; }
                });
                if stop.load(Ordering::Relaxed) { break; }
                if let Err(e) = r { *state.lock().unwrap() = e; break; } // Ok means the default output changed: open the new one
            }
            unsafe { pb_free(core) }
        });
    }
    /// "on", "howl", an error, or nothing.
    pub fn monitoring(&self) -> String { self.mon_state.lock().unwrap().clone() }
    pub fn recorder(&self) -> Recorder { Recorder(self.rec.clone()) }
}
/// Feedback is loud without a break. Speech dips between syllables, so it never fills two seconds.
#[derive(Default)]
struct Howl { sum: f32, n: u32, run: u32 }
impl Howl {
    fn heard(&mut self, x: &[f32], hz: u32) -> bool {
        for v in x {
            self.sum += v * v; self.n += 1;
            if self.n >= hz / 20 { self.run = if self.sum / self.n as f32 > 0.0225 { self.run + 1 } else { 0 }; self.sum = 0.; self.n = 0; }
        }
        self.run >= 40
    }
}
pub struct Recorder(Arc<Mutex<Rec>>);
impl Recorder {
    pub fn take(&self, secs: f32) -> Result<(Vec<f32>, u32), String> {
        { let mut r = self.0.lock().unwrap(); r.data.clear(); r.on = true; }
        let t = Instant::now();
        let r = loop {
            thread::sleep(Duration::from_millis(30));
            let mut r = self.0.lock().unwrap();
            let need = (r.rate as f32 * secs) as usize;
            if r.rate > 0 && r.data.len() >= need { break Ok((r.data[..need].to_vec(), r.rate)); }
            if t.elapsed().as_secs_f32() > secs + 3. { break Err(if r.error.is_empty() { "No audio was received from the microphone. Check that it is connected and not in exclusive use by another application.".into() } else { std::mem::take(&mut r.error) }); }
        };
        let mut g = self.0.lock().unwrap(); g.on = false; g.data = vec![];
        r
    }
}

pub fn wav(x: &[f32], rate: u32) -> Vec<u8> {
    let n = x.len() as u32 * 2; let mut o = Vec::with_capacity(44 + n as usize);
    o.extend(b"RIFF"); o.extend((36 + n).to_le_bytes()); o.extend(b"WAVEfmt "); o.extend(16u32.to_le_bytes()); o.extend(1u16.to_le_bytes()); o.extend(1u16.to_le_bytes());
    o.extend(rate.to_le_bytes()); o.extend((rate * 2).to_le_bytes()); o.extend(2u16.to_le_bytes()); o.extend(16u16.to_le_bytes()); o.extend(b"data"); o.extend(n.to_le_bytes());
    for v in x { o.extend(((v.clamp(-1., 1.) * 32767.) as i16).to_le_bytes()); }
    o
}

#[derive(Serialize, Clone, Default)]
pub struct Strip { pub id: String, pub kind: &'static str, pub name: String, pub sub: String, pub vol: f32, pub mute: bool, pub peak: f32, pub main: bool }

/// An app with an open window, for the picker.
#[derive(Serialize, Clone, Default)]
pub struct App { pub id: String, pub name: String }

/// Windows hands out icons as blue, green, red, alpha. Old icons leave alpha empty, which means fully visible.
#[cfg_attr(not(windows), allow(dead_code))]
fn icon_png(mut px: Vec<u8>, w: u32, h: u32) -> Option<String> {
    use base64::Engine;
    if px.len() != (w * h * 4) as usize { return None; }
    let solid = px.chunks_exact(4).all(|p| p[3] == 0);
    for p in px.chunks_exact_mut(4) { p.swap(0, 2); if solid { p[3] = 255; } }
    let mut out = vec![];
    { let mut e = png::Encoder::new(&mut out, w, h); e.set_color(png::ColorType::Rgba); e.set_depth(png::BitDepth::Eight); e.write_header().ok()?.write_image_data(&px).ok()?; }
    Some(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(out)))
}

/// Turns raw device bytes into stereo floats.
#[cfg_attr(not(windows), allow(dead_code))]
fn stereo(b: &[u8], ch: usize, bits: usize, float: bool, out: &mut Vec<f32>) {
    out.clear();
    let w = bits / 8;
    if ch == 0 || w == 0 { return; }
    let rd = |s: &[u8]| -> f32 { match (bits, float) {
        (32, true) => f32::from_le_bytes([s[0], s[1], s[2], s[3]]),
        (16, _) => i16::from_le_bytes([s[0], s[1]]) as f32 / 32768.,
        (24, _) => (i32::from_le_bytes([0, s[0], s[1], s[2]]) >> 8) as f32 / 8388608.,
        (32, false) => i32::from_le_bytes([s[0], s[1], s[2], s[3]]) as f32 / 2147483648.,
        _ => 0. } };
    for f in b.chunks_exact(w * ch) {
        let l = rd(f); let r = if ch > 1 { rd(&f[w..]) } else { l };
        // Surround: the centre channel carries dialogue, so fold it in.
        let c = if ch >= 6 { rd(&f[2 * w..]) * 0.7 } else { 0. };
        for v in [l + c, r + c] { out.push(if v.is_finite() { v } else { 0. }); }
    }
}

/// Stereo floats into whatever the device wants. Extra speakers stay silent.
#[cfg_attr(not(windows), allow(dead_code))]
fn unstereo(x: &[f32], ch: usize, bits: usize, float: bool, out: &mut [u8]) {
    let w = bits / 8;
    if ch == 0 || w == 0 { return; }
    out.fill(0);
    for (f, o) in x.chunks_exact(2).zip(out.chunks_exact_mut(w * ch)) {
        for c in 0..ch.min(2) {
            let v = if ch == 1 { (f[0] + f[1]) * 0.5 } else { f[c] }.clamp(-1., 1.);
            let s = &mut o[c * w..(c + 1) * w];
            match (bits, float) {
                (32, true) => s.copy_from_slice(&v.to_le_bytes()),
                (16, _) => s.copy_from_slice(&((v * 32767.) as i16).to_le_bytes()),
                (24, _) => s.copy_from_slice(&((v * 8388607.) as i32).to_le_bytes()[..3]),
                (32, false) => s.copy_from_slice(&((v as f64 * 2147483647.) as i32).to_le_bytes()),
                _ => {}
            }
        }
    }
}

/// Which process to capture for an app: the top of the tree that is playing, because an app can run several copies.
/// `ps` is (id, parent, exe); `playing` is (process with an audio session, whether it is making sound now).
#[cfg_attr(not(windows), allow(dead_code))]
fn choose(ps: &[(u32, u32, String)], playing: &[(u32, bool)], exe: &str) -> Option<u32> {
    let find = |id: u32| ps.iter().find(|p| p.0 == id);
    let line = |id: u32| { let mut v = vec![id]; while let Some(p) = find(*v.last().unwrap()) { if v.len() > 40 || v.contains(&p.1) || find(p.1).is_none() { break; } v.push(p.1); } v };
    let top = |id: u32| line(id).into_iter().take_while(|q| find(*q).is_some_and(|p| p.2 == exe)).last();
    // The session can belong to a helper with another name, so look up its line for the app itself.
    let owner = |id: u32| line(id).into_iter().find(|q| find(*q).is_some_and(|p| p.2 == exe)).and_then(top);
    playing.iter().filter(|s| s.1).chain(playing.iter()).find_map(|s| owner(s.0)).or_else(|| ps.iter().find(|p| p.2 == exe).and_then(|p| top(p.0)))
}

const WEBVIEW: &str = "msedgewebview2.exe";
/// The program a WebView2 process belongs to.
#[cfg_attr(not(windows), allow(dead_code))]
fn host(ps: &[(u32, u32, String)], mut pid: u32) -> Option<u32> {
    for _ in 0..10 { let p = ps.iter().find(|p| p.0 == pid)?; if p.2 != WEBVIEW { return Some(pid); } pid = p.1; }
    None
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::collections::HashMap;
    use windows::{core::*, Win32::{Foundation::*, Media::Audio::{*, Endpoints::*}, Graphics::{Dwm::*, Gdi::*}, Storage::FileSystem::*, System::{Com::{*, StructuredStorage::*}, Diagnostics::ToolHelp::*, Threading::*, Variant::*}, UI::{Shell::ExtractIconExW, WindowsAndMessaging::*}}};

    fn why(e: Error) -> String {
        match e.code().0 as u32 {
            0x8007_0005 => "Microphone access is blocked by Windows. Enable it in Settings > Privacy & security > Microphone > Let desktop apps access your microphone.".into(),
            0x8889_000A => "This device is in exclusive use by another application.".into(),
            0x8889_0004 | 0x8007_0490 => "The device is not connected.".into(),
            c => format!("Windows could not open this source (error {c:08X})."),
        }
    }
    fn all() -> Result<IMMDeviceEnumerator> { unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) } }

    pub fn capture(src: &Source, stop: &AtomicBool, started: &mut dyn FnMut(), sink: &mut dyn FnMut(&[f32], u32)) -> std::result::Result<(), String> {
        unsafe {
            match src {
                Source::Off => Ok(()),
                Source::Out { id } | Source::In { id } => {
                    let out = matches!(src, Source::Out { .. });
                    let e = all().map_err(why)?;
                    let d = if id == "default" { e.GetDefaultAudioEndpoint(if out { eRender } else { eCapture }, eMultimedia) } else { e.GetDevice(&HSTRING::from(format!("{{0.0.{}.00000000}}.{id}", if out { 0 } else { 1 }))) }.map_err(why)?;
                    // Following "default" means noticing when Windows switches it.
                    let now = || -> Option<String> { let x = all().ok()?.GetDefaultAudioEndpoint(if out { eRender } else { eCapture }, eMultimedia).ok()?; ident(&x) };
                    let first = if id == "default" { now() } else { None };
                    let c: IAudioClient = d.Activate(CLSCTX_ALL, None).map_err(why)?;
                    let f = c.GetMixFormat().map_err(why)?;
                    let r = c.Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_EVENTCALLBACK | if out { AUDCLNT_STREAMFLAGS_LOOPBACK } else { 0 }, 2_000_000, 0, f, None);
                    let (ch, bits, rate, float) = layout(f);
                    CoTaskMemFree(Some(f as _));
                    r.map_err(why)?;
                    pump(&c, ch, bits, float, rate, stop, started, sink, &mut || first.is_some() && now() != first)
                }
                Source::App { id, except } => {
                    // With the excluded app closed there is nothing to leave out, so take everything except Passband itself.
                    let pid = match target(id) { Some(p) => p, None if *except => std::process::id(), None => return Err("Waiting for the application to start.".into()) };
                    let c = process_client(pid, *except)?;
                    let f = WAVEFORMATEX { wFormatTag: 3, nChannels: 2, nSamplesPerSec: 48000, nAvgBytesPerSec: 384000, nBlockAlign: 8, wBitsPerSample: 32, cbSize: 0 };
                    c.Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, 2_000_000, 0, &f, None).map_err(why)?;
                    let h = OpenProcess(PROCESS_SYNCHRONIZE, false, pid).ok();
                    let r = pump(&c, 2, 32, true, 48000, stop, started, sink, &mut || h.is_some_and(|h| WaitForSingleObject(h, 0) == WAIT_OBJECT_0) || target(id).is_some_and(|p| p != pid));
                    if let Some(h) = h { let _ = CloseHandle(h); }
                    r
                }
            }
        }
    }

    unsafe fn layout(f: *const WAVEFORMATEX) -> (usize, usize, u32, bool) {
        let tag = (*f).wFormatTag;
        let float = tag == 3 || (tag == 0xFFFE && { let x = f as *const WAVEFORMATEXTENSIBLE; let g = std::ptr::addr_of!((*x).SubFormat).read_unaligned(); g.data1 == 3 });
        ((*f).nChannels as usize, (*f).wBitsPerSample as usize, (*f).nSamplesPerSec, float)
    }
    unsafe fn hurry() { let mut n = 0; let _ = AvSetMmThreadCharacteristicsW(w!("Pro Audio"), &mut n); }

    pub fn render(id: &str, stop: &AtomicBool, started: &mut dyn FnMut(), fill: &mut dyn FnMut(&mut [f32], u32)) -> std::result::Result<(), String> {
        unsafe {
            hurry();
            let e = all().map_err(why)?;
            let d = if id == "default" { e.GetDefaultAudioEndpoint(eRender, eMultimedia).map_err(why)? } else { endpoint(id, false).ok_or("The device is not connected.")? };
            let first = ident(&d);
            let c: IAudioClient = d.Activate(CLSCTX_ALL, None).map_err(why)?;
            let f = c.GetMixFormat().map_err(why)?;
            let (ch, bits, rate, float) = layout(f);
            let r = c.Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_EVENTCALLBACK, 0, 0, f, None);
            CoTaskMemFree(Some(f as _));
            r.map_err(why)?;
            let ev = CreateEventW(None, false, false, None).map_err(why)?;
            let go = || -> Result<IAudioRenderClient> { c.SetEventHandle(ev)?; let r = c.GetService()?; c.Start()?; Ok(r) };
            let mut buf: Vec<f32> = vec![];
            let mut n = 0u32;
            let r = (|| {
                let out = go().map_err(why)?;
                let size = c.GetBufferSize().map_err(why)?;
                started();
                while !stop.load(Ordering::Relaxed) {
                    WaitForSingleObject(ev, 200);
                    n += 1;
                    if id == "default" && n % 200 == 0 && all().and_then(|e| e.GetDefaultAudioEndpoint(eRender, eMultimedia)).ok().and_then(|d| ident(&d)) != first { break; }
                    let k = size.saturating_sub(c.GetCurrentPadding().map_err(why)?);
                    if k == 0 { continue; }
                    let p = out.GetBuffer(k).map_err(why)?;
                    buf.clear(); buf.resize(k as usize * 2, 0.);
                    fill(&mut buf, rate);
                    unstereo(&buf, ch, bits, float, std::slice::from_raw_parts_mut(p, k as usize * ch * bits / 8));
                    out.ReleaseBuffer(k, 0).map_err(why)?;
                }
                Ok(())
            })();
            let _ = c.Stop();
            let _ = CloseHandle(ev);
            r
        }
    }

    /// The interface Windows' own Sound window uses. Microsoft does not document it, so failures are expected and reported.
    unsafe fn policy(slot: usize, guid: &str, input: bool, arg: i32) -> std::result::Result<(), String> {
        const CLASS: GUID = GUID::from_u128(0x870af99c_171d_4f9e_af0d_e63df40c2bc9);
        const POLICY: GUID = GUID::from_u128(0xf8679f50_850a_41cf_9c72_430f290290c8);
        let u: IUnknown = CoCreateInstance(&CLASS, None, CLSCTX_ALL).map_err(why)?;
        let mut p = std::ptr::null_mut();
        u.query(&POLICY, &mut p).ok().map_err(why)?;
        let owned = IUnknown::from_raw(p);
        let table = *(p as *const *const usize);
        let f: unsafe extern "system" fn(*mut std::ffi::c_void, PCWSTR, i32) -> HRESULT = std::mem::transmute(*table.add(slot));
        let id = HSTRING::from(format!("{{0.0.{}.00000000}}.{guid}", input as u8));
        let r = f(p, PCWSTR(id.as_ptr()), arg);
        drop(owned);
        r.ok().map_err(why)
    }
    pub fn enable_device(guid: &str, input: bool, on: bool) -> std::result::Result<(), String> { unsafe { policy(14, guid, input, on as i32) } }
    pub fn default_device(guid: &str, input: bool) -> std::result::Result<(), String> { unsafe { for role in 0..3 { policy(13, guid, input, role)?; } Ok(()) } }

    #[allow(clippy::too_many_arguments)]
    unsafe fn pump(c: &IAudioClient, ch: usize, bits: usize, float: bool, rate: u32, stop: &AtomicBool, started: &mut dyn FnMut(), sink: &mut dyn FnMut(&[f32], u32), ended: &mut dyn FnMut() -> bool) -> std::result::Result<(), String> {
        hurry();
        let ev = CreateEventW(None, false, false, None).map_err(why)?;
        let r = pump_on(c, ev, ch, bits, float, rate, stop, started, sink, ended);
        let _ = c.Stop(); let _ = CloseHandle(ev); r
    }
    #[allow(clippy::too_many_arguments)]
    unsafe fn pump_on(c: &IAudioClient, ev: HANDLE, ch: usize, bits: usize, float: bool, rate: u32, stop: &AtomicBool, started: &mut dyn FnMut(), sink: &mut dyn FnMut(&[f32], u32), ended: &mut dyn FnMut() -> bool) -> std::result::Result<(), String> {
        c.SetEventHandle(ev).map_err(why)?;
        let cap: IAudioCaptureClient = c.GetService().map_err(why)?;
        c.Start().map_err(why)?;
        started();
        let mut buf = vec![]; let mut last = std::time::Instant::now();
        loop {
            if stop.load(Ordering::Relaxed) { break Ok(()); }
            if last.elapsed().as_millis() > 1500 { last = std::time::Instant::now(); if ended() { break Ok(()); } }
            // Woken when sound arrives. The time limit covers sources that stay silent.
            WaitForSingleObject(ev, 10);
            let e = loop {
                let n = match cap.GetNextPacketSize() { Ok(0) => break None, Ok(n) => n, Err(e) => break Some(e) };
                let (mut p, mut got, mut fl) = (std::ptr::null_mut(), n, 0u32);
                if let Err(e) = cap.GetBuffer(&mut p, &mut got, &mut fl, None, None) { break Some(e); }
                if fl & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 || p.is_null() { buf.clear(); buf.resize(got as usize * 2, 0.); }
                else { stereo(std::slice::from_raw_parts(p, got as usize * ch * bits / 8), ch, bits, float, &mut buf); }
                let _ = cap.ReleaseBuffer(got);
                sink(&buf, rate);
            };
            if let Some(e) = e { break Err(why(e)); }
        }
    }

    #[implement(IActivateAudioInterfaceCompletionHandler)]
    struct Done(std::sync::mpsc::Sender<()>);
    impl IActivateAudioInterfaceCompletionHandler_Impl for Done_Impl {
        fn ActivateCompleted(&self, _: Ref<'_, IActivateAudioInterfaceAsyncOperation>) -> Result<()> { let _ = self.0.send(()); Ok(()) }
    }
    unsafe fn process_client(pid: u32, except: bool) -> std::result::Result<IAudioClient, String> {
        let old = |_| "Capturing a single application requires Windows 10 version 2004 or newer.".to_string();
        let mut a = AUDIOCLIENT_ACTIVATION_PARAMS { ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK, ..Default::default() };
        a.Anonymous.ProcessLoopbackParams = AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS { TargetProcessId: pid, ProcessLoopbackMode: if except { PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE } else { PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE } };
        // The blob points at `a`, which Windows must not free, hence ManuallyDrop.
        let mut v = std::mem::ManuallyDrop::new(PROPVARIANT::default());
        let inner = &mut *v.Anonymous.Anonymous;
        inner.vt = VT_BLOB;
        inner.Anonymous.blob = BLOB { cbSize: std::mem::size_of_val(&a) as u32, pBlobData: &mut a as *mut _ as *mut u8 };
        let (tx, rx) = std::sync::mpsc::channel();
        let h: IActivateAudioInterfaceCompletionHandler = Done(tx).into();
        let op = ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, &IAudioClient::IID, Some(&*v as *const _), &h).map_err(old)?;
        rx.recv_timeout(Duration::from_secs(5)).map_err(|_| "Windows did not respond in time.".to_string())?;
        let (mut hr, mut u) = (HRESULT(0), None);
        op.GetActivateResult(&mut hr, &mut u).map_err(why)?;
        hr.ok().map_err(why)?;
        u.ok_or("Windows returned no data.")?.cast().map_err(why)
    }

    fn processes() -> Vec<(u32, u32, String)> {
        let mut v = vec![];
        unsafe {
            let Ok(s) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return v };
            let mut e = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
            let mut ok = Process32FirstW(s, &mut e).is_ok();
            while ok {
                let n = e.szExeFile.iter().position(|c| *c == 0).unwrap_or(e.szExeFile.len());
                v.push((e.th32ProcessID, e.th32ParentProcessID, String::from_utf16_lossy(&e.szExeFile[..n]).to_lowercase()));
                ok = Process32NextW(s, &mut e).is_ok();
            }
            let _ = CloseHandle(s);
        }
        v
    }
    /// The process whose tree holds this app's sound right now.
    fn target(exe: &str) -> Option<u32> {
        let mut playing = vec![];
        unsafe { sessions(|s, _| if let (Ok(p), Ok(st)) = (s.GetProcessId(), s.GetState()) { playing.push((p, st == AudioSessionStateActive)); }) }
        choose(&processes(), &playing, exe)
    }

    static NAMES: Mutex<Option<HashMap<u32, (String, String)>>> = Mutex::new(None);
    fn path_of(pid: u32) -> Option<String> {
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
            let mut b = [0u16; 1024]; let mut n = b.len() as u32;
            let r = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, PWSTR(b.as_mut_ptr()), &mut n);
            let _ = CloseHandle(h); r.ok()?;
            Some(String::from_utf16_lossy(&b[..n as usize]))
        }
    }
    /// (exe in lower case, friendly name). Cached per process.
    fn identify(pid: u32) -> Option<(String, String)> {
        if let Some(x) = NAMES.lock().unwrap().get_or_insert_with(HashMap::new).get(&pid) { return Some(x.clone()); }
        let path = path_of(pid)?;
        let file = path.rsplit('\\').next()?.to_string();
        let name = describe(&path).unwrap_or_else(|| file.trim_end_matches(".exe").to_string());
        let mut r = (file.to_lowercase(), name);
        // Many desktop apps play sound through Edge WebView2. Show the app itself.
        if r.0 == WEBVIEW { let ps = processes(); if let Some(h) = host(&ps, pid).and_then(path_of) { if let Some(f) = h.rsplit('\\').next() { r = (f.to_lowercase(), describe(&h).unwrap_or_else(|| f.trim_end_matches(".exe").to_string())); } } }
        let mut c = NAMES.lock().unwrap(); let c = c.get_or_insert_with(HashMap::new);
        if c.len() > 500 { c.clear(); }
        c.insert(pid, r.clone());
        Some(r)
    }
    fn describe(path: &str) -> Option<String> {
        unsafe {
            let p = HSTRING::from(path);
            let n = GetFileVersionInfoSizeW(&p, None); if n == 0 { return None; }
            let mut b = vec![0u8; n as usize];
            GetFileVersionInfoW(&p, None, n, b.as_mut_ptr() as _).ok()?;
            let (mut q, mut l) = (std::ptr::null_mut(), 0u32);
            if !VerQueryValueW(b.as_ptr() as _, w!("\\VarFileInfo\\Translation"), &mut q, &mut l).as_bool() || l < 4 { return None; }
            let (a, c) = (*(q as *const u16), *(q as *const u16).add(1));
            let k = HSTRING::from(format!("\\StringFileInfo\\{a:04x}{c:04x}\\FileDescription"));
            if !VerQueryValueW(b.as_ptr() as _, &k, &mut q, &mut l).as_bool() || l < 2 { return None; }
            let s = String::from_utf16_lossy(std::slice::from_raw_parts(q as *const u16, l as usize - 1)).trim_matches('\0').trim().to_string();
            (!s.is_empty()).then_some(s)
        }
    }

    /// Apps the user would recognise: a visible, titled, top-level window.
    pub fn open_apps() -> Vec<App> {
        unsafe extern "system" fn each(w: HWND, l: LPARAM) -> BOOL {
            let v = &mut *(l.0 as *mut Vec<u32>);
            let tool = GetWindowLongPtrW(w, GWL_EXSTYLE) as u32 & WS_EX_TOOLWINDOW.0 != 0;
            let mut cloaked = 0u32;
            let _ = DwmGetWindowAttribute(w, DWMWA_CLOAKED, &mut cloaked as *mut u32 as _, 4);
            let owned = GetWindow(w, GW_OWNER).is_ok_and(|o| !o.is_invalid());
            if IsWindowVisible(w).as_bool() && !tool && !owned && cloaked == 0 && GetWindowTextLengthW(w) > 0 {
                let mut pid = 0; GetWindowThreadProcessId(w, Some(&mut pid)); if pid != 0 && !v.contains(&pid) { v.push(pid); }
            }
            true.into()
        }
        let mut pids: Vec<u32> = vec![];
        unsafe { let _ = EnumWindows(Some(each), LPARAM(&mut pids as *mut _ as isize)); }
        let me = std::process::id();
        let mut out: Vec<App> = vec![];
        for p in pids.into_iter().filter(|p| *p != me) {
            let Some((id, name)) = identify(p) else { continue };
            // Hosts for Windows' own panels, not apps.
            if ["applicationframehost.exe", "textinputhost.exe", "explorer.exe", "systemsettings.exe", "shellexperiencehost.exe"].contains(&id.as_str()) || out.iter().any(|a| a.id == id) { continue; }
            out.push(App { id, name });
        }
        out.sort_by_key(|a| a.name.to_lowercase()); out
    }
    pub fn app_icon(exe: &str) -> Option<String> {
        let path = processes().iter().filter(|p| p.2 == exe).find_map(|p| path_of(p.0))?;
        unsafe {
            let mut i = HICON::default();
            if ExtractIconExW(&HSTRING::from(path), 0, Some(&mut i), None, 1) == 0 || i.is_invalid() { return None; }
            let mut info = ICONINFO::default();
            let got = GetIconInfo(i, &mut info);
            let _ = DestroyIcon(i); got.ok()?;
            let mut bm = BITMAP::default();
            let mut r = None;
            if !info.hbmColor.is_invalid() && GetObjectW(info.hbmColor.into(), std::mem::size_of::<BITMAP>() as i32, Some(&mut bm as *mut _ as _)) != 0 && bm.bmWidth > 0 && bm.bmWidth <= 256 && bm.bmHeight > 0 && bm.bmHeight <= 256 {
                let (w, h) = (bm.bmWidth, bm.bmHeight);
                let mut b = BITMAPINFO { bmiHeader: BITMAPINFOHEADER { biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32, ..Default::default() }, ..Default::default() };
                let mut px = vec![0u8; (w * h * 4) as usize];
                let dc = GetDC(None);
                if GetDIBits(dc, info.hbmColor, 0, h as u32, Some(px.as_mut_ptr() as _), &mut b, DIB_RGB_COLORS) == h { r = icon_png(px, w as u32, h as u32); }
                ReleaseDC(None, dc);
            }
            if !info.hbmColor.is_invalid() { let _ = DeleteObject(info.hbmColor.into()); }
            if !info.hbmMask.is_invalid() { let _ = DeleteObject(info.hbmMask.into()); }
            r
        }
    }

    unsafe fn sessions(mut each: impl FnMut(IAudioSessionControl2, ISimpleAudioVolume)) {
        let Ok(e) = all() else { return };
        let Ok(ds) = e.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) else { return };
        for i in 0..ds.GetCount().unwrap_or(0) {
            let Ok(d) = ds.Item(i) else { continue };
            let Ok(m) = d.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else { continue };
            let Ok(l) = m.GetSessionEnumerator() else { continue };
            for j in 0..l.GetCount().unwrap_or(0) {
                let Ok(s) = l.GetSession(j) else { continue };
                if s.GetState().map(|x| x == AudioSessionStateExpired).unwrap_or(true) { continue; }
                if let (Ok(a), Ok(b)) = (s.cast::<IAudioSessionControl2>(), s.cast::<ISimpleAudioVolume>()) { each(a, b); }
            }
        }
    }
    unsafe fn app_of(s: &IAudioSessionControl2) -> Option<(String, String)> {
        if s.IsSystemSoundsSession() == S_OK { return Some(("system".into(), "System sounds".into())); }
        identify(s.GetProcessId().ok()?)
    }
    unsafe fn ident(d: &IMMDevice) -> Option<String> { let p = d.GetId().ok()?; let s = p.to_string().ok(); CoTaskMemFree(Some(p.0 as _)); s?.rsplit_once('.').map(|x| x.1.to_lowercase()) }

    /// Which applications have sound open, and how many streams each has.
    pub fn app_sessions() -> Vec<(String, u32)> {
        let (mut v, me): (Vec<(String, u32)>, u32) = (vec![], std::process::id());
        unsafe { sessions(|s, _| {
            if s.GetProcessId().unwrap_or(0) == me { return; }
            if let Some((exe, _)) = app_of(&s) { if let Some(x) = v.iter_mut().find(|x| x.0 == exe) { x.1 += 1 } else { v.push((exe, 1)) } }
        }) }
        v.sort(); v
    }
    pub fn mixer() -> Vec<Strip> {
        let mut v: Vec<Strip> = vec![];
        unsafe {
            for (d, input) in crate::win::devices().into_iter().map(|d| (d, false)).chain(crate::win::inputs().into_iter().map(|d| (d, true))) {
                let Some(m) = endpoint(&d.guid, input) else { continue };
                let Ok(e) = m.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None) else { continue };
                let peak = m.Activate::<IAudioMeterInformation>(CLSCTX_ALL, None).and_then(|p| p.GetPeakValue()).unwrap_or(0.);
                v.push(Strip { id: d.guid, kind: if input { "in" } else { "out" }, name: d.name, sub: d.driver, vol: e.GetMasterVolumeLevelScalar().unwrap_or(0.), mute: e.GetMute().map(|b| b.as_bool()).unwrap_or(false), peak, main: d.is_default });
            }
            let me = std::process::id();
            sessions(|s, vol| {
                if s.GetProcessId().unwrap_or(0) == me { return; }
                let Some((exe, name)) = app_of(&s) else { return };
                let peak = s.cast::<IAudioMeterInformation>().and_then(|m| m.GetPeakValue()).unwrap_or(0.);
                let (lv, mu) = (vol.GetMasterVolume().unwrap_or(1.), vol.GetMute().map(|b| b.as_bool()).unwrap_or(false));
                if let Some(x) = v.iter_mut().find(|x| x.kind == "app" && x.id == exe) { x.peak = x.peak.max(peak); x.vol = x.vol.max(lv); x.mute &= mu; }
                else { v.push(Strip { id: exe, kind: "app", name, sub: String::new(), vol: lv, mute: mu, peak, main: false }); }
            });
        }
        v
    }
    /// Flips Windows' own mute on the current microphone and says the new state.
    pub fn toggle_mic() -> Option<bool> {
        unsafe {
            let e: IAudioEndpointVolume = all().ok()?.GetDefaultAudioEndpoint(eCapture, eMultimedia).ok()?.Activate(CLSCTX_ALL, None).ok()?;
            let m = !e.GetMute().ok()?.as_bool(); e.SetMute(m, std::ptr::null()).ok()?; Some(m)
        }
    }
    unsafe fn endpoint(guid: &str, input: bool) -> Option<IMMDevice> { all().ok()?.GetDevice(&HSTRING::from(format!("{{0.0.{}.00000000}}.{guid}", input as u8))).ok() }

    /// Whether Windows itself has this input muted.
    pub fn input_muted(guid: &str) -> Option<bool> { unsafe { endpoint(guid, true)?.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None).ok()?.GetMute().ok().map(|m| m.as_bool()) } }
    pub fn set_volume(kind: &str, id: &str, vol: Option<f32>, mute: Option<bool>) {
        let vol = vol.filter(|v| v.is_finite()).map(|v| v.clamp(0., 1.));
        unsafe {
            if kind == "app" {
                sessions(|s, x| if app_of(&s).is_some_and(|a| a.0 == id) {
                    if let Some(v) = vol { let _ = x.SetMasterVolume(v, std::ptr::null()); }
                    if let Some(m) = mute { let _ = x.SetMute(m, std::ptr::null()); }
                });
            } else if let Some(e) = endpoint(id, kind == "in").and_then(|d| d.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None).ok()) {
                if let Some(v) = vol { let _ = e.SetMasterVolumeLevelScalar(v, std::ptr::null()); }
                if let Some(m) = mute { let _ = e.SetMute(m, std::ptr::null()); }
            }
        }
    }
}

/// Stand-ins for development on other systems: a tone for every source and a small fixed mixer.
#[cfg(not(windows))]
mod imp {
    use super::*;
    pub fn capture(src: &Source, stop: &AtomicBool, started: &mut dyn FnMut(), sink: &mut dyn FnMut(&[f32], u32)) -> Result<(), String> {
        if matches!(src, Source::App { id, .. } if id == "missing.exe") { return Err("Waiting for the application to start.".into()); }
        started();
        let (t, mut n) = (Instant::now(), 0usize);
        while !stop.load(Ordering::Relaxed) {
            thread::sleep(Duration::from_millis(10));
            let to = (t.elapsed().as_secs_f64() * 48000.) as usize;
            let b: Vec<f32> = (n..to).flat_map(|i| { let v = (i as f32 * 0.0576).sin() * if (i / 9600) % 3 == 0 { 0.002 } else { 0.12 }; [v, v] }).collect();
            n = to; sink(&b, 48000);
        }
        Ok(())
    }
    /// Records the first seconds of each output to a file, for tests.
    pub fn render(id: &str, stop: &AtomicBool, started: &mut dyn FnMut(), fill: &mut dyn FnMut(&mut [f32], u32)) -> Result<(), String> {
        started();
        let (t, mut n, mut keep) = (Instant::now(), 0usize, vec![]);
        while !stop.load(Ordering::Relaxed) {
            thread::sleep(Duration::from_millis(8));
            let to = (t.elapsed().as_secs_f64() * 48000.) as usize;
            let mut b = vec![0f32; (to - n) * 2]; n = to; fill(&mut b, 48000);
            if keep.len() < 48000 * 4 * 2 * 4 { keep.extend(b.iter().flat_map(|v| v.to_le_bytes())); if let Some(d) = crate::win::config_dir() { let _ = fs::write(d.join(format!("bus-{}.f32", id.trim_matches(['{', '}']))), &keep); } }
        }
        Ok(())
    }
    pub fn open_apps() -> Vec<App> { vec![App { id: "firefox.exe".into(), name: "Firefox".into() }] }
    pub fn app_icon(_: &str) -> Option<String> { icon_png([200, 120, 40, 255].repeat(256), 16, 16) }
    pub fn toggle_mic() -> Option<bool> { Some(true) }
    pub fn input_muted(_: &str) -> Option<bool> { Some(false) }
    pub fn enable_device(_: &str, _: bool, _: bool) -> Result<(), String> { Err("Not on this system.".into()) }
    pub fn default_device(_: &str, _: bool) -> Result<(), String> { Ok(()) }
    pub fn app_sessions() -> Vec<(String, u32)> { vec![("discord.exe".into(), 1)] }
    pub fn mixer() -> Vec<Strip> {
        vec![Strip { id: "a".into(), kind: "out", name: "Speakers".into(), sub: "Test driver".into(), vol: 0.6, peak: 0.3, main: true, ..Default::default() },
            Strip { id: "discord.exe".into(), kind: "app", name: "Discord".into(), vol: 1., peak: 0.2, ..Default::default() }]
    }
    pub fn set_volume(_: &str, _: &str, _: Option<f32>, _: Option<bool>) {}
}
pub use imp::*;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn follows_the_copy_that_plays() {
        let p = |a: u32, b: u32, c: &str| (a, b, c.to_string());
        let ps = [p(4, 0, "system"), p(10, 4, "explorer.exe"), p(20, 10, "app.exe"), p(21, 20, "app.exe"), p(30, 10, "app.exe"), p(31, 30, "app.exe"), p(32, 31, "helper.exe"), p(40, 999, "teams.exe"), p(41, 40, WEBVIEW), p(42, 41, WEBVIEW), p(50, 51, "x.exe"), p(51, 50, "x.exe")];
        assert_eq!(choose(&ps, &[], "app.exe"), Some(20)); assert_eq!(choose(&ps, &[(31, true)], "app.exe"), Some(30)); assert_eq!(choose(&ps, &[(21, false), (32, true)], "app.exe"), Some(30));
        assert_eq!(choose(&ps, &[(21, false)], "app.exe"), Some(20)); assert_eq!(choose(&ps, &[(42, true)], "teams.exe"), Some(40)); assert_eq!(choose(&ps, &[(42, true)], "gone.exe"), None); assert!(choose(&ps, &[], "x.exe").is_some());
        assert_eq!((host(&ps, 42), host(&ps, 20), host(&ps, 999)), (Some(40), Some(20), None));
    }
    #[test]
    fn howl_guard() {
        let hz = 48000; let tone = |a: f32, gap: bool| -> Vec<f32> { (0..hz * 6).map(|i| if gap && i % 14400 > 11000 { 0. } else { (i as f32 * 0.2).sin() * a }).collect() };
        let run = |x: Vec<f32>| { let mut h = Howl::default(); x.chunks(441).position(|c| h.heard(c, hz as u32)).map(|i| i as f32 * 441. / hz as f32) };
        let t = run(tone(0.5, false)).unwrap(); assert!((1.9..2.1).contains(&t)); assert!(run(tone(0.1, false)).is_none() && run(tone(0.9, true)).is_none());
    }
    #[cfg(not(windows))]
    #[test]
    fn live_monitoring() {
        let mut l = Listener::default(); l.monitor(true); assert_eq!(l.monitoring(), "");
        l.watch("x"); l.monitor(true); assert_eq!(l.monitoring(), "on"); thread::sleep(Duration::from_millis(500)); assert!(l.live.lock().unwrap().as_ref().unwrap().w > 15000);
        l.monitor(false); assert!(l.monitoring().is_empty() && l.live.lock().unwrap().is_none()); l.monitor(true); l.watch(""); assert!(l.monitoring().is_empty() && l.mon.is_none());
    }
    #[test]
    fn shared_files_and_ring() {
        let d = std::env::temp_dir().join(format!("pb-sh-{}", std::process::id()));
        fs::create_dir_all(d.join("passband")).unwrap();
        fs::write(d.join("passband/PassbandMic-old.dll"), "x").unwrap();
        let mut s = Shared::open(&d).unwrap();
        assert!(s.plugin.exists() && s.bridge.exists() && s.bridge.to_string_lossy() == s.plugin.to_string_lossy().replace("PassbandMic-", "PassbandBridge-") && !d.join("passband/PassbandMic-old.dll").exists());
        s.set_params(1, &[1., f32::NAN, 3.]); s.set_params(9, &[1.]);
        drop(s);
        let mut s = Shared::open(&d).unwrap();
        let b = fs::read(d.join("passband/mic2.bin")).unwrap();
        let at = 64 + 512; assert_eq!(&b[at..at + 12], [1f32, 0., 3.].iter().flat_map(|v| v.to_le_bytes()).collect::<Vec<_>>().as_slice());
        let mut r = s.ring(2); let x: Vec<f32> = (0..RING * 2 + 20).map(|i| i as f32).collect(); r.push(&x, 44100);
        let f = &s.feed[2 * RING_LEN..]; assert_eq!(u32::from_le_bytes(f[..4].try_into().unwrap()) as usize, RING + 10);
        assert_eq!(f32::from_le_bytes(f[64..68].try_into().unwrap()), RING as f32 * 2.);
        let mut o = vec![]; stereo(&[0, 0, 64, 0, 0, 192], 2, 24, false, &mut o); assert_eq!(o, [0.5, -0.5]);
        stereo(&[0, 64], 1, 16, false, &mut o); assert_eq!(o, [0.5, 0.5]);
        let mut o = [9u8; 12]; unstereo(&[0.5, -0.5], 6, 16, false, &mut o); assert_eq!(o[..6], [255, 63, 1, 192, 0, 0]);
        let mut o = [0u8; 4]; unstereo(&[1., 0.], 1, 32, true, &mut o); assert_eq!(f32::from_le_bytes(o), 0.5);
        assert!(icon_png(vec![9; 16], 2, 2).unwrap().starts_with("data:image/png;base64,iVBOR") && icon_png(vec![], 2, 2).is_none());
        assert_eq!(wav(&[0., 1.], 48000).len(), 48);
    }
}
