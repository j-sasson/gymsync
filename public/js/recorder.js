// Records a short clip from the microphone and returns it as a WAV file.
//
// The mic is opened for each clip and fully released afterwards. On iPhone,
// Safari pauses other apps' audio (Spotify) while the mic is open, so holding it
// open between checks would keep Spotify silent.

import { downsample, normalize, encodeWav, peakOf, TARGET_RATE } from './wav.js';

export class RecorderError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'RecorderError';
    this.code = code;
  }
}

let ctx = null;
const workletLoaded = new WeakSet();
let autoMicId = null;
let autoMicChecked = false;

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
}

async function runningContext() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) throw new RecorderError('This browser cannot process audio.', 'unsupported');
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!ctx || ctx.state === 'closed') ctx = new AC();
    if (ctx.state !== 'running') {
      try {
        await withTimeout(ctx.resume(), 2000);
      } catch {
        /* checked below */
      }
    }
    if (ctx.state === 'running') return ctx;
    try {
      ctx.close();
    } catch {
      /* ignore */
    }
    ctx = null;
  }
  throw new RecorderError('Safari paused audio processing. Tap Start again.', 'needs_tap');
}

// Call this from a button tap. Safari only lets audio processing start after a
// tap; once started, it can be resumed later without one. (recordClip suspends
// it again when its clip is done.)
export async function unlockAudio() {
  try {
    await runningContext();
  } catch {
    /* recordClip will report problems */
  }
}

export async function listMics() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter((d) => d.kind === 'audioinput').map((d) => ({ id: d.deviceId, label: d.label || 'Microphone' }));
}

// With AirPods connected iOS uses the AirPods mic by default, which is tuned for
// voices. The iPhone's own mic hears the gym speakers better, so prefer it.
async function pickAutoMic() {
  if (autoMicChecked) return autoMicId;
  try {
    const mics = await listMics();
    if (mics.some((m) => m.label && m.label !== 'Microphone')) {
      autoMicChecked = true; // labels are only visible after permission was given
      const builtIn = mics.find((m) => /iphone|built-?in|internal/i.test(m.label));
      if (builtIn && mics.length > 1) autoMicId = builtIn.id;
    }
  } catch {
    /* use the default mic */
  }
  return autoMicId;
}

function constraints(micId) {
  const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 };
  if (micId) audio.deviceId = { exact: micId };
  return { audio, video: false };
}

async function openMic(micId) {
  try {
    return await navigator.mediaDevices.getUserMedia(constraints(micId));
  } catch (e) {
    if (micId && (e.name === 'OverconstrainedError' || e.name === 'NotFoundError')) {
      autoMicId = null;
      return openMic('');
    }
    if (e.name === 'NotAllowedError' || e.name === 'SecurityError') {
      throw new RecorderError('Microphone access is blocked. In Safari tap the “aA” button → Website Settings → Microphone → Allow, then reload the page.', 'denied');
    }
    if (e.name === 'NotFoundError') throw new RecorderError('No microphone found.', 'no_mic');
    if (e.name === 'NotReadableError' || e.name === 'AbortError') throw new RecorderError('The microphone is busy (a phone call or another app is using it).', 'busy');
    throw new RecorderError(`Microphone error: ${e.message || e.name}`, 'mic_error');
  }
}

function stopStream(stream) {
  for (const t of stream.getTracks()) t.stop();
}

function rms(f32) {
  let s = 0;
  for (let i = 0; i < f32.length; i++) s += f32[i] * f32[i];
  return Math.sqrt(s / Math.max(1, f32.length));
}

/**
 * Record `seconds` of audio.
 * Resolves to { wav: ArrayBuffer, clipMs, startedAt, endedAt, peak, silent, interrupted, micLabel }
 * where endedAt is performance.now() at the moment the last sample arrived.
 */
export async function recordClip({ seconds = 9, micId = '', signal, onLevel, onProgress } = {}) {
  if (!window.isSecureContext) throw new RecorderError('The microphone only works on the https:// address of GymSync.', 'insecure');
  if (!navigator.mediaDevices?.getUserMedia) throw new RecorderError('This browser has no microphone support.', 'unsupported');
  if (signal?.aborted) throw new RecorderError('Recording stopped.', 'aborted');

  const stream = await openMic(micId || (await pickAutoMic()));
  const track = stream.getAudioTracks()[0];
  const micLabel = track?.label || '';
  let ac;
  try {
    ac = await runningContext();
  } catch (e) {
    stopStream(stream);
    throw e;
  }

  const rate = ac.sampleRate;
  const need = Math.round(seconds * rate);
  const source = ac.createMediaStreamSource(stream);
  const sink = ac.createGain();
  sink.gain.value = 0; // keeps the graph running without making any sound
  sink.connect(ac.destination);

  let node;
  let usingWorklet = false;
  try {
    if (!ac.audioWorklet) throw new Error('no worklet');
    if (!workletLoaded.has(ac)) {
      await ac.audioWorklet.addModule(new URL('./recorder-worklet.js', import.meta.url));
      workletLoaded.add(ac);
    }
    node = new AudioWorkletNode(ac, 'gymsync-recorder', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
    usingWorklet = true;
  } catch {
    node = ac.createScriptProcessor(4096, 1, 1); // older fallback
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    let startedAt = null;
    let lastLevelAt = 0;
    let interrupted = false;
    const timers = [];

    const onMute = () => {
      interrupted = true;
    };
    const onAbort = () => fail(new RecorderError('Recording stopped.', 'aborted'));

    const cleanup = () => {
      timers.forEach(clearTimeout);
      signal?.removeEventListener('abort', onAbort);
      track?.removeEventListener('mute', onMute);
      try {
        if (usingWorklet) node.port.onmessage = null;
        else node.onaudioprocess = null;
      } catch {
        /* ignore */
      }
      for (const n of [source, node, sink]) {
        try {
          n.disconnect();
        } catch {
          /* ignore */
        }
      }
      stopStream(stream); // release the mic so Spotify can play again
      ac.suspend().catch(() => {});
    };

    function fail(err) {
      if (done) return;
      done = true;
      cleanup();
      reject(err);
    }

    function finish(endedAt) {
      done = true;
      cleanup();
      const merged = new Float32Array(total);
      let off = 0;
      for (const c of chunks) {
        merged.set(c, off);
        off += c.length;
      }
      const peak = peakOf(merged);
      const wav = encodeWav(normalize(downsample(merged, rate, TARGET_RATE)), TARGET_RATE);
      resolve({ wav, clipMs: (total / rate) * 1000, startedAt, endedAt, sampleRate: rate, peak, silent: peak < 0.002, interrupted, micLabel });
    }

    function onData(f32) {
      if (done) return;
      const now = performance.now();
      if (startedAt === null) startedAt = now - (f32.length / rate) * 1000;
      chunks.push(f32);
      total += f32.length;
      if (onLevel && now - lastLevelAt > 80) {
        lastLevelAt = now;
        onLevel(rms(f32));
      }
      onProgress?.(Math.min(1, total / need));
      if (total >= need) finish(now);
    }

    signal?.addEventListener('abort', onAbort);
    track?.addEventListener('mute', onMute);
    if (usingWorklet) node.port.onmessage = (e) => onData(e.data);
    else node.onaudioprocess = (e) => onData(new Float32Array(e.inputBuffer.getChannelData(0)));
    source.connect(node);
    node.connect(sink);

    timers.push(
      setTimeout(() => {
        if (total === 0) fail(new RecorderError('The microphone sent no audio. Try again; if it keeps happening, reload the page.', 'no_audio'));
      }, 4000),
    );
    timers.push(setTimeout(() => fail(new RecorderError('Recording took too long.', 'timeout')), seconds * 1000 + 6000));
  });
}
