// Settings saved on this phone (localStorage). The API keys are NOT here:
// they live in Cloudflare. The phone only keeps the app password.

const KEY = 'gymsync.settings';

export const DEFAULTS = {
  password: '',
  intervalSec: 25, // how often to listen again while a song plays
  clipSec: 9, // length of each recording
  mode: 'auto', // 'auto' | 'interval' | 'songend'
  syncAdjustMs: 0, // fine-tune from the nudge buttons
  leadMs: 500, // head start to cover the delay before Spotify actually starts playing
  deviceId: '', // preferred Spotify device ('' = automatic)
  micId: '', // preferred microphone ('' = automatic, prefers the iPhone mic)
  ownClientId: '', // Client ID of the person's own Spotify app ('' = the owner's app, for invited people)
};

const clamp = (v, lo, hi, d) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};

export function sanitize(s) {
  const out = { ...DEFAULTS, ...(s || {}) };
  out.password = String(out.password || '');
  out.intervalSec = clamp(out.intervalSec, 10, 120, DEFAULTS.intervalSec);
  out.clipSec = clamp(out.clipSec, 3, 15, DEFAULTS.clipSec);
  out.mode = ['auto', 'interval', 'songend'].includes(out.mode) ? out.mode : DEFAULTS.mode;
  out.syncAdjustMs = clamp(out.syncAdjustMs, -5000, 5000, 0);
  out.leadMs = clamp(out.leadMs, 0, 3000, DEFAULTS.leadMs);
  out.deviceId = String(out.deviceId || '');
  out.micId = String(out.micId || '');
  out.ownClientId = String(out.ownClientId || '').trim();
  return out;
}

export function loadSettings() {
  try {
    return sanitize(JSON.parse(localStorage.getItem(KEY) || '{}'));
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveSettings(s) {
  const clean = sanitize(s);
  localStorage.setItem(KEY, JSON.stringify(clean));
  return clean;
}
