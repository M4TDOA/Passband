#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]
mod apo;
mod audio;
mod engine;
mod tune;
mod vst;
mod win;

use serde::Serialize;
use std::{fs, path::PathBuf, sync::{atomic::{AtomicBool, Ordering}, Mutex}, time::Duration};
use tauri::{Emitter, Manager, State, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

const DOWNLOAD_PAGE: &str = "https://sourceforge.net/projects/equalizerapo/";
/// Actions that can have a shortcut that works from any app.
const ACTIONS: [&str; 2] = ["panic", "mute"];
const FLAT: &str = "# Passband: stopped, no processing\r\n";

#[derive(Default)]
struct App {
    /// Settings with every Danger zone boost removed. Written whenever the app goes away.
    safe: Mutex<Option<String>>,
    metered: Mutex<String>,
    closing: AtomicBool,
    hotkey: AtomicBool,
    shared: Mutex<Option<audio::Shared>>,
    listener: Mutex<audio::Listener>,
    feeds: Mutex<audio::Feeds>,
    buses: Mutex<audio::Buses>,
    /// Closing the window hides it in the tray instead of quitting.
    stay: AtomicBool,
    keys: Mutex<Vec<(String, tauri_plugin_global_shortcut::Shortcut)>>,
    slot: Mutex<Option<usize>>,
    takes: Mutex<[(Vec<f32>, u32); 2]>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Status { installed: bool, connected: bool, others: usize, muted: usize, hotkey: bool, bundled: bool, problem: Option<String> }

fn dir() -> Result<PathBuf, String> { win::config_dir().ok_or_else(|| "Equalizer APO is not installed".into()) }
fn say(e: std::io::Error) -> String {
    if e.kind() == std::io::ErrorKind::PermissionDenied {
        "Windows blocked writing to Equalizer APO's config folder. Reinstalling Equalizer APO resets its permissions.".into()
    } else { format!("Could not update Equalizer APO's config: {e}") }
}

#[tauri::command]
fn status(app: State<App>) -> Status {
    let mut s = Status { installed: false, connected: false, others: 0, muted: 0, hotkey: app.hotkey.load(Ordering::Relaxed), bundled: engine::bundled().is_some(), problem: None };
    if let Some(d) = win::config_dir() {
        s.installed = true;
        match apo::inspect(&d) {
            Ok(h) => { s.connected = h.connected; s.others = h.others; s.muted = h.muted; }
            Err(e) => s.problem = Some(say(e)),
        }
    }
    s
}

#[tauri::command(async)]
fn devices() -> Vec<win::Device> { win::com(); win::devices() }

#[tauri::command]
fn connect() -> Result<(), String> { apo::connect(&dir()?).map_err(say) }

#[tauri::command]
fn mute_others(mute: bool) -> Result<(), String> { apo::mute_others(&dir()?, mute).map_err(say) }

#[tauri::command]
fn apply(app: State<App>, live: String, safe: String) -> Result<(), String> {
    let mut held = app.safe.lock().unwrap();
    if app.closing.load(Ordering::SeqCst) { return Ok(()); }
    *held = Some(safe);
    apo::write_ours(&dir()?, &live).map_err(say)
}

#[tauri::command]
fn meter(app: State<App>, guid: String) { *app.metered.lock().unwrap() = guid; }

#[tauri::command]
fn open_setup(what: String) -> bool {
    match what.as_str() {
        "download" => win::open(DOWNLOAD_PAGE),
        "playback" => win::open_sound(0),
        "recording" => win::open_sound(1),
        "author" => win::open("https://github.com/M4TDOA"),
        "selector" => win::selector().map(|p| win::open_program(&p)).unwrap_or(false),
        _ => false,
    }
}

/// Puts the browser extension in Documents, where a folder picker finds it, and shows it. Returns the path.
#[tauri::command(async)]
fn browser_extension(app: tauri::AppHandle) -> Result<String, String> {
    const FILES: [(&str, &[u8]); 6] = [("manifest.json", include_bytes!("../extension/manifest.json")), ("background.js", include_bytes!("../extension/background.js")), ("page.js", include_bytes!("../extension/page.js")),
        ("popup.html", include_bytes!("../extension/popup.html")), ("popup.js", include_bytes!("../extension/popup.js")), ("icon.png", include_bytes!("../extension/icon.png"))];
    let d = app.path().document_dir().map_err(|e| e.to_string())?.join("Passband").join("Browser extension");
    std::fs::create_dir_all(&d).and_then(|_| FILES.iter().try_for_each(|(n, b)| std::fs::write(d.join(n), b))).map_err(|e| format!("The extension could not be saved: {e}"))?;
    let p = d.to_string_lossy().into_owned(); win::open(&p); Ok(p)
}

fn data_dir(app: &tauri::AppHandle) -> PathBuf { app.path().app_config_dir().unwrap_or_default() }

#[tauri::command(async)]
fn install_engine(app: tauri::AppHandle) -> Result<(), String> {
    win::com();
    let h = app.clone();
    engine::install(&data_dir(&app), &move |stage, pct| { let _ = h.emit("engine", (stage, pct)); }).map_err(|f| f.text().into())
}

#[tauri::command(async)]
fn inputs() -> Vec<win::Device> { win::com(); win::inputs() }

fn with_shared<T>(app: &App, f: impl FnOnce(&mut audio::Shared) -> T) -> Result<T, String> {
    let mut s = app.shared.lock().unwrap();
    if s.is_none() { *s = Some(audio::Shared::open(&dir()?).map_err(say)?); }
    Ok(f(s.as_mut().unwrap()))
}
/// Puts the microphone plugin in place and says where it is.
#[tauri::command(async)]
fn mic_prepare(app: State<App>) -> Result<String, String> { with_shared(&app, |s| s.plugin.to_string_lossy().into_owned()) }
#[tauri::command]
fn mic_params(app: State<App>, slot: usize, values: Vec<f32>) -> Result<(), String> { with_shared(&app, |s| s.set_params(slot, &values)) }
/// Opens a microphone while its page is showing. An empty guid closes it.
#[tauri::command]
fn mic_watch(app: State<App>, guid: String, slot: Option<usize>) { app.listener.lock().unwrap().watch(&guid); *app.slot.lock().unwrap() = slot; }
#[tauri::command(async)]
fn mic_muted(guid: String) -> bool { win::com(); audio::input_muted(&guid).unwrap_or(false) }
#[tauri::command(async)]
fn mic_monitor(app: State<App>, on: bool) { app.listener.lock().unwrap().monitor(on); }
#[tauri::command]
fn mic_monitoring(app: State<App>) -> String { app.listener.lock().unwrap().monitoring() }
/// take 0 = quiet room, 1 = voice (both kept for tuning), 2 = returned as a sound file to listen to.
#[tauri::command(async)]
fn mic_record(app: State<App>, secs: f32, take: usize) -> Result<Option<String>, String> {
    use base64::Engine;
    let r = app.listener.lock().unwrap().recorder();
    let (x, rate) = r.take(secs.clamp(1., 30.))?;
    if take < 2 { app.takes.lock().unwrap()[take] = (x, rate); return Ok(None); }
    Ok(Some(base64::engine::general_purpose::STANDARD.encode(audio::wav(&x, rate))))
}
#[tauri::command(async)]
fn mic_tune(app: State<App>) -> Result<tune::Tuned, String> {
    let t = std::mem::take(&mut *app.takes.lock().unwrap());
    tune::tune(&t[0].0, &t[1].0, t[1].1.max(8000) as f64)
}

#[tauri::command(async)]
fn mixer() -> Vec<audio::Strip> { win::com(); audio::mixer() }
#[tauri::command(async)]
fn open_apps() -> Vec<audio::App> { audio::open_apps() }
#[tauri::command(async)]
fn app_icon(id: String) -> Option<String> { audio::app_icon(&id) }
#[tauri::command(async)]
fn set_volume(kind: String, id: String, vol: Option<f32>, mute: Option<bool>) { win::com(); audio::set_volume(&kind, &id, vol, mute) }
#[tauri::command(async)]
fn feed_set(app: State<App>, sources: Vec<audio::Source>) -> Result<(), String> { with_shared(&app, |s| app.feeds.lock().unwrap().set(sources, s)) }
/// Devices for A1 to A3. An empty string switches one off.
#[tauri::command(async)]
fn buses_set(app: State<App>, ids: Vec<String>) -> Result<(), String> { with_shared(&app, |s| app.buses.lock().unwrap().set(ids, s)) }
#[tauri::command]
fn bus_params(app: State<App>, bus: usize, values: Vec<f32>) { app.buses.lock().unwrap().params(bus, &values) }
#[tauri::command]
fn feed_state(app: State<App>, slot: Option<usize>) -> serde_json::Value {
    let src = { let f = app.feeds.lock().unwrap(); let s = f.state.lock().unwrap().clone(); s };
    let bus: Vec<_> = { let b = app.buses.lock().unwrap(); let s = b.state.lock().unwrap().clone(); s.into_iter().enumerate().map(|(i, state)| audio::Live { state, peak: b.peak(i) }).collect() };
    let mic = slot.and_then(|s| app.shared.lock().unwrap().as_ref().map(|m| m.meters(s)));
    serde_json::json!({ "src": src, "bus": bus, "mic": mic })
}
#[tauri::command]
fn set_stay(app: State<App>, on: bool) { app.stay.store(on, Ordering::Relaxed) }
/// Returns the actions whose keys could not be used, usually because another app has them.
#[tauri::command]
fn set_keys(handle: tauri::AppHandle, app: State<App>, keys: std::collections::HashMap<String, String>) -> Vec<String> {
    let g = handle.global_shortcut();
    let mut have = app.keys.lock().unwrap();
    for (_, k) in have.drain(..) { let _ = g.unregister(k); }
    let mut bad = vec![];
    for a in ACTIONS {
        let Some(k) = keys.get(a).filter(|k| !k.is_empty()) else { continue };
        match k.parse::<tauri_plugin_global_shortcut::Shortcut>() {
            Ok(s) if g.register(s).is_ok() => have.push((a.into(), s)),
            _ => bad.push(a.to_string()),
        }
    }
    app.hotkey.store(have.iter().any(|k| k.0 == "panic"), Ordering::Relaxed);
    bad
}
#[tauri::command]
fn autostart(on: Option<bool>) -> Result<bool, String> { win::autostart(on) }
#[tauri::command]
fn set_zoom(window: tauri::WebviewWindow, scale: f64) -> Result<(), String> { window.set_zoom(scale.clamp(0.7, 1.6)).map_err(|e| e.to_string()) }
#[tauri::command(async)]
fn export_settings(app: tauri::AppHandle, json: String) -> Result<bool, String> {
    use tauri_plugin_dialog::DialogExt;
    let Some(f) = app.dialog().file().set_file_name("Passband settings.json").add_filter("Settings", &["json"]).blocking_save_file() else { return Ok(false) };
    fs::write(f.into_path().map_err(|e| e.to_string())?, json).map_err(|e| e.to_string())?; Ok(true)
}
#[tauri::command(async)]
fn import_settings(app: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let Some(f) = app.dialog().file().add_filter("Settings", &["json"]).blocking_pick_file() else { return Ok(None) };
    let p = f.into_path().map_err(|e| e.to_string())?;
    if fs::metadata(&p).map(|m| m.len()).unwrap_or(0) > 40_000_000 { return Err("The selected file is too large to be a Passband backup.".into()); }
    fs::read_to_string(p).map(Some).map_err(|_| "The file could not be read.".into())
}

/// Every device Windows knows, including the ones that are switched off.
#[tauri::command(async)]
fn all_devices() -> (Vec<win::Device>, Vec<win::Device>) { win::com(); (win::every(false), win::every(true)) }
#[tauri::command(async)]
fn enable_device(guid: String, input: bool, on: bool) -> Result<(), String> { win::com(); audio::enable_device(&guid, input, on) }
#[tauri::command(async)]
fn default_device(guid: String, input: bool) -> Result<(), String> { win::com(); audio::default_device(&guid, input) }

#[tauri::command(async)]
fn vst_scan() -> Vec<(String, String)> { vst::scan() }
#[tauri::command(async)]
fn vst_inspect(path: String) -> Result<vst::Plugin, String> { vst::inspect(std::path::Path::new(&path), &dir()?) }
#[tauri::command(async)]
fn vst_pick(app: tauri::AppHandle) -> Result<Option<vst::Plugin>, String> {
    use tauri_plugin_dialog::DialogExt;
    let Some(f) = app.dialog().file().add_filter("VST2 plugin", &["dll"]).blocking_pick_file() else { return Ok(None) };
    vst::inspect(&f.into_path().map_err(|e| e.to_string())?, &dir()?).map(Some)
}
#[tauri::command(async)]
fn vst_edit(app: tauri::AppHandle, plugin: vst::Plugin, tag: String) -> Result<vst::Plugin, String> {
    vst::edit(plugin, &|p| { let _ = app.emit("vst", (tag.clone(), p.clone())); })
}

fn show(app: &tauri::AppHandle) { if let Some(w) = app.get_webview_window("main") { let _ = w.show(); let _ = w.unminimize(); let _ = w.set_focus(); } }

/// Keeps passthrough reachable after the window closes.
#[cfg(windows)]
fn tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::{menu::{Menu, MenuItem}, tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent}};
    let m = Menu::with_items(app, &[&MenuItem::with_id(app, "open", "Open Passband", true, None::<&str>)?, &MenuItem::with_id(app, "quit", "Quit Passband", true, None::<&str>)?])?;
    let mut t = TrayIconBuilder::with_id("tray").tooltip("Passband").menu(&m).show_menu_on_left_click(false)
        .on_menu_event(|app, e| if e.id() == "quit" { write_safe(&app.state::<App>()); app.exit(0) } else { show(app) })
        .on_tray_icon_event(|t, e| if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e { show(t.app_handle()) });
    if let Some(i) = app.default_window_icon() { t = t.icon(i.clone()); }
    t.build(app)?; Ok(())
}
#[cfg(not(windows))]
fn tray(_: &tauri::App) -> tauri::Result<()> { Ok(()) }

fn state_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let d = app.path().app_config_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d.join("settings.json"))
}
#[tauri::command]
fn load_state(app: tauri::AppHandle) -> Option<String> { fs::read_to_string(state_path(&app).ok()?).ok() }
#[tauri::command]
fn save_state(app: tauri::AppHandle, json: String) -> Result<(), String> {
    let p = state_path(&app)?;
    let tmp = p.with_extension("tmp");
    fs::write(&tmp, json).and_then(|_| fs::rename(&tmp, &p)).map_err(|e| e.to_string())
}

fn write_safe(app: &App) {
    let held = app.safe.lock().unwrap();
    app.closing.store(true, Ordering::SeqCst);
    if let (Some(t), Some(d)) = (held.as_ref(), win::config_dir()) { let _ = apo::write_ours(&d, t); }
}

/// Used by the setup program: installs the audio engine without opening the window.
fn engine_only() -> i32 {
    let Some(base) = std::env::var_os("APPDATA") else { return engine::Fail::Installer as i32 };
    win::com();
    engine::install(&PathBuf::from(base).join("ca.m4tdoa.passband"), &|_, _| {}).map_or_else(|f| f as i32, |_| 0)
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--install-engine") { std::process::exit(engine_only()); }
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            show(app);
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().with_handler(|app, key, ev| {
            if ev.state() != ShortcutState::Pressed { return; }
            let what = app.state::<App>().keys.lock().unwrap().iter().find(|k| k.1 == *key).map(|k| k.0.clone());
            if what.as_deref() == Some("mute") {
                std::thread::spawn({ let app = app.clone(); move || { win::com(); if let Some(m) = audio::toggle_mic() { let _ = app.emit("muted", m); } } });
                return;
            }
            if what.as_deref() != Some("panic") { return; }
            // Silence the EQ from here first, so it works even if the window is frozen.
            if let Some(d) = win::config_dir() { let _ = apo::write_ours(&d, FLAT); }
            let _ = app.emit("panic", ());
        }).build())
        .plugin(tauri_plugin_dialog::init())
        .manage(App::default())
        .setup(|app| {
            engine::finish_fresh(&data_dir(app.handle()));
            let tray = tray(app).is_ok();
            if !(tray && std::env::args().any(|a| a == "--tray")) { show(app.handle()); }
            let h = app.handle().clone();
            std::thread::spawn(move || {
                win::com();
                let (mut open, mut meter) = (String::new(), None);
                loop {
                    std::thread::sleep(Duration::from_millis(60));
                    let a = h.state::<App>();
                    if let Some(slot) = *a.slot.lock().unwrap() {
                        if let Some(s) = a.shared.lock().unwrap().as_ref() { let _ = h.emit("mic", s.meters(slot)); }
                    }
                    let want = h.state::<App>().metered.lock().unwrap().clone();
                    if want.is_empty() { continue; }
                    if want != open || meter.is_none() {
                        meter = win::Meter::open(&want);
                        open = want;
                        if meter.is_none() { std::thread::sleep(Duration::from_secs(2)); continue; }
                    }
                    match meter.as_ref().and_then(|m: &win::Meter| m.peak()) {
                        Some(p) => { let _ = h.emit("peak", p); }
                        None => meter = None,
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|w, e| {
            let app = w.state::<App>();
            if let WindowEvent::CloseRequested { api, .. } = e {
                if cfg!(windows) && app.stay.load(Ordering::Relaxed) {
                    api.prevent_close();
                    app.listener.lock().unwrap().watch("");
                    let _ = w.emit("hidden", ()); let _ = w.hide();
                    return;
                }
            }
            if matches!(e, WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed) { write_safe(&app); }
        })
        .invoke_handler(tauri::generate_handler![status, devices, connect, mute_others, apply, meter, open_setup, install_engine, load_state, save_state, inputs, mic_prepare, mic_params, mic_watch, mic_muted, mic_monitor, mic_monitoring, mic_record, mic_tune, mixer, open_apps, app_icon, set_volume, feed_set, feed_state, buses_set, bus_params, set_stay, set_keys, autostart, set_zoom, export_settings, import_settings, all_devices, enable_device, default_device, vst_scan, vst_inspect, vst_pick, vst_edit, browser_extension])
        .run(tauri::generate_context!())
        .expect("Passband could not start");
}
