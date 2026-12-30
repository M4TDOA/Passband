// Runs inside the pages of sites that were switched on, before their own code.
// Browsers filter microphones for speech, which damages music. This asks for the untouched signal instead.
(() => {
  const want = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 } };
  const raw = a => { const c = a === true ? {} : { ...a }; delete c.advanced; return { ...c, ...want }; };
  if (window.MediaDevices) {
    const get = MediaDevices.prototype.getUserMedia;
    MediaDevices.prototype.getUserMedia = function getUserMedia(c) { return get.call(this, c && c.audio ? { ...c, audio: raw(c.audio) } : c); };
  }
  if (Navigator.prototype.webkitGetUserMedia) {
    const old = Navigator.prototype.webkitGetUserMedia;
    Navigator.prototype.webkitGetUserMedia = function (c, ok, no) { return old.call(this, c && c.audio ? { ...c, audio: raw(c.audio) } : c, ok, no); };
  }
  if (window.MediaStreamTrack) {
    // Sites can switch the filters back on later.
    const apply = MediaStreamTrack.prototype.applyConstraints;
    MediaStreamTrack.prototype.applyConstraints = function applyConstraints(c) { return apply.call(this, this.kind === 'audio' && c ? raw(c) : c); };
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
