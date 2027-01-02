<p align="center"><img src="docs/img/icon.png" width="96" alt=""></p>
<h1 align="center">Passband</h1>
<p align="center">An open-source equalizer, microphone processor and audio mixer for Windows 10 and 11.</p>
<p align="center"><a href="https://github.com/M4TDOA/Passband/releases/latest"><b>Download</b></a> &nbsp; <a href="https://m4tdoa.github.io/Passband/"><b>Website</b></a></p>

![Simple mode](docs/img/eq-simple.webp)

## Features

- **Per-device EQ.** Each output device has its own settings, which remain active after Passband is closed.
- **Three modes.** Simple (presets and five tone controls), Expert (up to 40 parametric bands and AutoEq import) and Danger zone (up to +30 dB of gain).
- **Volume normalization.** Reduces the level difference between quiet and loud audio on output devices, on the microphone and on each routed source. Off by default.
- **Microphone processing.** Noise suppression, noise gate, EQ, de-esser and compressor, with automatic calibration, live monitoring and support for 64-bit VST3, CLAP and VST2 plugins.
- **Mixer and routing.** Per-application volume, groups of applications under one slider, and routing of any application to the microphone without a virtual audio cable. Feedback loops are blocked.
- **Scenes.** Save EQ, microphone, routing, volumes and default devices together. Switch with a click, a global shortcut, the notification area or a command, or automatically when an application starts.
- **Loudness meter.** Integrated, short-term and momentary LUFS (ITU-R BS.1770, EBU R 128) compared with streaming, podcast and broadcast targets.
- **MIDI controllers.** Knobs and pads for volumes, mutes and scenes.
- **Cleanpass browser extension.** Records clean audio in Firefox and Chromium-based browsers on the sites you choose, without the browser's voice filters and at a higher bitrate. Set it up in Settings > Browsers, or [download it separately](https://m4tdoa.github.io/Passband/#browser).
- **Device management.** Enable, rename, hide and set default devices.
- **Customization.** Ten themes, background operation, global shortcuts and settings backup.

| Mixer | Expert EQ |
| --- | --- |
| ![Mixer](docs/img/mixer-simple.webp) | ![Expert EQ](docs/img/eq-expert.webp) |
| **Microphone** | **Danger zone** |
| ![Microphone](docs/img/mic-expert.webp) | ![Danger zone](docs/img/danger-zone.webp) |
| **Scenes** | **Loudness** |
| ![Scenes](docs/img/scenes.webp) | ![Loudness](docs/img/loudness.webp) |
| **Mixer, Expert view** | **Settings** |
| ![Mixer, Expert view](docs/img/mixer-expert.webp) | ![Settings](docs/img/themes.webp) |

## Installation

1. Download and run `Passband-Setup.exe` from the [latest release](https://github.com/M4TDOA/Passband/releases/latest). Passband is not code-signed, so Windows SmartScreen may display a warning.
2. The installer also downloads [Equalizer APO](https://sourceforge.net/projects/equalizerapo/), the audio engine Passband requires, and verifies its SHA-256 checksum. An existing installation is not modified.
3. In Device Selector, select the output devices to process. Microphones are on the **Capture devices** tab. Restart the computer if prompted.

For offline installation, place the official `EqualizerAPO-x64-1.4.2.exe` in the same folder as the portable `Passband.exe`.

> **Early release.** Microphone, mixer, scene, MIDI and device features have had limited testing on physical hardware. Please report problems by [opening an issue](https://github.com/M4TDOA/Passband/issues).

> **Hearing safety.** Danger zone can cause permanent hearing loss and speaker damage. Lower the volume and remove headphones before use.

## Scenes from a Stream Deck or script

```
"C:\path\to\Passband.exe" --scene "Movie night"
```

The command switches the running Passband without opening its window, or starts Passband in the notification area first. **Copy command** in a scene's options gives you the line with the correct path. In Stream Deck, paste it into a **System: Open** action.

## Limitations

- Noise suppression adds about 31 ms of latency and requires a 48 kHz device for best results. Built-in microphone processing is mono.
- Audio routed to an additional output has a latency of about 50 ms. A routed application also continues to play on its original output.
- Volume normalization is available for mono and stereo output devices only. It reduces the dynamic range of music.
- Chromium browsers (Brave, Chrome, Edge) and apps built on them can open a microphone in raw mode, which bypasses effects and added audio. In Device Selector, select the microphone, turn on Troubleshooting options, clear Auto, and set the installation mode to LFX/GFX. Then restart the computer.
- Browsers also filter microphones for speech, which distorts music. The **Cleanpass extension** (Settings > Browsers) turns off echo cancellation, noise suppression and automatic gain on the sites you choose. It also raises the recording quality of sites that use the browser's recorder or a version of `opus-recorder`, such as Instagram voice messages. Websites may still compress recordings after upload.
- Scenes do not store Danger zone gain. Automatic switching starts when the application first opens an audio stream, which can be a moment after its window appears.
- The loudness meter shows sample peak, not true peak.
- Some MIDI controllers can be used by only one application at a time.
- Passband does not create virtual audio devices.
- Plugins are available for microphones only, and must be 64-bit effects. VST3 and CLAP plugins run through a bridge inside Equalizer APO. If one crashes or takes more than six seconds to start, audio passes through without it.
- Plugins that need an activation stored in your user profile may not start inside Windows audio, which runs under its own account.
- Capturing a single application requires Windows 10 version 2004 or later. Routing requires Passband to be running.
- If Passband is terminated while Danger zone is armed, the gain remains active until Passband is reopened. `Ctrl+Shift+F9` disables all EQ while Passband is running.

## System changes and privacy

- Adds one `Include: passband.txt` line to the Equalizer APO `config.txt`. The original is saved as `config.before-passband.txt`.
- Stores the audio plugin and its working buffers in the `passband` folder in the same location.
- Stores settings in `%APPDATA%\ca.m4tdoa.passband\settings.json`.
- Saves the browser extension in `Documents\Passband\Browser extension` when you set it up. The extension has no access to a site until you turn it on there, and it sends nothing.
- Calibration recordings are kept in memory only. Passband does not collect or transmit any data.

## Building from source

| Folder | Contents |
| --- | --- |
| `src/` | Rust: application window (Tauri), Windows audio, device control, calibration |
| `ui/` | User interface (JavaScript). `engine.js`, `mic.js`, `route.js` and `setup.js` contain the logic and also run under Node |
| `extension/` | Browser extension for unfiltered microphone recording. `docs/cleanpass-extension.zip` is a copy for the website: run `python3 extension.py` after a change |
| `mic/` | C: audio plugin and mixer core, with RNNoise |
| `installer/` | NSIS installer |
| `docs/` | Website |

On Ubuntu, with Rust, `mingw-w64`, `nsis`, `libwebkit2gtk-4.1-dev` and `libxdo-dev`:

```sh
rustup target add x86_64-pc-windows-gnu
sh mic/build.sh
cargo build --release --bin passband --target x86_64-pc-windows-gnu
sh installer/package.sh
```

Tests: `sh mic/test/build.sh` and `mic/out/t/run.ps1` (VST3 and CLAP, on Windows), `node test.mjs`, `cargo test --bin passband`, `python3 mic/test.py` (needs NumPy and `alsa-utils` for its speech samples).
To bundle Equalizer APO with the installer, place its setup file in `engine/` before packaging. Equalizer APO is licensed under GPL-2.0, so its source code must be made available with any build that includes it.

## Credits

Developed by [M4TDOA](https://github.com/M4TDOA) with [Claude](https://github.com/claude), an AI assistant by Anthropic, and released under the [MIT license](LICENSE). Equalizer APO is by Jonas Thedering (GPL-2.0, a separate program).
Uses [Tauri](https://tauri.app), [RNNoise](https://github.com/xiph/rnnoise) (BSD) and the Archivo typeface (OFL). See [Licenses.txt](Licenses.txt) for details.
