//! Knobs, faders and pads of MIDI controllers. Each message becomes ("cc:0:21", 0 to 1) or ("note:0:36", 1).
/// Names a control and its position. Note-off, clock and everything else is ignored.
pub fn decode(m: u32) -> Option<(String, f32)> {
    let (status, a, b) = (m & 0xFF, (m >> 8) & 0x7F, (m >> 16) & 0x7F); let ch = status & 0x0F;
    match status & 0xF0 {
        0xB0 if a < 120 => Some((format!("cc:{ch}:{a}"), b as f32 / 127.)),
        0x90 if b > 0 => Some((format!("note:{ch}:{a}"), 1.)),
        0xE0 => Some((format!("bend:{ch}:0"), (a | b << 7) as f32 / 16383.)),
        _ => None,
    }
}

#[cfg(windows)]
mod imp {
    use std::sync::{mpsc, Mutex, OnceLock};
    use windows::Win32::Media::{Audio::*, MM_MIM_DATA};
    static TO: OnceLock<Mutex<mpsc::Sender<u32>>> = OnceLock::new();
    unsafe extern "system" fn arrived(_: HMIDIIN, msg: u32, _: usize, p1: usize, _: usize) {
        if msg == MM_MIM_DATA { if let Some(t) = TO.get() { if let Ok(t) = t.try_lock() { let _ = t.send(p1 as u32); } } }
    }
    fn names() -> Vec<String> { unsafe { (0..midiInGetNumDevs()).map(|i| { let mut c = MIDIINCAPSW::default(); midiInGetDevCapsW(i as usize, &mut c, std::mem::size_of::<MIDIINCAPSW>() as u32); let n = c.szPname; let e = n.iter().position(|x| *x == 0).unwrap_or(n.len()); String::from_utf16_lossy(&n[..e]) }).collect() } }
    #[derive(Default)]
    pub struct Midi { open: Vec<(String, isize)>, seen: Vec<String>, pub on: bool }
    impl Midi {
        /// Opens every connected controller, and follows plugging and unplugging. Another program may hold one: then it is left out.
        pub fn refresh(&mut self) {
            let now = if self.on { names() } else { vec![] };
            if now == self.seen { return; }
            unsafe {
                for (_, h) in self.open.drain(..) { let h = HMIDIIN(h as *mut _); let _ = midiInStop(h); let _ = midiInReset(h); let _ = midiInClose(h); }
                for (i, n) in now.iter().enumerate() {
                    let mut h = HMIDIIN::default();
                    if midiInOpen(&mut h, i as u32, Some(arrived as *const () as usize), Some(0), CALLBACK_FUNCTION) == 0 { let _ = midiInStart(h); self.open.push((n.clone(), h.0 as isize)); }
                }
            }
            self.seen = now;
        }
        pub fn list(&self) -> Vec<(String, bool)> { self.seen.iter().map(|n| (n.clone(), self.open.iter().any(|o| o.0 == *n))).collect() }
    }
    pub fn channel() -> mpsc::Receiver<u32> { let (t, r) = mpsc::channel(); let _ = TO.set(Mutex::new(t)); r }
}
#[cfg(not(windows))]
mod imp {
    use std::sync::mpsc;
    #[derive(Default)]
    pub struct Midi { pub on: bool }
    impl Midi { pub fn refresh(&mut self) {} pub fn list(&self) -> Vec<(String, bool)> { if self.on { vec![("Test controller".into(), true)] } else { vec![] } } }
    pub fn channel() -> mpsc::Receiver<u32> { let (t, r) = mpsc::channel(); std::mem::forget(t); r }
}
pub use imp::*;

#[cfg(test)]
mod tests {
    use super::decode;
    #[test]
    fn messages() {
        assert_eq!(decode(0x7F15B0), Some(("cc:0:21".into(), 1.))); assert_eq!(decode(0x0015B2), Some(("cc:2:21".into(), 0.))); assert_eq!(decode(0x402490), Some(("note:0:36".into(), 1.)));
        assert_eq!(decode(0x7F7FE0), Some(("bend:0:0".into(), 1.))); for m in [0x002490, 0x402480, 0xF8, 0x007BB0] { assert!(decode(m).is_none()); }
    }
}
