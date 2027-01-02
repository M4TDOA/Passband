//! Third-party plugins. They run inside Equalizer APO, VST3 and CLAP through our bridge; this only finds, inspects and edits them.
use serde::{Deserialize, Serialize};
use std::{fs, path::{Path, PathBuf}, process::Command, time::Duration};

#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(default)]
pub struct Plugin { pub path: String, pub name: String, pub window: bool, pub chunk: String, pub params: Vec<(String, String)>, pub note: String, pub delay: u32, pub choices: Vec<(String, String)> }

fn host() -> Option<PathBuf> { std::env::current_exe().ok()?.parent().map(|d| d.join("PassbandVst.exe")).filter(|p| p.is_file()) }
fn run(args: &[&std::ffi::OsStr]) -> Result<std::process::Child, String> {
    let mut c = Command::new(host().ok_or("PassbandVst.exe is missing. Reinstall Passband.")?);
    #[cfg(windows)]
    { use std::os::windows::process::CommandExt; c.creation_flags(0x0800_0000); }
    c.args(args).spawn().map_err(|e| e.to_string())
}
fn read(p: &Path, into: &mut Plugin) {
    let Ok(t) = fs::read(p) else { return };
    let t = String::from_utf8_lossy(&t).into_owned();
    (into.chunk, into.params) = (String::new(), vec![]);
    for l in t.lines() {
        if let Some(c) = l.strip_prefix("C|") { if c.bytes().all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b)) { into.chunk = c.into(); } }
        else if let Some((n, v)) = l.strip_prefix("P|").and_then(|x| x.rsplit_once('|')) { if v.parse::<f32>().is_ok_and(|v| v.is_finite()) { into.params.push((n.replace('"', " "), v.into())); } }
        else if let Some(v) = l.strip_prefix("I|name|") { into.name = v.trim().into(); }
        else if let Some(v) = l.strip_prefix("I|window|") { into.window = v.trim() != "0"; }
        else if let Some(v) = l.strip_prefix("I|delay|") { into.delay = v.trim().parse().unwrap_or(0); }
        else if let Some((i, n)) = l.strip_prefix("L|").and_then(|x| x.split_once('|')) { into.choices.push((i.into(), n.trim().into())); }
        else if let Some(v) = l.strip_prefix("I|synth|") { if v.trim() == "1" { into.note = "synth".into(); } }
    }
}
fn temp() -> PathBuf { static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0); std::env::temp_dir().join(format!("passband-vst-{}-{}.txt", std::process::id(), N.fetch_add(1, std::sync::atomic::Ordering::Relaxed))) }

/// A VST3 plugin is often a folder. `left` limits how much is copied.
fn copy_tree(from: &Path, to: &Path, left: &mut u64) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for e in fs::read_dir(from)? {
        let e = e?; let (t, n) = (to.join(e.file_name()), e.file_type()?);
        if n.is_dir() { copy_tree(&e.path(), &t, left)?; }
        else if n.is_file() {
            let m = e.metadata()?; *left = left.checked_sub(m.len()).ok_or_else(|| std::io::Error::other("the plugin is larger than 2 GB"))?;
            let same = fs::metadata(&t).is_ok_and(|x| x.len() == m.len() && x.modified().ok() >= m.modified().ok());
            if !same { fs::copy(e.path(), &t)?; }
        }
    }
    Ok(())
}
/// Someone may pick the file deep inside a VST3 folder. The folder is the plugin.
fn whole(p: &Path) -> PathBuf {
    let up = |n: usize| p.ancestors().nth(n).unwrap_or(p); let named = |x: &Path, n: &str| x.file_name().is_some_and(|f| f.eq_ignore_ascii_case(n));
    if bridged(p) && named(up(1), "x86_64-win") && named(up(2), "Contents") && bridged(up(3)) { up(3).into() } else { p.into() }
}
fn bridged(p: &Path) -> bool { p.extension().is_some_and(|x| x.eq_ignore_ascii_case("vst3") || x.eq_ignore_ascii_case("clap")) }

/// Windows audio runs under its own account and cannot read personal folders, so those plugins are copied.
fn reachable(p: &Path, config: &Path) -> Result<PathBuf, String> {
    let home = std::env::var_os("USERPROFILE").map(PathBuf::from);
    let inside = home.is_some_and(|h| p.to_string_lossy().to_lowercase().starts_with(&h.to_string_lossy().to_lowercase()));
    if !inside { return Ok(p.into()); }
    let d = config.join("passband").join("vst"); fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    let to = d.join(p.file_name().ok_or("Not a file.")?);
    if p.is_dir() { copy_tree(p, &to, &mut 2_000_000_000).map_err(|e| format!("Could not copy the plugin: {e}"))?; return Ok(to); }
    if fs::read(p).ok() != fs::read(&to).ok() { fs::copy(p, &to).map_err(|e| format!("Could not copy the plugin: {e}"))?; }
    Ok(to)
}

/// `id` picks one plugin from a file that holds several. Without it, such a file returns only `choices`.
pub fn inspect(p: &Path, id: &str, config: &Path, bridge: &Path) -> Result<Plugin, String> {
    let s = p.to_string_lossy().into_owned();
    if s.contains(['"', '\n', '\r']) { return Err("This file name is not supported.".into()); }
    let p = whole(p);
    if p.is_dir() && !p.join("Contents").join("x86_64-win").is_dir() { return Err("This VST3 plugin has no 64-bit Windows version.".into()); }
    let p = reachable(&p, config)?; let via = if bridged(&p) { bridge.as_os_str() } else { "".as_ref() };
    let t = temp();
    let mut c = run(&["info".as_ref(), p.as_os_str(), t.as_os_str(), via, id.as_ref()])?;
    let mut left = 200;
    let code = loop {
        match c.try_wait() { Ok(Some(s)) => break s.code().unwrap_or(-1), Ok(None) if left > 0 => { left -= 1; std::thread::sleep(Duration::from_millis(100)); } _ => { let _ = c.kill(); break -2 } }
    };
    let mut r = Plugin { path: p.to_string_lossy().into_owned(), ..Default::default() };
    read(&t, &mut r); let _ = fs::remove_file(&t);
    match code {
        20 if !r.choices.is_empty() => { r.name = p.file_stem().unwrap_or_default().to_string_lossy().into_owned(); Ok(r) }
        0 if r.note == "synth" => Err("This plugin is an instrument. Only effects are supported.".into()),
        0 => { if r.name.is_empty() { r.name = p.file_stem().unwrap_or_default().to_string_lossy().into_owned(); } Ok(r) }
        3 => Err("This plugin is 32-bit. A 64-bit version is required.".into()),
        4 => Err("The plugin could not be loaded. Additional files from its installer may be required.".into()),
        5 => Err("This file is not a supported plugin. VST3, CLAP and 64-bit VST2 effects are supported.".into()),
        6 => Err("This is a VST3 plugin with the wrong file extension. Rename it to end in .vst3.".into()),
        8 => Err("This plugin does not support mono or stereo audio.".into()),
        9 => Err("The plugin crashed while opening, and was not added.".into()),
        10 => Err("The selected plugin is no longer in this file.".into()),
        12 => Err("The plugin could not start. It may require activation in its own application first.".into()),
        -2 => Err("The plugin did not respond, and was not added.".into()),
        _ => Err("The plugin crashed while opening, and was not added.".into()),
    }
}

/// Blocks until the plugin's window closes. `live` gets every settled change.
pub fn edit(mut p: Plugin, bridge: &Path, live: &dyn Fn(&Plugin)) -> Result<Plugin, String> {
    let t = temp();
    let text = if p.chunk.is_empty() { p.params.iter().map(|(n, v)| format!("P|{n}|{v}\n")).collect::<String>() } else { format!("C|{}\n", p.chunk) };
    fs::write(&t, text).map_err(|e| e.to_string())?;
    let title = format!("{} (Passband)", p.name);
    let mut c = run(&["edit".as_ref(), p.path.as_ref(), t.as_os_str(), title.as_ref(), if bridged(Path::new(&p.path)) { bridge.as_os_str() } else { "".as_ref() }])?;
    let stamp = |t: &Path| fs::metadata(t).and_then(|m| m.modified()).ok();
    let mut seen = stamp(&t);
    let code = loop {
        std::thread::sleep(Duration::from_millis(150));
        let s = c.try_wait().ok().flatten();
        let now = stamp(&t);
        if now != seen { seen = now; read(&t, &mut p); live(&p); }
        if let Some(s) = s { break s.code().unwrap_or(-1); }
    };
    let _ = fs::remove_file(&t);
    match code { 0 => Ok(p), 7 => Err("This plugin has no adjustable settings.".into()), 3 | 4 | 10 => Err("The plugin could not be opened. It may have been moved or removed.".into()), _ => Err("The plugin editor closed unexpectedly. The previous settings were kept.".into()) }
}

pub fn scan() -> Vec<(String, String)> {
    let mut out = vec![];
    let pf = std::env::var_os("ProgramFiles").unwrap_or_else(|| r"C:\Program Files".into());
    fn walk(d: &Path, depth: u8, out: &mut Vec<(String, String)>) {
        for e in fs::read_dir(d).into_iter().flatten().flatten() {
            let p = e.path();
            if out.len() > 1000 { return; }
            let name = || (p.file_stem().unwrap_or_default().to_string_lossy().into_owned(), p.to_string_lossy().into_owned());
            if bridged(&p) { if p.is_file() || p.join("Contents").join("x86_64-win").is_dir() { out.push(name()); } }
            else if p.is_dir() { if depth > 0 { walk(&p, depth - 1, out); } }
            else if p.extension().is_some_and(|x| x.eq_ignore_ascii_case("dll")) { out.push(name()); }
        }
    }
    for s in ["VstPlugins", r"Steinberg\VstPlugins", r"Common Files\VST2", r"Common Files\Steinberg\VST2", r"EqualizerAPO\VSTPlugins", r"Common Files\VST3", r"Common Files\CLAP"] { walk(&PathBuf::from(&pf).join(s), 3, &mut out); }
    if let Some(l) = std::env::var_os("LOCALAPPDATA") { for s in [r"Programs\Common\VST3", r"Programs\Common\CLAP"] { walk(&PathBuf::from(&l).join(s), 3, &mut out); } }
    for d in std::env::var_os("CLAP_PATH").iter().flat_map(std::env::split_paths) { walk(&d, 3, &mut out); }
    out.sort_by_key(|x| x.0.to_lowercase()); out.dedup_by(|a, b| a.1.eq_ignore_ascii_case(&b.1));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn folders_and_lists() {
        let d = std::env::temp_dir().join(format!("pb-vst-{}", std::process::id())); let b = d.join("A.vst3"); let f = b.join("Contents").join("x86_64-win").join("A.vst3");
        fs::create_dir_all(f.parent().unwrap()).unwrap(); fs::write(&f, "x").unwrap(); assert_eq!(whole(&f), b); assert_eq!(whole(&b), b); assert_eq!(whole(Path::new("/x/B.clap")), Path::new("/x/B.clap"));
        copy_tree(&b, &d.join("C.vst3"), &mut 10).unwrap(); assert!(d.join("C.vst3/Contents/x86_64-win/A.vst3").is_file()); assert!(copy_tree(&b, &d.join("D.vst3"), &mut 0).is_err());
        let t = d.join("t.txt"); fs::write(&t, "I|name|N\r\nI|delay|32\nL|a.b|One | two\nL|c|Three\nC|QUJD\n").unwrap(); let mut p = Plugin::default(); read(&t, &mut p);
        assert_eq!((p.name.as_str(), p.delay, p.chunk.as_str()), ("N", 32, "QUJD")); assert_eq!(p.choices, [("a.b".to_string(), "One | two".to_string()), ("c".into(), "Three".into())]); let _ = fs::remove_dir_all(&d);
    }
}
