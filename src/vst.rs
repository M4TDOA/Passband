//! Third-party VST2 plugins. They run inside Equalizer APO; this only finds, inspects and edits them.
use serde::{Deserialize, Serialize};
use std::{fs, path::{Path, PathBuf}, process::Command, time::Duration};

#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(default)]
pub struct Plugin { pub path: String, pub name: String, pub window: bool, pub chunk: String, pub params: Vec<(String, String)>, pub note: String }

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
        else if let Some(v) = l.strip_prefix("I|synth|") { if v.trim() == "1" { into.note = "synth".into(); } }
    }
}
fn temp() -> PathBuf { static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0); std::env::temp_dir().join(format!("passband-vst-{}-{}.txt", std::process::id(), N.fetch_add(1, std::sync::atomic::Ordering::Relaxed))) }

/// Windows audio runs under its own account and cannot read personal folders, so those plugins are copied.
fn reachable(p: &Path, config: &Path) -> Result<PathBuf, String> {
    let home = std::env::var_os("USERPROFILE").map(PathBuf::from);
    let inside = home.is_some_and(|h| p.to_string_lossy().to_lowercase().starts_with(&h.to_string_lossy().to_lowercase()));
    if !inside { return Ok(p.into()); }
    let d = config.join("passband").join("vst"); fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    let to = d.join(p.file_name().ok_or("Not a file.")?);
    if fs::read(p).ok() != fs::read(&to).ok() { fs::copy(p, &to).map_err(|e| format!("Could not copy the plugin: {e}"))?; }
    Ok(to)
}

pub fn inspect(p: &Path, config: &Path) -> Result<Plugin, String> {
    let s = p.to_string_lossy().into_owned();
    if s.contains(['"', '\n', '\r']) { return Err("This file name is not supported.".into()); }
    if s.to_lowercase().ends_with(".vst3") { return Err("VST3 plugins are not supported by the audio engine. Use the 64-bit VST2 version (.dll) if available.".into()); }
    let p = reachable(p, config)?;
    let t = temp();
    let mut c = run(&["info".as_ref(), p.as_os_str(), t.as_os_str()])?;
    let mut left = 200;
    let code = loop {
        match c.try_wait() { Ok(Some(s)) => break s.code().unwrap_or(-1), Ok(None) if left > 0 => { left -= 1; std::thread::sleep(Duration::from_millis(100)); } _ => { let _ = c.kill(); break -2 } }
    };
    let mut r = Plugin { path: p.to_string_lossy().into_owned(), ..Default::default() };
    read(&t, &mut r); let _ = fs::remove_file(&t);
    match code {
        0 if r.note == "synth" => Err("This plugin is an instrument. Only effects are supported.".into()),
        0 => { if r.name.is_empty() { r.name = p.file_stem().unwrap_or_default().to_string_lossy().into_owned(); } Ok(r) }
        3 => Err("This plugin is 32-bit. A 64-bit version is required.".into()),
        4 => Err("The plugin could not be loaded. Additional files from its installer may be required.".into()),
        5 => Err("This file is not a VST2 plugin.".into()),
        6 => Err("VST3 plugins are not supported by the audio engine. Use a 64-bit VST2 version.".into()),
        -2 => Err("The plugin did not respond, and was not added.".into()),
        _ => Err("The plugin crashed while opening, and was not added.".into()),
    }
}

/// Blocks until the plugin's window closes. `live` gets every settled change.
pub fn edit(mut p: Plugin, live: &dyn Fn(&Plugin)) -> Result<Plugin, String> {
    let t = temp();
    let text = if p.chunk.is_empty() { p.params.iter().map(|(n, v)| format!("P|{n}|{v}\n")).collect::<String>() } else { format!("C|{}\n", p.chunk) };
    fs::write(&t, text).map_err(|e| e.to_string())?;
    let title = format!("{} (Passband)", p.name);
    let mut c = run(&["edit".as_ref(), p.path.as_ref(), t.as_os_str(), title.as_ref()])?;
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
    match code { 0 => Ok(p), 7 => Err("This plugin has no editor and uses its default settings.".into()), _ => Err("The plugin editor closed unexpectedly. The previous settings were kept.".into()) }
}

pub fn scan() -> Vec<(String, String)> {
    let mut out = vec![];
    let pf = std::env::var_os("ProgramFiles").unwrap_or_else(|| r"C:\Program Files".into());
    fn walk(d: &Path, depth: u8, out: &mut Vec<(String, String)>) {
        for e in fs::read_dir(d).into_iter().flatten().flatten() {
            let p = e.path();
            if out.len() > 300 { return; }
            if p.is_dir() { if depth > 0 { walk(&p, depth - 1, out); } }
            else if p.extension().is_some_and(|x| x.eq_ignore_ascii_case("dll")) { out.push((p.file_stem().unwrap_or_default().to_string_lossy().into_owned(), p.to_string_lossy().into_owned())); }
        }
    }
    for s in ["VstPlugins", r"Steinberg\VstPlugins", r"Common Files\VST2", r"Common Files\Steinberg\VST2", r"EqualizerAPO\VSTPlugins"] { walk(&PathBuf::from(&pf).join(s), 3, &mut out); }
    out.sort_by_key(|x| x.0.to_lowercase()); out.dedup_by(|a, b| a.1.eq_ignore_ascii_case(&b.1));
    out
}
