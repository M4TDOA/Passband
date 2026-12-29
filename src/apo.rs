//! Everything that touches Equalizer APO's files. No Windows calls in here, so it can be tested anywhere.
use std::{fs, io, path::Path};

pub const OUR_FILE: &str = "passband.txt";
const MUTE_TAG: &str = "#passband-off ";
const ACTIVE: &[&str] = &[
    "preamp", "graphiceq", "convolution", "delay", "copy", "vstplugin", "loudnesscorrection", "include",
];

fn split_command(line: &str) -> Option<(String, String)> {
    let (k, v) = line.split_once(':')?;
    let k = k.trim();
    if k.starts_with('#') { return None; }
    Some((k.to_lowercase(), v.trim().to_string()))
}

fn is_ours(line: &str) -> bool {
    matches!(split_command(line), Some((k, v)) if k == "include" && v.eq_ignore_ascii_case(OUR_FILE))
}

fn is_other_audio(line: &str) -> bool {
    match split_command(line) {
        Some((k, _)) => !is_ours(line) && (k.starts_with("filter") || ACTIVE.contains(&k.as_str())),
        None => false,
    }
}

/// Files may hold ANSI text. Latin-1 maps every byte to one char and back, so nothing is lost.
fn read_lossless(p: &Path) -> io::Result<String> {
    match fs::read(p) {
        Ok(b) => Ok(b.iter().map(|&c| c as char).collect()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(e),
    }
}
fn write_lossless(p: &Path, s: &str) -> io::Result<()> {
    fs::write(p, s.chars().map(|c| c as u8).collect::<Vec<u8>>())
}

pub struct Hook { pub connected: bool, pub others: usize, pub muted: usize }

pub fn inspect(dir: &Path) -> io::Result<Hook> {
    let t = read_lossless(&dir.join("config.txt"))?;
    Ok(Hook {
        connected: t.lines().any(is_ours),
        others: t.lines().filter(|l| is_other_audio(l)).count(),
        muted: t.lines().filter(|l| l.starts_with(MUTE_TAG)).count(),
    })
}

fn backup(dir: &Path) -> io::Result<()> {
    let (src, dst) = (dir.join("config.txt"), dir.join("config.before-passband.txt"));
    if src.exists() && !dst.exists() { fs::copy(src, dst)?; }
    Ok(())
}

/// Adds one Include line to config.txt. Everything already there stays as it was.
pub fn connect(dir: &Path) -> io::Result<()> {
    let p = dir.join("config.txt");
    let mut t = read_lossless(&p)?;
    if t.lines().any(is_ours) { return Ok(()); }
    backup(dir)?;
    if !dir.join(OUR_FILE).exists() { fs::write(dir.join(OUR_FILE), "# Passband\r\n")?; }
    if !t.is_empty() && !t.ends_with('\n') { t.push_str("\r\n"); }
    t.push_str("# Passband\r\nDevice: all\r\nChannel: all\r\nInclude: passband.txt\r\n");
    write_lossless(&p, &t)
}

pub fn mute_others(dir: &Path, mute: bool) -> io::Result<()> {
    let p = dir.join("config.txt");
    let t = read_lossless(&p)?;
    backup(dir)?;
    let out: String = t.lines().map(|l| {
        let l = l.trim_end_matches('\r');
        let l = if mute && is_other_audio(l) { format!("{MUTE_TAG}{l}") }
            else if !mute { l.strip_prefix(MUTE_TAG).unwrap_or(l).to_string() }
            else { l.to_string() };
        l + "\r\n"
    }).collect();
    write_lossless(&p, &out)
}

pub fn write_ours(dir: &Path, text: &str) -> io::Result<()> {
    let p = dir.join(OUR_FILE);
    if fs::read(&p).map(|b| b == text.as_bytes()).unwrap_or(false) { return Ok(()); }
    fs::write(p, text)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn dir(n: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("pb-{n}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d); fs::create_dir_all(&d).unwrap(); d
    }
    #[test]
    fn connect_is_additive_and_repeatable() {
        let d = dir("a");
        let stock = b"Preamp: -6 dB\r\nInclude: example.txt\r\n# caf\xe9\r\nGraphicEQ: 25 0; 40 0";
        fs::write(d.join("config.txt"), stock).unwrap();
        connect(&d).unwrap(); connect(&d).unwrap();
        let after = fs::read(d.join("config.txt")).unwrap();
        assert!(after.starts_with(stock));
        assert_eq!(String::from_utf8_lossy(&after).matches("Include: passband.txt").count(), 1);
        assert_eq!(fs::read(d.join("config.before-passband.txt")).unwrap(), stock);
        let h = inspect(&d).unwrap();
        assert!(h.connected); assert_eq!(h.others, 3);
    }
    #[test]
    fn mute_round_trips() {
        let d = dir("b");
        fs::write(d.join("config.txt"), "Preamp: -6 dB\r\n#Filter: ON PK\r\nInclude: peace.txt\r\n  Filter 1: ON PK Fc 50 Hz Gain 3 dB Q 1\r\n").unwrap();
        connect(&d).unwrap();
        let before = fs::read(d.join("config.txt")).unwrap();
        mute_others(&d, true).unwrap();
        let h = inspect(&d).unwrap();
        assert_eq!((h.connected, h.others, h.muted), (true, 0, 3));
        mute_others(&d, false).unwrap();
        assert_eq!(fs::read(d.join("config.txt")).unwrap(), before);
    }
    #[test]
    fn missing_config_is_created() {
        let d = dir("c");
        connect(&d).unwrap();
        assert!(inspect(&d).unwrap().connected);
    }
}
