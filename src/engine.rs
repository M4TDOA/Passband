//! Installs the audio engine (Equalizer APO) so people only run one setup.
//! The official installer is used unmodified. It only runs if its SHA-256 matches the published one.
use crate::{apo, win};
use sha2::{Digest, Sha256};
use std::{fs::{self, File}, io::{self, Read}, path::{Path, PathBuf}, process::Command, sync::Mutex, time::Duration};

pub const FILE: &str = "EqualizerAPO-x64-1.4.2.exe";
const SHA256: &str = "7403be7427bbe1936a40dded082829b6e217fc4f5990fee5cba501f0ae055afa";
const SIZE: u64 = 12_000_000;
const URLS: [&str; 2] = [
    "https://downloads.sourceforge.net/project/equalizerapo/1.4.2/EqualizerAPO-x64-1.4.2.exe",
    "https://sourceforge.net/projects/equalizerapo/files/1.4.2/EqualizerAPO-x64-1.4.2.exe/download",
];
/// Left until the engine's sample settings have been switched off. Survives a restart during setup.
const FRESH: &str = "engine-fresh";
/// Tells our uninstaller that we brought the engine.
const OURS: &str = "engine-by-passband";
static BUSY: Mutex<()> = Mutex::new(());

#[derive(Debug, PartialEq, Clone, Copy)]
pub enum Fail { Download = 1, Mismatch = 2, Cancelled = 3, Installer = 4, Arm = 5 }
impl Fail {
    pub fn text(self) -> &'static str {
        match self {
            Fail::Download => "The audio engine could not be downloaded. Check the internet connection and try again.",
            Fail::Mismatch => "The downloaded file did not match the official one, so it was deleted and not run. Try again later.",
            Fail::Cancelled => "Windows permission was declined, so the audio engine was not installed.",
            Fail::Installer => "The audio engine's installer did not finish. Restart the PC and try again.",
            Fail::Arm => "This PC has an ARM processor. It needs the ARM64 version from the Equalizer APO website.",
        }
    }
}

/// Opens the file so nobody can change it between the check and the launch, then checks it.
fn verified(p: &Path, want: &str) -> io::Result<Option<File>> {
    let mut o = fs::OpenOptions::new();
    o.read(true);
    #[cfg(windows)]
    { use std::os::windows::fs::OpenOptionsExt; o.share_mode(1); }
    let mut f = o.open(p)?;
    let (mut h, mut buf) = (Sha256::new(), [0u8; 65536]);
    loop { let n = f.read(&mut buf)?; if n == 0 { break; } h.update(&buf[..n]); }
    let got: String = h.finalize().iter().map(|b| format!("{b:02x}")).collect();
    Ok((got == want).then_some(f))
}

fn curl() -> Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
        let mut c = Command::new(PathBuf::from(root).join(r"System32\curl.exe"));
        c.creation_flags(0x0800_0000);
        c
    }
    #[cfg(not(windows))]
    Command::new("curl")
}

fn fetch(url: &str, to: &Path, say: &dyn Fn(&str, u32)) -> bool {
    let _ = fs::remove_file(to);
    let child = curl().args(["-fsSL", "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "20",
        "--max-time", "900", "--retry", "2", "--max-filesize", "40000000", "-o"]).arg(to).arg(url).spawn();
    let Ok(mut child) = child else { return false };
    loop {
        match child.try_wait() {
            Ok(Some(s)) => return s.success(),
            Ok(None) => {
                let n = fs::metadata(to).map(|m| m.len()).unwrap_or(0);
                say("download", (n * 100 / SIZE).min(99) as u32);
                std::thread::sleep(Duration::from_millis(200));
            }
            Err(_) => return false,
        }
    }
}

/// The copy shipped next to Passband.exe, if it is there.
pub fn bundled() -> Option<PathBuf> {
    std::env::current_exe().ok().and_then(|e| e.parent().map(|d| d.join(FILE))).filter(|p| p.is_file())
}

fn obtain(dir: &Path, urls: &[&str], want: &str, say: &dyn Fn(&str, u32)) -> Result<(PathBuf, File), Fail> {
    // The shipped copy is used first and needs no internet. Downloading is the fallback.
    if let Some(p) = bundled() {
        if let Ok(Some(f)) = verified(&p, want) { return Ok((p, f)); }
    }
    let to = dir.join(FILE);
    let mut fail = Fail::Download;
    for u in urls {
        if !fetch(u, &to, say) { continue; }
        match verified(&to, want) {
            Ok(Some(f)) => return Ok((to, f)),
            Ok(None) => fail = Fail::Mismatch,
            Err(_) => {}
        }
    }
    let _ = fs::remove_file(&to);
    Err(fail)
}

/// Equalizer APO starts with a -6 dB preamp and an example filter. After a first install nobody chose those.
pub fn finish_fresh(data: &Path) {
    let mark = data.join(FRESH);
    if !mark.exists() { return; }
    if let Some(d) = win::config_dir() {
        if apo::connect(&d).and_then(|_| apo::mute_others(&d, true)).is_ok() { let _ = fs::remove_file(mark); }
    }
}

pub fn install(data: &Path, say: &dyn Fn(&str, u32)) -> Result<(), Fail> {
    let Ok(_busy) = BUSY.try_lock() else { return Ok(()) };
    if win::config_dir().is_some() { return Ok(()); }
    if win::is_arm() { return Err(Fail::Arm); }
    let dir = std::env::temp_dir().join(format!("passband-engine-{}", std::process::id()));
    fs::create_dir_all(&dir).map_err(|_| Fail::Download)?;
    let _ = fs::create_dir_all(data);
    say(if bundled().is_some() { "prepare" } else { "download" }, 0);
    let got = obtain(&dir, &URLS, SHA256, say);
    let r = got.and_then(|(exe, _locked)| {
        say("install", 0);
        // A config left from an earlier install belongs to the user, so it is not treated as fresh.
        if !win::old_config_exists() { let _ = fs::write(data.join(FRESH), ""); }
        let _ = fs::write(data.join(OURS), "");
        let r = match win::run_elevated(&exe, "/S") {
            win::Ran::Declined => Err(Fail::Cancelled),
            win::Ran::Exit(0) if win::config_dir().is_some() => Ok(()),
            _ if win::config_dir().is_some() => Ok(()),
            _ => Err(Fail::Installer),
        };
        if r.is_err() { let _ = fs::remove_file(data.join(FRESH)); let _ = fs::remove_file(data.join(OURS)); }
        r
    });
    let _ = fs::remove_dir_all(&dir);
    if r.is_ok() { finish_fresh(data); }
    r
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_the_exact_file_passes() {
        let d = std::env::temp_dir().join(format!("pb-eng-{}", std::process::id()));
        fs::create_dir_all(&d).unwrap();
        let p = d.join("f"); fs::write(&p, "abc").unwrap();
        let abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert!(verified(&p, abc).unwrap().is_some());
        fs::write(&p, "abd").unwrap();
        assert!(verified(&p, abc).unwrap().is_none());
        assert_eq!(SHA256.len(), 64);
        // Plain http is refused, and a real download of the wrong file is refused and deleted.
        assert_eq!(obtain(&d, &["http://registry.npmjs.org/"], abc, &|_, _| {}).err(), Some(Fail::Download));
        assert_eq!(obtain(&d, &["https://registry.npmjs.org/is-odd/latest"], abc, &|_, _| {}).err(), Some(Fail::Mismatch));
        assert!(!d.join(FILE).exists());
    }
}
