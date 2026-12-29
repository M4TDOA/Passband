<p align="center"><img src="docs/img/icon.png" width="96" alt=""></p>
<h1 align="center">Passband</h1>
<p align="center">A free equalizer and mixer for Windows 10 and 11.<br>Give each output its own sound, clean up your mic, and share any app through it.</p>
<p align="center"><a href="https://github.com/M4TDOA/Passband/releases/latest"><b>Download</b></a> &nbsp; <a href="https://m4tdoa.github.io/Passband/"><b>Website with a playable demo</b></a></p>

![Simple mode](docs/img/eq-simple.webp)

## What it does

- **An EQ for each device.** Headphones, speakers and monitor each keep their own curve, even after you close the app.
- **Simple, Expert, Danger zone.** Presets and five sliders, or up to 40 bands with AutoEq import, or +30 dB behind a hold-to-arm button.
- **A better mic.** Noise removal, gate, EQ, de-esser and compressor, set up for your voice by a 15-second local measurement. 64-bit VST2 plugins too.
- **A mixer you can read.** Every app has a volume and an **Add to mic** button. No virtual cable. Routes that would feed back are refused.
- **Device control.** Turn on Line In, rename devices, switch the default output. Seven themes, tray mode, global shortcuts, backup.

| Mixer | Expert EQ |
| --- | --- |
| ![Mixer](docs/img/mixer-simple.webp) | ![Expert EQ](docs/img/eq-expert.webp) |
| **Microphone** | **Danger zone** |
| ![Microphone](docs/img/mic-expert.webp) | ![Danger zone](docs/img/danger-zone.webp) |
| **Mixer, Expert view** | **Settings** |
| ![Mixer, Expert view](docs/img/mixer-expert.webp) | ![Settings](docs/img/themes.webp) |

## Install

1. Run `Passband-Setup.exe` from the [latest release](https://github.com/M4TDOA/Passband/releases/latest). It is not code-signed, so SmartScreen may warn you.
2. Setup also gets [Equalizer APO](https://sourceforge.net/projects/equalizerapo/), the free engine that processes the sound. It downloads the official installer, checks its SHA-256 and runs it. If you already have it, it is left alone.
3. In the window that opens, tick the outputs you want to EQ. Microphones are in the **Capture devices** tab. Restart if it asks.

For a PC without internet, put the official `EqualizerAPO-x64-1.4.2.exe` next to the portable `Passband.exe`.

> **Early release.** The microphone, mixer and device features are new and have had little testing on real PCs. Please [open an issue](https://github.com/M4TDOA/Passband/issues) with a screenshot if something is wrong.

> **Hearing safety.** Danger zone can damage your hearing and your speakers. Start with the volume low and headphones off your ears.

## Good to know

- Noise removal adds about 31 ms of delay and works best at 48 kHz. The built-in voice chain is mono.
- Sound sent to a second output plays about 50 ms late. An app you send elsewhere keeps playing on its own output too.
- Passband cannot add virtual devices for other apps to pick, and Equalizer APO does not run VST3.
- Capturing a single app needs Windows 10 version 2004 or newer. Routing needs Passband running, in the window or the tray.
- `Ctrl+Shift+F9` turns all EQ off from anywhere. If Passband is killed while Danger zone is armed, the boost stays until you open it again.

## What it changes on your PC

- Adds one `Include: passband.txt` line to Equalizer APO's `config.txt`, after copying the original to `config.before-passband.txt`.
- Keeps the mic plugin and its live audio buffers in the `passband` folder beside that file.
- Stores settings in `%APPDATA%\ca.m4tdoa.passband\settings.json`. Mic recordings for tuning stay in memory and are never saved or sent.

## How it is built

| Folder | What is in it |
| --- | --- |
| `src/` | Rust: the window (Tauri), Windows audio, device control, mic tuning |
| `ui/` | The interface, in plain JavaScript. `engine.js`, `mic.js` and `route.js` hold the logic and run under Node |
| `mic/` | C: the mic plugin and the mixer core, with RNNoise |
| `installer/` | NSIS setup |
| `docs/` | The website |

On Ubuntu, with Rust, `mingw-w64`, `nsis`, `libwebkit2gtk-4.1-dev` and `libxdo-dev`:

```sh
rustup target add x86_64-pc-windows-gnu
sh mic/build.sh
cargo build --release --bin passband --target x86_64-pc-windows-gnu
sh installer/package.sh
```

Tests: `node test.mjs`, `cargo test --bin passband`, `python3 mic/test.py` (needs NumPy and `alsa-utils` for its speech samples).
To bundle Equalizer APO in the setup, put its installer in `engine/` first. It is GPL-2.0, so publish its source beside any build that contains it.

## Credits

Made by [M4TDOA](https://github.com/M4TDOA), under the [MIT licence](LICENSE). Equalizer APO is by Jonas Thedering (GPL-2.0, a separate program).
Uses [Tauri](https://tauri.app), [RNNoise](https://github.com/xiph/rnnoise) (BSD) and the Archivo typeface (OFL). Details are in [Licenses.txt](Licenses.txt).
