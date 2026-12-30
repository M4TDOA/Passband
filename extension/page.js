// Runs inside the pages of sites that were switched on, before their own code.
// Browsers filter microphones for speech, which damages music. This asks for the untouched signal instead.
(() => {
  const want = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 } };
  const raw = a => { const c = a === true ? {} : { ...a }; delete c.advanced; return { ...c, ...want }; };
  if (window.MediaDevices) {
    const get = MediaDevices.prototype.getUserMedia;
    MediaDevices.prototype.getUserMedia = function getUserMedia(c) { return get.call(this, c && c.audio ? { ...c, audio: raw(c.audio) } : c); };
  }
  // The older forms, still offered by Chromium browsers and Firefox.
  for (const name of ['webkitGetUserMedia', 'mozGetUserMedia']) {
    const old = Navigator.prototype[name];
    if (old) Navigator.prototype[name] = function (c, ok, no) { return old.call(this, c && c.audio ? { ...c, audio: raw(c.audio) } : c, ok, no); };
  }
  if (window.MediaStreamTrack) {
    // Sites can switch the filters back on later.
    const apply = MediaStreamTrack.prototype.applyConstraints;
    MediaStreamTrack.prototype.applyConstraints = function applyConstraints(c) { return apply.call(this, this.kind === 'audio' && c ? raw(c) : c); };
  }
  if (window.Worker) {
    // Some sites encode voice messages themselves with a version of opus-recorder, set to a speech codec at a very low
    // bitrate. The settings travel in one message to the encoder: ask for music at a usable bitrate instead.
    // The library calls it encoderBitRate. Instagram's version calls it bitRate, with 16 kbit/s at 16 kHz.
    const plain = v => v && typeof v === 'object' && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
    const better = (v, deep = 0) => {
      if (!plain(v) || deep > 3) return v;
      if ('encoderBitRate' in v || 'encoderApplication' in v || 'encoderSampleRate' in v) {
        const out = { ...v, encoderApplication: 2049, encoderSampleRate: 48000 };
        const rate = 'bitRate' in v ? 'bitRate' : 'encoderBitRate'; out[rate] = Math.max(+v[rate] || 0, 128000);
        return out;
      }
      let out = v;
      for (const k of Object.keys(v)) { const n = better(v[k], deep + 1); if (n !== v[k]) { if (out === v) out = { ...v }; out[k] = n; } }
      return out;
    };
    // The encoder runs either in a worker or on the audio thread, which is reached through a port.
    for (const it of [window.Worker, window.MessagePort]) {
      const post = it.prototype.postMessage;
      it.prototype.postMessage = function postMessage(m, ...rest) { return post.call(this, better(m), ...rest); };
    }
  }
  if (window.MediaRecorder) {
    // Voice messages are often recorded at a speech bitrate. Video recordings keep the site's own settings.
    window.MediaRecorder = new Proxy(window.MediaRecorder, {
      construct(target, [stream, options], self) {
        const o = { ...options };
        if (stream && stream.getAudioTracks?.().length && !stream.getVideoTracks().length) { delete o.bitsPerSecond; o.audioBitsPerSecond = Math.max(o.audioBitsPerSecond || 0, 256000); }
        return Reflect.construct(target, [stream, o], self);
      },
    });
  }
})();
