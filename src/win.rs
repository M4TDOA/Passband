//! Registry and Core Audio lookups.
use serde::Serialize;
use std::path::PathBuf;

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub guid: String, pub name: String, pub driver: String,
    pub is_default: bool, pub attached: bool, pub enhancements_off: bool,
    /// Equalizer APO sits in the stream or mode position. Raw streams, which Chromium browsers open, skip those.
    pub raw_skips: bool,
    pub channels: u16, pub sample_rate: u32,
    /// on, off (disabled in Windows) or unplugged.
    pub state: &'static str,
    /// Added by software for its own use, so left out of the lists at first.
    pub hidden: bool,
}

/// Virtual outputs Steam adds for Remote Play. Nobody listens to them directly.
#[cfg_attr(not(windows), allow(dead_code))]
fn is_hidden(driver: &str) -> bool { driver.trim().to_lowercase().starts_with("steam streaming") }

pub enum Ran { Declined, Exit(u32), Failed }

#[cfg(windows)]
mod imp {
    use super::*;
    use windows::{core::*, Win32::{Foundation::*, System::Threading::*, Media::Audio::{*, Endpoints::*}, System::Com::*, UI::{Shell::*, WindowsAndMessaging::*}}};
    use winreg::{enums::*, RegKey};

    const AUDIO: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio";
    const PRE_MIX: &str = "{EACD2258-FCAC-4FF4-B36D-419E924A6D79}";
    const POST_MIX: &str = "{EC1CC9CE-FAED-4822-828A-82A81A6F018F}";

    fn apo_key() -> Option<RegKey> {
        RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey_with_flags(r"SOFTWARE\EqualizerAPO", KEY_READ | KEY_WOW64_64KEY).ok()
    }
    pub fn config_dir() -> Option<PathBuf> {
        let k = apo_key()?;
        let p: String = k.get_value("ConfigPath").ok()
            .or_else(|| k.get_value::<String, _>("InstallPath").ok().map(|i| format!(r"{i}\config")))?;
        let p = PathBuf::from(p);
        p.is_dir().then_some(p)
    }
    pub fn selector() -> Option<PathBuf> {
        let i: String = apo_key()?.get_value("InstallPath").ok()?;
        ["DeviceSelector.exe", "Configurator.exe"].iter().map(|f| PathBuf::from(&i).join(f)).find(|p| p.is_file())
    }

    pub fn is_arm() -> bool {
        // Windows reports the real processor here even to emulated programs.
        RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey(r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment")
            .and_then(|k| k.get_value::<String, _>("PROCESSOR_ARCHITECTURE")).map(|a| a.eq_ignore_ascii_case("ARM64")).unwrap_or(false)
    }
    pub fn old_config_exists() -> bool {
        let pf = std::env::var_os("ProgramFiles").unwrap_or_else(|| r"C:\Program Files".into());
        PathBuf::from(pf).join(r"EqualizerAPO\config\config.txt").exists()
    }
    /// Shows the Windows permission prompt, runs the program and waits for it.
    pub fn run_elevated(exe: &std::path::Path, args: &str) -> Ran {
        let (file, args) = (HSTRING::from(exe.as_os_str()), HSTRING::from(args));
        let mut i = SHELLEXECUTEINFOW {
            cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32, fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
            lpVerb: w!("runas"), lpFile: PCWSTR(file.as_ptr()), lpParameters: PCWSTR(args.as_ptr()), nShow: SW_SHOWNORMAL.0, ..Default::default()
        };
        unsafe {
            if let Err(e) = ShellExecuteExW(&mut i) {
                return if e.code() == ERROR_CANCELLED.to_hresult() { Ran::Declined } else { Ran::Failed };
            }
            if i.hProcess.is_invalid() { return Ran::Failed; }
            WaitForSingleObject(i.hProcess, INFINITE);
            let mut code = 1u32;
            let _ = GetExitCodeProcess(i.hProcess, &mut code);
            let _ = CloseHandle(i.hProcess);
            Ran::Exit(code)
        }
    }

    pub fn com() { unsafe { let _ = CoInitializeEx(None, COINIT_MULTITHREADED); } }

    fn enumerator() -> Result<IMMDeviceEnumerator> { unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) } }

    fn default_guid(input: bool) -> Option<String> {
        unsafe {
            let d = enumerator().ok()?.GetDefaultAudioEndpoint(if input { eCapture } else { eRender }, eMultimedia).ok()?;
            let id = d.GetId().ok()?;
            let s = id.to_string().ok();
            CoTaskMemFree(Some(id.0 as _));
            s?.rsplit_once('.').map(|(_, g)| g.to_lowercase())
        }
    }

    pub fn devices() -> Vec<Device> { list(false, false) }
    pub fn inputs() -> Vec<Device> { list(true, false) }
    pub fn every(input: bool) -> Vec<Device> { list(input, true) }
    fn list(input: bool, all: bool) -> Vec<Device> {
        let Ok(render) = RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey_with_flags(format!(r"{AUDIO}\{}", if input { "Capture" } else { "Render" }), KEY_READ | KEY_WOW64_64KEY) else { return vec![] };
        let default = default_guid(input);
        let mut out: Vec<Device> = render.enum_keys().flatten().filter_map(|guid| {
            let k = render.open_subkey_with_flags(&guid, KEY_READ).ok()?;
            let state: u32 = k.get_value("DeviceState").ok()?;
            // The disabled mark can be stored high or low, depending on the Windows version.
            let state = if state & 0x1000_0002 != 0 { "off" } else if state & 4 != 0 { return None } else if state & 8 != 0 { "unplugged" } else if state & 1 != 0 { "on" } else { return None };
            if state != "on" && !all { return None; }
            let p = k.open_subkey_with_flags("Properties", KEY_READ).ok()?;
            let mut d = Device {
                name: p.get_value("{a45c254e-df1c-4efd-8020-67d146a850e0},2").unwrap_or_else(|_| "Output".into()),
                driver: p.get_value("{b3f8fa53-0004-438e-9003-51a46e139bfc},6").unwrap_or_default(),
                is_default: default.as_deref() == Some(guid.to_lowercase().as_str()),
                sample_rate: 48000, channels: 2, ..Default::default()
            };
            if let Ok(f) = p.get_raw_value("{f19f064d-082c-4e27-bc73-6882a1bb8e4c},0") {
                let b = &f.bytes;
                if b.len() >= 26 {
                    d.channels = u16::from_le_bytes([b[10], b[11]]);
                    d.sample_rate = u32::from_le_bytes([b[12], b[13], b[14], b[15]]);
                }
            }
            if let Ok(fx) = k.open_subkey_with_flags("FxProperties", KEY_READ) {
                let ours = |n: &i32| {
                    fx.get_value::<String, _>(format!("{{d04e05a6-594b-4fb6-a80d-01af5eed7d1d}},{n}"))
                        .map(|v| v.eq_ignore_ascii_case(PRE_MIX) || v.eq_ignore_ascii_case(POST_MIX)).unwrap_or(false)
                };
                d.attached = [1, 2, 5, 6, 7].iter().any(ours);
                d.raw_skips = d.attached && ![1, 2].iter().any(ours);
                d.enhancements_off = fx.get_value::<u32, _>("{1da5d803-d492-4edd-8c23-e0c0ffee7f0e},5").map(|v| v != 0).unwrap_or(false);
            }
            d.state = state; d.hidden = is_hidden(&d.driver);
            d.guid = guid;
            Some(d)
        }).collect();
        out.sort_by(|a, b| b.is_default.cmp(&a.is_default).then(a.name.cmp(&b.name)).then(a.driver.cmp(&b.driver)));
        out
    }

    pub struct Meter(IAudioMeterInformation);
    impl Meter {
        pub fn open(guid: &str) -> Option<Meter> {
            unsafe {
                let id = HSTRING::from(format!("{{0.0.0.00000000}}.{guid}"));
                let d = enumerator().ok()?.GetDevice(&id).ok()?;
                d.Activate::<IAudioMeterInformation>(CLSCTX_ALL, None).ok().map(Meter)
            }
        }
        pub fn peak(&self) -> Option<f32> { unsafe { self.0.GetPeakValue().ok() } }
    }

    pub fn open(target: &str) -> bool {
        unsafe { ShellExecuteW(None, w!("open"), &HSTRING::from(target), None, None, SW_SHOWNORMAL).0 as isize > 32 }
    }
    /// Starts Passband with Windows, straight into the tray. `None` only asks.
    pub fn autostart(on: Option<bool>) -> std::result::Result<bool, String> {
        let (k, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(r"Software\Microsoft\Windows\CurrentVersion\Run").map_err(|e| e.to_string())?;
        match on {
            Some(true) => { let exe = std::env::current_exe().map_err(|e| e.to_string())?; k.set_value("Passband", &format!("\"{}\" --tray", exe.display())).map_err(|e| e.to_string())?; }
            Some(false) => { let _ = k.delete_value("Passband"); }
            None => {}
        }
        Ok(k.get_value::<String, _>("Passband").is_ok())
    }
    /// Windows' classic Sound window. Tab 0 is playback, 1 is recording.
    pub fn open_sound(tab: u8) -> bool {
        unsafe { ShellExecuteW(None, w!("open"), w!("control.exe"), &HSTRING::from(format!("mmsys.cpl,,{tab}")), None, SW_SHOWNORMAL).0 as isize > 32 }
    }
    /// Device Selector finds its Qt plugins relative to the working directory, so it must start in its own folder.
    pub fn open_program(exe: &std::path::Path) -> bool {
        let Some(dir) = exe.parent() else { return false };
        unsafe { ShellExecuteW(None, w!("open"), &HSTRING::from(exe.as_os_str()), None, &HSTRING::from(dir.as_os_str()), SW_SHOWNORMAL).0 as isize > 32 }
    }
}

/// Stand-in for development on other systems: PASSBAND_FAKE points at a folder playing Equalizer APO's config.
#[cfg(not(windows))]
mod imp {
    use super::*;
    pub fn config_dir() -> Option<PathBuf> { std::env::var_os("PASSBAND_FAKE").map(PathBuf::from) }
    pub fn selector() -> Option<PathBuf> { None }
    pub fn is_arm() -> bool { false }
    pub fn old_config_exists() -> bool { false }
    pub fn run_elevated(_: &std::path::Path, _: &str) -> Ran { Ran::Failed }
    pub fn com() {}
    pub fn devices() -> Vec<Device> {
        vec![Device { guid: "{b39fc22d-4c5d-4e65-8276-db7f999d2d06}".into(), name: "Speakers".into(), driver: "Test driver".into(),
            is_default: true, attached: true, channels: 2, sample_rate: 48000, state: "on", ..Default::default() }]
    }
    pub fn inputs() -> Vec<Device> {
        vec![Device { guid: "{c39fc22d-4c5d-4e65-8276-db7f999d2d06}".into(), name: "SC3".into(), driver: "Test mic".into(),
            is_default: true, attached: true, channels: 1, sample_rate: 48000, state: "on", ..Default::default() }]
    }
    pub struct Meter;
    impl Meter { pub fn open(_: &str) -> Option<Meter> { Some(Meter) } pub fn peak(&self) -> Option<f32> { Some(0.3) } }
    pub fn open(_: &str) -> bool { false }
    pub fn open_program(_: &std::path::Path) -> bool { false }
    pub fn autostart(on: Option<bool>) -> Result<bool, String> { Ok(on.unwrap_or(false)) }
    pub fn open_sound(_: u8) -> bool { false }
    pub fn every(input: bool) -> Vec<Device> {
        let mut v = if input { inputs() } else { devices() };
        v.push(Device { guid: "{d39fc22d-4c5d-4e65-8276-db7f999d2d09}".into(), name: if input { "Line In" } else { "Digital Output" }.into(), driver: "Test driver".into(), state: "off", ..Default::default() }); v
    }
}
pub use imp::*;

#[cfg(test)]
mod tests {
    #[test]
    fn hides_only_steam_virtual_outputs() {
        assert!(super::is_hidden("Steam Streaming Speakers") && super::is_hidden("Steam Streaming Microphone"));
        for d in ["Sound Blaster X1", "fifine SC3", "SteelSeries Arctis", ""] { assert!(!super::is_hidden(d)); }
    }
}
