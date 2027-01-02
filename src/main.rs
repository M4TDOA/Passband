#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]
mod apo;
mod audio;
mod engine;
mod loud;
mod midi;
mod tune;
mod vst;
mod win;

use serde::Serialize;
use std::{fs, path::PathBuf, sync::{atomic::{AtomicBool, Ordering}, Mutex}, time::Duration};
use tauri::{Emitter, Manager, State, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

const DOWNLOAD_PAGE: &str = "https://sourceforge.net/projects/equalizerapo/";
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
    loud: Mutex<loud::Loudness>,
    midi: Mutex<midi::Midi>,
    /// Look out for applications that start, so groups can set their volume.
    watching: AtomicBool,
    /// A scene asked for on the command line before the window was ready.
    wanted: Mutex<Option<String>>,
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
    for (a, k) in keys.iter().filter(|(_, k)| !k.is_empty()).take(64) {
        match k.parse::<tauri_plugin_global_shortcut::Shortcut>() {
            Ok(s) if g.register(s).is_ok() => have.push((a.clone(), s)),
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
fn vst_inspect(app: State<App>, path: String, id: Option<String>) -> Result<vst::Plugin, String> { vst::inspect(std::path::Path::new(&path), id.as_deref().unwrap_or(""), &dir()?, &with_shared(&app, |s| s.bridge.clone())?) }
#[tauri::command(async)]
fn vst_pick(app: tauri::AppHandle) -> Result<Option<vst::Plugin>, String> {
    use tauri_plugin_dialog::DialogExt;
    let Some(f) = app.dialog().file().add_filter("Audio plugins (VST3, CLAP, VST2)", &["vst3", "clap", "dll"]).blocking_pick_file() else { return Ok(None) };
    vst::inspect(&f.into_path().map_err(|e| e.to_string())?, "", &dir()?, &with_shared(&app.state::<App>(), |s| s.bridge.clone())?).map(Some)
}
#[tauri::command(async)]
fn vst_edit(app: tauri::AppHandle, plugin: vst::Plugin, tag: String) -> Result<vst::Plugin, String> {
    let bridge = with_shared(&app.state::<App>(), |s| s.bridge.clone())?;
    vst::edit(plugin, &bridge, &|p| { let _ = app.emit("vst", (tag.clone(), p.clone())); })
}

fn show(app: &tauri::AppHandle) { if let Some(w) = app.get_webview_window("main") { let _ = w.show(); let _ = w.unminimize(); let _ = w.set_focus(); } }

/// `Passband.exe --scene "Movie night"`, for Stream Deck buttons, Windows shortcuts and scripts.
fn scene_arg(args: &[String]) -> Option<String> { args.iter().position(|a| a == "--scene").and_then(|i| args.get(i + 1)).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) }
#[tauri::command]
fn wanted_scene(app: State<App>) -> Option<String> { app.wanted.lock().unwrap().take() }
#[tauri::command]
fn program_path() -> String { std::env::current_exe().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default() }
#[tauri::command]
fn watch_apps(app: State<App>, on: bool) { app.watching.store(on, Ordering::Relaxed) }
/// Opens or closes MIDI controllers and lists them, with whether each could be opened.
#[tauri::command(async)]
fn midi(app: State<App>, on: bool) -> Vec<(String, bool)> { let mut m = app.midi.lock().unwrap(); m.on = on; m.refresh(); m.list() }
#[tauri::command]
fn loud_start(app: State<App>, source: audio::Source) { app.loud.lock().unwrap().start(source) }
#[tauri::command]
fn loud_stop(app: State<App>) { app.loud.lock().unwrap().stop() }
#[tauri::command]
fn loud_reset(app: State<App>) { app.loud.lock().unwrap().reset() }
#[tauri::command]
fn loud_read(app: State<App>) -> loud::Reading { app.loud.lock().unwrap().read() }

#[cfg(windows)]
fn tray_menu(app: &tauri::AppHandle, scenes: &[(String, String)]) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, Submenu};
    let m = Menu::with_items(app, &[&MenuItem::with_id(app, "open", "Open Passband", true, None::<&str>)?])?;
    if !scenes.is_empty() {
        let s = Submenu::new(app, "Scenes", true)?;
        for (id, name) in scenes { s.append(&MenuItem::with_id(app, format!("scene:{id}"), name.replace('&', "&&"), true, None::<&str>)?)?; }
        m.append(&s)?;
    }
    m.append(&MenuItem::with_id(app, "quit", "Quit Passband", true, None::<&str>)?)?; Ok(m)
}
/// Lists the scenes in the notification area menu.
#[tauri::command]
fn tray_scenes(app: tauri::AppHandle, scenes: Vec<(String, String)>) {
    #[cfg(windows)]
    if let (Some(t), Ok(m)) = (app.tray_by_id("tray"), tray_menu(&app, &scenes)) { let _ = t.set_menu(Some(m)); }
    #[cfg(not(windows))]
    let _ = (app, scenes);
}

/// Keeps passthrough reachable after the window closes.
#[cfg(windows)]
fn tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    let m = tray_menu(app.handle(), &[])?;
    let mut t = TrayIconBuilder::with_id("tray").tooltip("Passband").menu(&m).show_menu_on_left_click(false)
        .on_menu_event(|app, e| match e.id().as_ref() { "quit" => { write_safe(&app.state::<App>()); app.exit(0) } "open" => show(app), a => { let _ = app.emit("action", a.to_string()); } })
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
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            match scene_arg(&args) { Some(s) => { let _ = app.emit("scene", s); } None => show(app) }
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().with_handler(|app, key, ev| {
            if ev.state() != ShortcutState::Pressed { return; }
            let what = app.state::<App>().keys.lock().unwrap().iter().find(|k| k.1 == *key).map(|k| k.0.clone());
            if what.as_deref() == Some("mute") {
                std::thread::spawn({ let app = app.clone(); move || { win::com(); if let Some(m) = audio::toggle_mic() { let _ = app.emit("muted", m); } } });
                return;
            }
            if what.as_deref() != Some("panic") { if let Some(a) = what { let _ = app.emit("action", a); } return; }
            // Silence the EQ from here first, so it works even if the window is frozen.
            if let Some(d) = win::config_dir() { let _ = apo::write_ours(&d, FLAT); }
            let _ = app.emit("panic", ());
        }).build())
        .plugin(tauri_plugin_dialog::init())
        .manage(App::default())
        .setup(|app| {
            engine::finish_fresh(&data_dir(app.handle()));
            let (tray, scene) = (tray(app).is_ok(), scene_arg(&std::env::args().collect::<Vec<_>>()));
            if !(tray && (scene.is_some() || std::env::args().any(|a| a == "--tray"))) { show(app.handle()); }
            *app.state::<App>().wanted.lock().unwrap() = scene;
            let (h, heard) = (app.handle().clone(), midi::channel());
            std::thread::spawn(move || loop {
                // A turned knob sends hundreds of messages a second. Only its latest position matters.
                let Ok(first) = heard.recv() else { return };
                std::thread::sleep(Duration::from_millis(15));
                let mut last: Vec<(String, f32)> = vec![];
                for (k, v) in std::iter::once(first).chain(heard.try_iter()).filter_map(midi::decode) { if let Some(x) = last.iter_mut().find(|x| x.0 == k) { x.1 = v } else { last.push((k, v)) } }
                if !last.is_empty() { let _ = h.emit("midi", last); }
            });
            let h = app.handle().clone();
            std::thread::spawn(move || {
                win::com(); let mut was = None;
                loop {
                    std::thread::sleep(Duration::from_millis(1200));
                    { let a = h.state::<App>(); let mut m = a.midi.lock().unwrap(); if m.on { m.refresh(); } }
                    if !h.state::<App>().watching.load(Ordering::Relaxed) { was = None; continue; }
                    let now = audio::app_sessions();
                    if was.as_ref() != Some(&now) { let _ = h.emit("apps", &now); was = Some(now); }
                }
            });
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
        .invoke_handler(tauri::generate_handler![midi, wanted_scene, program_path, watch_apps, loud_start, loud_stop, loud_reset, loud_read, tray_scenes, status, devices, connect, mute_others, apply, meter, open_setup, install_engine, load_state, save_state, inputs, mic_prepare, mic_params, mic_watch, mic_muted, mic_monitor, mic_monitoring, mic_record, mic_tune, mixer, open_apps, app_icon, set_volume, feed_set, feed_state, buses_set, bus_params, set_stay, set_keys, autostart, set_zoom, export_settings, import_settings, all_devices, enable_device, default_device, vst_scan, vst_inspect, vst_pick, vst_edit, browser_extension])
        .run(tauri::generate_context!())
        .expect("Passband could not start");
}

#[cfg(test)]
mod tests {
    #[test]
    fn scene_on_the_command_line() {
        let f = |a: &[&str]| super::scene_arg(&a.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        assert_eq!(f(&["p.exe", "--scene", " Movie night "]).as_deref(), Some("Movie night")); assert!(f(&["p.exe", "--scene"]).is_none() && f(&["p.exe", "--tray"]).is_none() && f(&["p.exe", "--scene", ""]).is_none());
    }
}
