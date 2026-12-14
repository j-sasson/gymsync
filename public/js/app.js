// GymSync main screen + the sync engine.
//
// Loop: record a clip → identify it on the server → find it on Spotify →
// start Spotify at (position in the clip) + (time passed since the clip ended).
// Then keep listening; only switch when the gym's song changes.

import * as spotify from './spotify.js';
import { recordClip, unlockAudio, listMics, RecorderError } from './recorder.js';
import { sameSong, coreTitle, gymPositionAt, playTarget, msUntilSongEnd, nextCheckDelay, fmtTime, fmtSigned } from './sync.js';
import { loadSettings, saveSettings } from './settings.js';

const $ = (id) => document.getElementById(id);

const DRIFT_LIMIT_MS = 2500; // re-sync when Spotify is further off than this
const NUDGE_MS = 250;
const QUICK_RETRY_MS = 3000; // gap between listens while nothing is recognised yet
const QUICK_RETRIES = 3;
const NO_DEVICE_MSG =
  'Spotify on this iPhone didn’t respond. Open the Spotify app, play any song for a second, then come back to Safari. GymSync carries on by itself.';
// Spotify sometimes needs a moment after the mic is released before it accepts a play command.
// On iPhone Safari may hold on to the audio for a while after the mic closes, so keep trying ~18 s.
const PLAY_RETRY_WAITS_MS = [700, 1500, 3000, 5000, 8000];
// On iPhone, Safari stops Spotify whenever a web page uses the microphone, and a Spotify
// stopped that way refuses to restart from the background. So on iPhone GymSync pauses
// Spotify itself before each listen, restarts it in sync afterwards, and only listens
// when a song should be ending: Spotify plays each song through without a break.
const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let settings = loadSettings();
let serverConfig = { spotifyClientId: null, passwordConfigured: false };

class AppError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'AppError';
    this.code = code;
  }
}

// ============================================================ UI helpers

function log(message, level = 'info') {
  const li = document.createElement('li');
  li.className = level;
  const t = document.createElement('span');
  t.className = 't';
  t.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  li.append(t, document.createTextNode(message));
  const ol = $('log');
  ol.prepend(li);
  while (ol.children.length > 80) ol.lastChild.remove();
  (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)('[GymSync]', message);
}

let bannerTag = null;
function showBanner(text, { actions = [], level = 'error', tag = null } = {}) {
  bannerTag = tag;
  const b = $('banner');
  b.className = `banner ${level === 'error' ? '' : level}`.trim();
  $('bannerText').textContent = text;
  const box = $('bannerActions');
  box.replaceChildren();
  for (const a of actions) {
    const el = a.href ? document.createElement('a') : document.createElement('button');
    el.textContent = a.label;
    if (a.href) el.href = a.href;
    else {
      el.type = 'button';
      el.addEventListener('click', a.onClick);
    }
    box.append(el);
  }
  b.hidden = false;
}
function hideBanner(tag) {
  if (tag && bannerTag !== tag) return;
  $('banner').hidden = true;
  bannerTag = null;
}

function setState(kind, text, extra = '') {
  $('stateDot').className = `dot ${kind}`;
  $('stateText').textContent = text;
  $('stateExtra').textContent = extra;
}

function setMeter(el, level) {
  // level is RMS (0..1); music at the gym is usually 0.02–0.3
  const pct = Math.min(100, Math.round(Math.sqrt(level) * 180));
  el.style.width = `${pct}%`;
}

function result(id, lines) {
  const box = $(id);
  box.replaceChildren();
  for (const [cls, text] of lines) {
    const div = document.createElement('div');
    if (cls) div.className = cls;
    div.textContent = text;
    box.append(div);
  }
}

// ============================================================ server

async function loadConfig() {
  try {
    const r = await fetch('/api/config', { cache: 'no-store' });
    if (r.ok) serverConfig = await r.json();
  } catch {
    /* shown in Setup (owner box) */
  }
  applyClientId();
  spotify.setMarket(spotify.guessMarket({ serverCountry: serverConfig.country, languages: navigator.languages || [navigator.language] }));
}

// What the GymSync server needs to let this phone in: the GymSync login from connecting
// Spotify, and/or the owner's app password.
function authHeaders() {
  const h = {};
  if (settings.password) h['x-gymsync-password'] = settings.password;
  const session = spotify.getSession();
  if (session) h['x-gymsync-session'] = session;
  return h;
}
function hasAccess() {
  return Boolean(settings.password || spotify.getSession());
}

// Log in with the person's own Spotify app when they set one, else with the owner's.
function applyClientId() {
  spotify.setClientId(settings.ownClientId || serverConfig.spotifyClientId);
}

async function identifyClip(clip, outerSignal) {
  const ac = new AbortController();
  const onOuterAbort = () => ac.abort();
  outerSignal?.addEventListener('abort', onOuterAbort);
  const timer = setTimeout(() => ac.abort(), 25000);
  let res;
  try {
    res = await fetch('/api/identify', {
      method: 'POST',
      headers: { 'content-type': 'audio/wav', ...authHeaders(), 'x-clip-ms': String(Math.round(clip.clipMs)) },
      body: clip.wav,
      signal: ac.signal,
    });
  } catch {
    if (outerSignal?.aborted) throw new RecorderError('Stopped.', 'aborted');
    throw new AppError(ac.signal.aborted ? 'Song recognition took too long (slow internet?).' : 'Could not reach the GymSync server (no internet?).', 'network');
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
  const data = await res.json().catch(() => null);
  if (res.status === 401) throw new AppError(data?.error || 'No access to GymSync. Open Setup and connect Spotify.', 'auth');
  if (res.status === 429) throw new AppError(data?.error || 'GymSync’s daily limit is reached. It works again tomorrow.', 'limit');
  if (!res.ok || !data) throw new AppError(data?.error || `GymSync server error (HTTP ${res.status}).`, data?.code === 'no_password_configured' ? 'auth' : 'server');
  return data;
}

// ============================================================ wake lock

const wake = { sentinel: null };

async function acquireWakeLock() {
  if (!('wakeLock' in navigator)) {
    renderWake('This browser can’t keep the screen on. Set iPhone Settings → Display & Brightness → Auto-Lock → Never while you train.');
    return false;
  }
  if (wake.sentinel && !wake.sentinel.released) return true;
  try {
    wake.sentinel = await navigator.wakeLock.request('screen');
    wake.sentinel.addEventListener('release', () => renderWake());
    renderWake();
    return true;
  } catch (e) {
    renderWake(`Couldn’t keep the screen on (${e.message}). Low Power Mode can block this; turn it off or set Auto-Lock to Never.`);
    return false;
  }
}

async function releaseWakeLock() {
  try {
    await wake.sentinel?.release();
  } catch {
    /* ignore */
  }
  wake.sentinel = null;
  renderWake();
}

function renderWake(problem) {
  const on = wake.sentinel && !wake.sentinel.released;
  $('wakeLine').textContent = problem || (engine.running ? (on ? 'Screen stays awake while GymSync runs. Keep Safari open.' : 'The screen may lock. Keep Safari open in front.') : '');
}

// ============================================================ engine state

const engine = {
  running: false,
  busy: false,
  timer: null,
  ticker: null,
  abort: null,
  current: null, // { rec, anchor, track, method, playing, notFound, tooLate }
  deviceId: null,
  deviceName: '',
  micPausesSpotify: false,
  lastCheckStart: 0,
  nextCheckAt: 0,
  misses: 0,
  errorsInRow: 0,
  trackCache: new Map(),
};

function pausesForListening() {
  return IS_IOS || engine.micPausesSpotify;
}

function effectiveMode() {
  if (settings.mode !== 'auto') return settings.mode;
  return pausesForListening() ? 'songend' : 'interval';
}

function songDuration(cur) {
  return cur?.track?.duration_ms || cur?.rec?.durationMs || null;
}

// ============================================================ rendering

function renderNow() {
  const cur = engine.current;
  const img = $('cover');
  if (!cur) {
    $('nowLabel').textContent = engine.running ? 'Listening for the gym’s music' : 'Ready';
    $('nowTitle').textContent = engine.running ? 'Listening…' : 'Tap Start when the music is playing';
    $('nowArtist').textContent = engine.running ? 'Hold on, this takes about 10 seconds.' : 'GymSync listens, finds the song and starts it in your Spotify at the same second.';
    img.hidden = true;
    $('coverPh').hidden = false;
    $('syncLine').textContent = '';
    $('nowBar').style.width = '0';
    $('nowPos').textContent = '';
    $('nowDur').textContent = '';
    $('nudge').hidden = true;
    return;
  }
  $('nowLabel').textContent = 'The gym is playing';
  $('nowTitle').textContent = cur.track?.name || cur.rec.title;
  $('nowArtist').textContent = cur.track ? cur.track.artists.map((a) => a.name).join(', ') : cur.rec.artists.join(', ');
  const art = cur.track?.album?.images?.[1]?.url || cur.track?.album?.images?.[0]?.url;
  if (art) {
    if (img.src !== art) img.src = art;
    img.hidden = false;
    $('coverPh').hidden = true;
  } else {
    img.hidden = true;
    $('coverPh').hidden = false;
  }
  const line = $('syncLine');
  if (cur.playing) {
    line.className = cur.versionWarning ? 'sync warn' : 'sync ok';
    line.textContent = cur.versionWarning ? 'Playing in Spotify. Different version, may drift.' : `In sync on ${engine.deviceName || 'Spotify'}`;
  } else if (cur.notFound) {
    line.className = 'sync bad';
    line.textContent = 'Not on Spotify (or not in your country)';
  } else if (cur.tooLate) {
    line.className = 'sync warn';
    line.textContent = 'Song almost over. Waiting for the next one';
  } else if (cur.track) {
    line.className = 'sync warn';
    line.textContent = 'Waiting for Spotify…';
  } else {
    line.className = 'sync';
    line.textContent = 'Finding it on Spotify…';
  }
  $('nudge').hidden = !cur.playing;
  $('adjustValue').textContent = fmtSigned(settings.syncAdjustMs);
  tick();
}

function tick() {
  const now = performance.now();
  const cur = engine.current;
  if (cur) {
    const dur = songDuration(cur);
    const pos = gymPositionAt(cur.anchor, now);
    $('nowPos').textContent = fmtTime(Math.min(pos, dur || pos));
    $('nowDur').textContent = dur ? fmtTime(dur) : '';
    $('nowBar').style.width = dur ? `${Math.max(0, Math.min(100, (pos / dur) * 100))}%` : '0';
  }
  if (engine.running && !engine.busy && engine.nextCheckAt) {
    const secs = Math.max(0, Math.ceil((engine.nextCheckAt - now) / 1000));
    $('stateExtra').textContent = `next listen in ${secs} s`;
  }
}

function renderButtons() {
  $('startBtn').hidden = engine.running;
  $('stopBtn').hidden = !engine.running;
}

// ============================================================ start / stop

function start() {
  hideBanner();
  if (!window.isSecureContext) {
    showBanner('Open GymSync from its https:// address, or the microphone won’t work.');
    return;
  }
  if (!spotify.isLoggedIn()) {
    showBanner('Connect Spotify first (Setup → step 1).', { actions: [{ label: 'Open Setup', onClick: openSetup }], level: 'warn' });
    return;
  }
  if (!hasAccess()) {
    showBanner('Connect Spotify again to get access (Setup → step 1: Disconnect, then Connect).', { actions: [{ label: 'Open Setup', onClick: openSetup }], level: 'warn' });
    return;
  }
  // These two must start inside the tap: Safari only allows them from a user gesture.
  unlockAudio();
  acquireWakeLock();

  Object.assign(engine, { running: true, current: null, deviceId: null, micPausesSpotify: false, misses: 0, errorsInRow: 0, nextCheckAt: 0 });
  renderButtons();
  renderNow();
  log(`Started (listening ${settings.clipSec} s, ${settings.mode === 'auto' ? 'automatic timing' : settings.mode === 'interval' ? `every ${settings.intervalSec} s` : 'when songs end'})`);
  if (IS_IOS) log('iPhone: Spotify plays each song through. GymSync pauses it for a few seconds to listen when a song should be ending.');
  engine.ticker = setInterval(tick, 250);
  runCheck();
}

function stop(reason = 'Stopped. Spotify keeps playing; pause it from Control Center if you like.') {
  engine.running = false;
  clearTimeout(engine.timer);
  clearInterval(engine.ticker);
  engine.abort?.abort();
  engine.nextCheckAt = 0;
  releaseWakeLock();
  renderButtons();
  setState('', 'Stopped');
  setMeter($('meterFill'), 0);
  if (!engine.current) renderNow();
  $('nudge').hidden = true;
  log(reason);
}

// ============================================================ the loop

async function runCheck() {
  if (!engine.running || engine.busy) return;
  engine.busy = true;
  clearTimeout(engine.timer);
  engine.nextCheckAt = 0;
  engine.lastCheckStart = performance.now();
  const ac = new AbortController();
  engine.abort = ac;
  const cur = engine.current;
  const pausing = pausesForListening();
  const expectPlaying = Boolean(cur?.playing) && !pausing;
  let hold = false;

  try {
    if (pausing) await pauseSpotifyForListening();
    if (!engine.running) return;
    setState('listen', 'Listening…', `0 / ${settings.clipSec} s`);
    const clip = await recordClip({
      seconds: settings.clipSec,
      micId: settings.micId,
      signal: ac.signal,
      onLevel: (lvl) => setMeter($('meterFill'), lvl),
      onProgress: (p) => {
        $('stateExtra').textContent = `${Math.min(settings.clipSec, Math.floor(p * settings.clipSec))} / ${settings.clipSec} s`;
      },
    });
    setMeter($('meterFill'), 0);
    if (!engine.running) return;
    if (clip.silent) log('The microphone heard (almost) nothing. Is the phone in a pocket or the mic covered?', 'warn');

    setState('work', 'Identifying…');
    // While the server works, ask Spotify what it is doing (did the mic pause it?).
    const statePromise = expectPlaying ? spotify.getPlayer().catch(() => undefined) : Promise.resolve(undefined);
    const rec = await identifyClip(clip, ac.signal);
    const state = await statePromise;
    if (!engine.running) return;
    engine.errorsInRow = 0;
    if (bannerTag === 'trouble') hideBanner('trouble');
    if (expectPlaying) noticeMicPause(state);

    if (rec.matched) {
      engine.misses = 0;
      await onMatch(rec, clip, state);
    } else {
      engine.misses++;
      log(rec.reason === 'bad_audio' ? 'Clip too quiet to recognise.' : 'No song recognised (talking, silence or a song change?).');
      if (engine.current?.track) await ensureSpotifyInSync(engine.current, state, false);
    }
  } catch (e) {
    hold = handleError(e) === 'hold';
  } finally {
    engine.busy = false;
    engine.abort = null;
    setMeter($('meterFill'), 0);
    if (engine.running && !hold && document.visibilityState === 'visible') scheduleNext();
  }
}

function scheduleNext(overrideMs) {
  clearTimeout(engine.timer);
  if (!engine.running) return;
  const now = performance.now();
  const cur = engine.current;
  let delay;
  if (overrideMs !== undefined) delay = overrideMs;
  else if (!cur && engine.misses > 0 && engine.misses <= QUICK_RETRIES) delay = QUICK_RETRY_MS;
  else {
    const remaining = cur ? msUntilSongEnd(cur.anchor, now, songDuration(cur)) : null;
    if (cur && remaining !== null && remaining <= 0 && (cur.pastEndChecks || 0) < QUICK_RETRIES) {
      // The song should be over but the gym was still on it: the change is close, check again soon.
      cur.pastEndChecks = (cur.pastEndChecks || 0) + 1;
      delay = QUICK_RETRY_MS;
    } else {
      delay = nextCheckDelay({
        mode: effectiveMode(),
        intervalMs: settings.intervalSec * 1000,
        msSinceLastStart: now - engine.lastCheckStart,
        songRemainingMs: remaining,
        // When listening means pausing Spotify, listen right after the song ends.
        endPadMs: pausesForListening() ? 1000 : 4000,
      });
    }
  }
  engine.nextCheckAt = now + delay;
  engine.timer = setTimeout(runCheck, delay);
  const playing = cur?.playing;
  setState(playing ? 'ok' : 'wait', playing ? 'In sync' : cur ? 'Waiting' : 'Waiting to listen again');
  tick();
}

function noticeMicPause(state) {
  const cur = engine.current;
  const d = state?.data;
  if (!cur?.track || !d?.item || !isOurTrack(d.item, cur.track) || d.is_playing !== false) return;
  cur.playing = false;
  if (!engine.micPausesSpotify) {
    engine.micPausesSpotify = true;
    log(
      settings.mode === 'auto'
        ? 'Your iPhone paused Spotify while the mic listened. GymSync restarts it at the right spot, and from now on only listens when a song should be ending.'
        : 'Your iPhone paused Spotify while the mic listened. GymSync restarts it at the right spot after each listen.',
      'warn',
    );
  }
}

function isOurTrack(item, track) {
  if (!item || !track) return false;
  return (
    item.uri === track.uri ||
    item.id === track.id ||
    item.linked_from?.id === track.id ||
    track.linked_from?.id === item.id ||
    (coreTitle(item.name) && coreTitle(item.name) === coreTitle(track.name))
  );
}

async function onMatch(rec, clip, state) {
  const now = performance.now();
  const anchor = { positionMs: rec.positionAtClipEndMs, atMs: clip.endedAt };
  const cur = engine.current;
  const where = fmtTime(gymPositionAt(anchor, now));

  if (cur && sameSong(cur.rec, rec)) {
    const jump = Math.abs(gymPositionAt(anchor, now) - gymPositionAt(cur.anchor, now));
    cur.anchor = anchor; // fresh measurement
    log(`Still “${cur.rec.title}” (${where})${jump > 3000 ? `, the gym jumped ${Math.round(jump / 1000)} s` : ''}`);
    if (cur.track) await ensureSpotifyInSync(cur, state, jump > 3000);
    else if (!cur.notFound) await resolveAndPlay(cur); // last lookup failed (e.g. no internet): try again
    renderNow();
    return;
  }

  // The gym's song changed (or this is the first one).
  const next = { rec, anchor, track: null, method: null, playing: false, notFound: false, tooLate: false, versionWarning: false };
  engine.current = next;
  log(`Gym: “${rec.title}” by ${rec.artists.join(', ') || 'unknown'}, at ${where}${rec.positionSource === 'timecode' ? ' (±1 s)' : ''}`, 'ok');
  await resolveAndPlay(next);
}

async function resolveAndPlay(cur) {
  const rec = cur.rec;
  setState('work', 'Finding it on Spotify…');
  renderNow();
  const found = await findTrackCached(rec);
  if (engine.current !== cur || !engine.running) return;
  if (!found) {
    cur.notFound = true;
    log(`Couldn’t find “${rec.title}” on Spotify.`, 'warn');
    renderNow();
    return;
  }
  cur.track = found.track;
  cur.method = found.method;
  if (rec.durationMs && Math.abs(rec.durationMs - found.track.duration_ms) > 5000) {
    cur.versionWarning = true;
    log(`Spotify’s version is ${fmtTime(found.track.duration_ms)} long, the gym’s is ${fmtTime(rec.durationMs)}: it may drift.`, 'warn');
  }
  renderNow();
  await startPlayback(cur);
}

async function findTrackCached(rec) {
  const key = rec.acrid || rec.isrc || rec.spotifyId || `${coreTitle(rec.title)}|${(rec.artists[0] || '').toLowerCase()}`;
  if (engine.trackCache.has(key)) return engine.trackCache.get(key);
  const found = await spotify.findTrack(rec);
  if (found) engine.trackCache.set(key, found);
  return found;
}

// Pause Spotify ourselves before the mic opens (see IS_IOS), so iOS doesn't cut it off.
// Problems are ignored: if Spotify isn't playing or can't be reached, there's nothing to pause.
async function pauseSpotifyForListening() {
  const cur = engine.current;
  if (cur) cur.playing = false; // restarted in sync after the listen
  try {
    const before = await spotify.getPlayer();
    if (!before.data?.is_playing) return;
    setState('work', 'Pausing Spotify to listen…');
    await spotify.pause({ deviceId: before.data.device?.id || engine.deviceId || undefined });
    for (let i = 0; i < 4; i++) {
      await sleep(300); // wait until Spotify has really stopped before the mic opens
      if (!(await spotify.getPlayer()).data?.is_playing) return;
    }
  } catch (e) {
    if (e?.reason === 'NOT_LOGGED_IN') throw e;
  }
}

async function getDeviceId(fresh) {
  if (engine.deviceId && !fresh) return engine.deviceId;
  const device = spotify.chooseDevice(await spotify.getDevices(), settings.deviceId);
  if (!device) throw new AppError(NO_DEVICE_MSG, 'no_device');
  engine.deviceId = device.id;
  engine.deviceName = device.name;
  return device.id;
}

// Start (or restart) the current song in Spotify so it lines up with the gym.
async function startPlayback(cur) {
  const target = () =>
    playTarget({ anchor: cur.anchor, nowMs: performance.now(), syncAdjustMs: settings.syncAdjustMs, leadMs: settings.leadMs, durationMs: cur.track.duration_ms });
  if (target() === null) {
    if (!cur.tooLate) log(`“${cur.track.name}” is almost over. Waiting for the next song.`);
    cur.tooLate = true;
    cur.playing = false;
    renderNow();
    return false;
  }
  const problems = [];
  const firstTryAt = performance.now();
  const secsSinceFirst = () => ((performance.now() - firstTryAt) / 1000).toFixed(1);
  for (let attempt = 0; attempt <= PLAY_RETRY_WAITS_MS.length; attempt++) {
    if (attempt > 0) {
      await sleep(PLAY_RETRY_WAITS_MS[attempt - 1]);
      if (!engine.running || engine.current !== cur) return false;
    }
    let deviceId = null;
    try {
      deviceId = await getDeviceId(attempt > 0);
    } catch (e) {
      if (!(e instanceof AppError && e.code === 'no_device')) throw e;
      problems.push(`${secsSinceFirst()} s: no device listed`);
    }
    const pos = target(); // computed right before sending, so identification time and retries are included
    if (pos === null) return false;
    try {
      // With no device listed, still try: Spotify then uses whichever device was last active.
      await spotify.play({ deviceId: deviceId || undefined, uri: cur.track.uri, positionMs: pos });
      cur.playing = true;
      cur.tooLate = false;
      if (!deviceId) engine.deviceName = 'Spotify';
      hideBanner('device');
      log(`▶ Spotify: “${cur.track.name}” from ${fmtTime(pos)} (found by ${cur.method || 'search'})${attempt ? `, on try ${attempt + 1} (${secsSinceFirst()} s after the first)` : ''}`, 'ok');
      renderNow();
      setState('ok', 'In sync');
      await fixStartPosition(cur, deviceId, target);
      return true;
    } catch (e) {
      const deviceGone = e instanceof spotify.SpotifyError && (e.reason === 'NO_ACTIVE_DEVICE' || e.status === 404);
      if (!deviceGone) throw e;
      problems.push(`${secsSinceFirst()} s: play refused (${e.status}${e.detail ? ` ${e.detail}` : ''})`);
      engine.deviceId = null;
    }
  }
  log(`Spotify didn’t start after ${PLAY_RETRY_WAITS_MS.length + 1} tries: ${problems.join('; ')}.`, 'warn');
  try {
    const devices = await spotify.getDevices();
    log(`Spotify’s devices now: ${devices.length ? devices.map((d) => `${d.name} (${d.type}${d.is_active ? ', active' : ''}${d.is_restricted ? ', restricted' : ''})`).join(', ') : 'none'}.`, 'warn');
  } catch {
    /* only for the log */
  }
  throw new AppError(NO_DEVICE_MSG, 'no_device');
}

// Spotify sometimes ignores the start position when the phone's Spotify has to wake up, and
// plays from 0:00, possibly while still reporting the position it was asked for. So once
// Spotify really plays our song: on iPhone set the position once more anyway, elsewhere only
// if it reports being off by 1 s or more; then check again and correct up to twice.
async function fixStartPosition(cur, deviceId, target) {
  const stillCurrent = () => engine.running && engine.current === cur && cur.playing;
  const waitStart = performance.now();
  let state = null;
  for (let i = 0; i < 12 && !state; i++) {
    await sleep(500);
    if (!stillCurrent()) return;
    try {
      const s = await spotify.getPlayer();
      if (s.data?.is_playing && s.data.item && isOurTrack(s.data.item, cur.track)) state = s;
    } catch {
      return; // only a check
    }
  }
  if (!state) {
    log('Spotify didn’t report playing the song within 6 s, so its position couldn’t be checked.', 'warn');
    return;
  }
  const secsToStart = ((performance.now() - waitStart) / 1000).toFixed(1);
  let force = pausesForListening();
  for (let check = 0; check < 3; check++) {
    if (check > 0) {
      await sleep(1000);
      if (!stillCurrent()) return;
      try {
        state = await spotify.getPlayer();
      } catch {
        return;
      }
    }
    const d = state.data;
    if (!d?.is_playing || !d.item || !isOurTrack(d.item, cur.track)) return;
    const now = performance.now();
    const spotifyPos = d.progress_ms + (now - state.receivedAt);
    const expected = gymPositionAt(cur.anchor, now) + settings.syncAdjustMs;
    const off = Math.abs(spotifyPos - expected) >= 1000;
    if (!off && !force) return; // in sync
    const pos = target();
    if (pos === null) return;
    try {
      await spotify.seek({ deviceId: deviceId || undefined, positionMs: pos });
    } catch (e) {
      log(`Spotify is at ${fmtTime(spotifyPos)} instead of ${fmtTime(expected)}, and refused to move (${e.detail || e.message}).`, 'warn');
      return;
    }
    log(
      off
        ? `Spotify was at ${fmtTime(spotifyPos)} instead of ${fmtTime(expected)}. Moved it to the right spot.`
        : `Spotify playing after ${secsToStart} s, reports ${fmtTime(spotifyPos)}. Set it to ${fmtTime(pos)} once more to be sure.`,
      off ? 'warn' : 'info',
    );
    force = false;
  }
}

// Called on every listen of an unchanged song: fix Spotify if it was paused, switched or drifted.
async function ensureSpotifyInSync(cur, state, gymJumped) {
  if (!cur.track) return;
  // Song (nearly) over: Spotify may already be on its own next track. Leave it until the gym's next song is heard.
  if (msUntilSongEnd(cur.anchor, performance.now(), cur.track.duration_ms) < 2500) return;
  if (!cur.playing) {
    await startPlayback(cur);
    return;
  }
  const d = state?.data;
  if (state && d === null) {
    log('Spotify stopped playing. Restarting the gym’s song.', 'warn');
    cur.playing = false;
    await startPlayback(cur);
    return;
  }
  if (!d) {
    if (gymJumped) await startPlayback(cur);
    return;
  }
  if (!d.item || !isOurTrack(d.item, cur.track) || !d.is_playing) {
    log('Spotify wasn’t playing the gym’s song. Putting it back.', 'warn');
    cur.playing = false;
    await startPlayback(cur);
    return;
  }
  const now = performance.now();
  const spotifyPos = d.progress_ms + (now - state.receivedAt);
  const expected = gymPositionAt(cur.anchor, now) + settings.syncAdjustMs;
  const drift = spotifyPos - expected;
  if (gymJumped || Math.abs(drift) > DRIFT_LIMIT_MS) {
    log(`Re-syncing: Spotify was ${(Math.abs(drift) / 1000).toFixed(1)} s ${drift > 0 ? 'ahead' : 'behind'}.`, 'warn');
    await startPlayback(cur);
  }
}

function handleError(e) {
  if (!engine.running) return undefined;
  if (e instanceof RecorderError) {
    if (e.code === 'aborted') return undefined;
    if (['denied', 'insecure', 'unsupported', 'no_mic'].includes(e.code)) {
      stop('Stopped: microphone problem.');
      showBanner(e.message);
      return 'hold';
    }
    if (e.code === 'needs_tap') {
      log(e.message, 'warn');
      showBanner('Safari paused the microphone. Tap Continue.', {
        level: 'warn',
        tag: 'tap',
        actions: [{ label: 'Continue', onClick: () => { hideBanner('tap'); unlockAudio(); runCheck(); } }],
      });
      return 'hold';
    }
  }
  if (e instanceof AppError && e.code === 'limit') {
    stop('Stopped: daily limit reached.');
    showBanner(e.message, { level: 'warn' });
    return 'hold';
  }
  if (e instanceof AppError && e.code === 'auth') {
    stop('Stopped: no access to GymSync.');
    showBanner(e.message, { actions: [{ label: 'Open Setup', onClick: openSetup }] });
    return 'hold';
  }
  if (e instanceof AppError && e.code === 'no_device') {
    log('Spotify didn’t respond. Open the Spotify app once, then come back.', 'warn');
    showBanner(e.message, { level: 'warn', tag: 'device', actions: [{ label: 'Open Spotify', href: 'spotify:' }] });
    if (engine.current) engine.current.playing = false;
    return undefined; // keep listening; we retry as soon as Safari is back in front
  }
  if (e instanceof spotify.SpotifyError) {
    if (e.reason === 'NOT_LOGGED_IN') {
      stop('Stopped: Spotify needs you to log in again.');
      showBanner(e.message, { actions: [{ label: 'Open Setup', onClick: openSetup }] });
      return 'hold';
    }
    if (e.reason === 'PREMIUM_REQUIRED' || e.status === 403) {
      log(e.message, 'error');
      showBanner(e.message, { tag: 'spotify403' });
      if (engine.current) engine.current.playing = false;
      return undefined;
    }
  }
  engine.errorsInRow++;
  log(e.message || String(e), 'error');
  if (engine.errorsInRow >= 3) showBanner(`Having trouble: ${e.message}`, { level: 'warn', tag: 'trouble' });
  return undefined;
}

// Safari stops the page (and the mic) while it is in the background.
document.addEventListener('visibilitychange', async () => {
  if (!engine.running) return;
  if (document.visibilityState === 'hidden') {
    clearTimeout(engine.timer);
    engine.abort?.abort();
    log('Safari went to the background. Listening pauses until you come back.', 'warn');
    return;
  }
  log('Back in Safari. Resuming.');
  acquireWakeLock();
  const cur = engine.current;
  if (cur?.track && !cur.playing && !cur.tooLate && !engine.busy) {
    try {
      await startPlayback(cur); // uses the saved position, no need to listen first
    } catch (e) {
      handleError(e);
    }
  }
  // If Spotify is playing again, keep the normal timing: listening now would pause it again on iPhone.
  if (!engine.busy) scheduleNext(engine.current?.playing ? undefined : 1500);
});

// ============================================================ nudge buttons

async function nudge(deltaMs) {
  settings = saveSettings({ ...settings, syncAdjustMs: settings.syncAdjustMs + deltaMs });
  $('adjustValue').textContent = fmtSigned(settings.syncAdjustMs);
  $('adjustSetting').textContent = fmtSigned(settings.syncAdjustMs);
  const cur = engine.current;
  if (!cur?.playing || !cur.track) return;
  // Jump within the song (seek) rather than restarting it: some phones' Spotify ignores the
  // start position of a restart and plays from 0:00.
  const pos = playTarget({ anchor: cur.anchor, nowMs: performance.now(), syncAdjustMs: settings.syncAdjustMs, leadMs: settings.leadMs, durationMs: cur.track.duration_ms });
  if (pos === null) return;
  try {
    await spotify.seek({ deviceId: engine.deviceId || undefined, positionMs: pos });
    log(`Fine-tune is now ${fmtSigned(settings.syncAdjustMs)} (saved for next time). Moved Spotify to ${fmtTime(pos)}.`);
  } catch (e) {
    handleError(e);
  }
}

// ============================================================ setup screen

function openSetup() {
  $('mainView').hidden = true;
  $('setupView').hidden = false;
  $('openSetup').hidden = true;
  window.scrollTo(0, 0);
  $('pwInput').value = settings.password;
  $('redirectUri').textContent = spotify.redirectUri();
  $('ownRedirectUri').textContent = spotify.redirectUri();
  renderSettings();
  renderOwnApp();
  refreshSpotifyStatus();
}

// "Use your own Spotify app": shown when the owner allows it (daily limits on), or when in use.
function renderOwnApp() {
  const using = Boolean(settings.ownClientId);
  $('ownApp').hidden = !serverConfig.ownApps && !using;
  if (using) $('ownApp').open = true;
  $('ownClientId').value = settings.ownClientId;
  $('ownClear').hidden = !using;
  $('ownSave').textContent = using ? 'Save & connect Spotify again' : 'Use my app & connect Spotify';
  if (using) result('rOwn', [['ok', `✓ Using your own Spotify app (Client ID …${settings.ownClientId.slice(-4)})`]]);
}

async function useOwnApp() {
  const id = $('ownClientId').value.trim().replace(/\s+/g, '');
  if (!/^[0-9a-f]{32}$/i.test(id)) {
    result('rOwn', [['bad', '✗ That doesn’t look like a Client ID. It’s 32 letters and numbers, in your Spotify app’s Settings (not the Client secret).']]);
    return;
  }
  settings = saveSettings({ ...settings, ownClientId: id });
  applyClientId();
  spotify.logout(); // a login belongs to one Spotify app
  result('rOwn', [['', 'Opening Spotify…']]);
  try {
    await spotify.beginLogin();
  } catch (e) {
    result('rOwn', [['bad', `✗ ${e.message}`]]);
  }
}

function stopUsingOwnApp() {
  settings = saveSettings({ ...settings, ownClientId: '' });
  applyClientId();
  spotify.logout();
  result('rOwn', [['', 'Back to the normal login. Tap Connect Spotify if you were invited.']]);
  renderOwnApp();
  refreshSpotifyStatus();
}

function closeSetup() {
  $('setupView').hidden = true;
  $('mainView').hidden = false;
  $('openSetup').hidden = false;
  window.scrollTo(0, 0);
}

function renderSettings() {
  $('intervalIn').value = settings.intervalSec;
  $('intervalOut').textContent = `${settings.intervalSec} s`;
  $('clipIn').value = settings.clipSec;
  $('clipOut').textContent = `${settings.clipSec} s`;
  $('modeIn').value = settings.mode;
  $('leadIn').value = settings.leadMs;
  $('leadOut').textContent = `${(settings.leadMs / 1000).toFixed(2)} s`;
  $('adjustSetting').textContent = fmtSigned(settings.syncAdjustMs);
}

function bindSettings() {
  const update = (patch) => {
    settings = saveSettings({ ...settings, ...patch });
    renderSettings();
  };
  $('intervalIn').addEventListener('input', (e) => update({ intervalSec: Number(e.target.value) }));
  $('clipIn').addEventListener('input', (e) => update({ clipSec: Number(e.target.value) }));
  $('modeIn').addEventListener('change', (e) => update({ mode: e.target.value }));
  $('leadIn').addEventListener('input', (e) => update({ leadMs: Number(e.target.value) }));
  $('adjustReset').addEventListener('click', () => update({ syncAdjustMs: 0 }));
  $('micSelect').addEventListener('change', (e) => update({ micId: e.target.value }));
  $('devSelect').addEventListener('change', (e) => {
    update({ deviceId: e.target.value });
    engine.deviceId = null;
  });
}

// Step 1
async function checkServer() {
  settings = saveSettings({ ...settings, password: $('pwInput').value.trim() });
  result('r1', [['', 'Checking…']]);
  await loadConfig();
  let res;
  let data = null;
  try {
    res = await fetch('/api/status', { method: 'POST', headers: authHeaders(), cache: 'no-store' });
    data = await res.json().catch(() => null);
  } catch {
    result('r1', [['bad', '✗ Can’t reach the GymSync server. Are you on the Cloudflare (https://…pages.dev) address?']]);
    return;
  }
  if (!res.ok) {
    result('r1', [['bad', `✗ ${data?.error || `Server error (HTTP ${res.status}). Are you on the Cloudflare address?`}`]]);
    return;
  }
  const lines = [['ok', settings.password ? '✓ Server reachable, password correct' : `✓ Server reachable, logged in as ${data.user}`]];
  const a = data.acrcloud;
  if (a.configured) {
    lines.push(['ok', '✓ ACRCloud keys found']);
    if (!a.hostLooksRight) lines.push(['warn', '⚠ ACR_HOST should look like identify-eu-west-1.acrcloud.com']);
  } else {
    const missing = [!a.host && 'ACR_HOST', !a.accessKey && 'ACR_ACCESS_KEY', !a.accessSecret && 'ACR_ACCESS_SECRET'].filter(Boolean);
    lines.push([data.audd.configured ? 'warn' : 'bad', `${data.audd.configured ? '⚠' : '✗'} ACRCloud keys missing: ${missing.join(', ')}`]);
  }
  if (data.audd.configured) lines.push(['ok', '✓ AudD backup key found']);
  lines.push(data.spotifyClientId ? ['ok', '✓ Spotify Client ID found'] : ['bad', '✗ SPOTIFY_CLIENT_ID missing in Cloudflare']);
  if (!data.providers.length) lines.push(['bad', 'Song recognition will not work until the ACRCloud keys are added.']);
  lines.push(usageLine(data.usage));
  result('r1', lines);
}

function usageLine(u) {
  if (!u?.limits) return ['', 'Daily limits are off, so only people you invite can join. To let anyone join with their own Spotify app, add the database (README, section G).'];
  if (u.error) return ['warn', `⚠ Daily limits are on, but the count can’t be read (${u.error}).`];
  if ('everyoneToday' in u) return ['ok', `✓ Daily limits on: ${u.perPerson} listens per person, ${u.total} in total. Used today by everyone: ${u.everyoneToday}. (You’re never limited.)`];
  return ['', `Today: ${u.youToday} of your ${u.perPerson} listens used.`];
}

// Step 2
async function testMic() {
  const btn = $('micTest');
  btn.disabled = true;
  result('r2', [['', 'Listening for 3 seconds…']]);
  $('micPlayback').hidden = true;
  try {
    const clip = await recordClip({ seconds: 3, micId: settings.micId, onLevel: (l) => setMeter($('micTestMeter'), l) });
    const pct = Math.round(clip.peak * 100);
    const lines = [];
    if (clip.silent) lines.push(['bad', '✗ The mic recorded silence. Is something covering it?']);
    else if (clip.peak < 0.05) lines.push(['warn', `⚠ Very quiet (peak ${pct}%). Move closer to the speaker.`]);
    else lines.push(['ok', `✓ Microphone works (peak ${pct}%)`]);
    if (clip.micLabel) lines.push(['', `Mic used: ${clip.micLabel}`]);
    if (clip.interrupted) lines.push(['warn', '⚠ iOS interrupted the mic during the test (a call or another app?).']);
    lines.push(['', 'Play it back below to hear what GymSync hears.']);
    result('r2', lines);
    const audio = $('micPlayback');
    if (audio.src) URL.revokeObjectURL(audio.src);
    audio.src = URL.createObjectURL(new Blob([clip.wav], { type: 'audio/wav' }));
    audio.hidden = false;
    await fillMicList();
  } catch (e) {
    result('r2', [['bad', `✗ ${e.message}`]]);
  } finally {
    setMeter($('micTestMeter'), 0);
    btn.disabled = false;
  }
}

async function fillMicList() {
  try {
    const mics = await listMics();
    const sel = $('micSelect');
    sel.replaceChildren(new Option('Automatic (prefers the iPhone mic)', ''));
    for (const m of mics) sel.append(new Option(m.label, m.id));
    sel.value = mics.some((m) => m.id === settings.micId) ? settings.micId : '';
  } catch {
    /* ignore */
  }
}

// Step 3
let lastTest = null; // { rec, anchor } from the recognition test, reused by the playback test
async function testRecognition() {
  const btn = $('recTest');
  btn.disabled = true;
  try {
    if (!hasAccess()) throw new AppError('Do step 1 first (connect Spotify).', 'auth');
    result('r3', [['', `Listening for ${settings.clipSec} seconds…`]]);
    const clip = await recordClip({ seconds: settings.clipSec, micId: settings.micId });
    result('r3', [['', 'Identifying…']]);
    const t0 = performance.now();
    const rec = await identifyClip(clip);
    const took = ((performance.now() - clip.endedAt) / 1000).toFixed(1);
    if (!rec.matched) {
      result('r3', [['warn', '⚠ No song recognised. Make it louder or move closer, and use a well-known song.'], ['', `(${rec.provider}, ${((performance.now() - t0) / 1000).toFixed(1)} s)`]]);
      return;
    }
    const anchor = { positionMs: rec.positionAtClipEndMs, atMs: clip.endedAt };
    lastTest = { rec, anchor, at: Date.now() };
    const precision = rec.positionSource === 'timecode' ? '±1 s' : rec.positionSource === 'alignment' ? 'precise' : 'approx.';
    result('r3', [
      ['ok', `✓ “${rec.title}” by ${rec.artists.join(', ')}`],
      ['', `The song was at ${fmtTime(rec.positionAtClipEndMs)} when recording ended (${precision}).`],
      ['', `Right now it should be at about ${fmtTime(gymPositionAt(anchor, performance.now()))}. Check against the player.`],
      ['', `Identified in ${took} s by ${rec.provider}. ${rec.spotifyId ? 'Spotify ID included.' : rec.isrc ? `ISRC ${rec.isrc}.` : 'No ISRC, will search by name.'}`],
    ]);
  } catch (e) {
    result('r3', [['bad', `✗ ${e.message}`]]);
  } finally {
    btn.disabled = false;
  }
}

// Can this phone use the GymSync server (song recognition)?
async function accessLines() {
  if (!hasAccess()) return [['bad', '✗ No access to GymSync yet. Tap Disconnect, then Connect Spotify again.']];
  try {
    const res = await fetch('/api/status', { method: 'POST', headers: authHeaders(), cache: 'no-store' });
    const data = await res.json().catch(() => null);
    if (!res.ok) return [['bad', `✗ ${data?.error || `No access to GymSync (HTTP ${res.status}).`}`]];
    if (!data.providers?.length) return [['warn', '⚠ Access OK, but song recognition isn’t set up on the server yet (ACRCloud keys).']];
    return [['ok', '✓ Access to GymSync’s song recognition'], ...(data.usage?.limits ? [usageLine(data.usage)] : [])];
  } catch {
    return [['warn', '⚠ Couldn’t reach the GymSync server to check access.']];
  }
}

// Step 1 (Spotify)
async function refreshSpotifyStatus() {
  const loggedIn = spotify.isLoggedIn();
  $('spLogin').hidden = loggedIn;
  $('spLogout').hidden = !loggedIn;
  if (!serverConfig.spotifyClientId && !settings.ownClientId) {
    result('r4', [['warn', '⚠ The server has no SPOTIFY_CLIENT_ID yet (Cloudflare → Variables and Secrets).']]);
    return;
  }
  if (!loggedIn) return;
  try {
    const me = await spotify.getMe();
    const missing = spotify.missingScopes();
    result('r4', [
      ['ok', `✓ Connected as ${me?.display_name || me?.id || 'you'}`],
      missing.length
        ? ['bad', `✗ Spotify didn’t grant: ${missing.join(', ')}. Tap Disconnect, then Connect Spotify again.`]
        : ['ok', '✓ Permission to see and control your Spotify player'],
      ...(await accessLines()),
      ['', `Song country for Spotify: ${spotify.getMarket()}`],
    ]);
  } catch (e) {
    result('r4', [['bad', `✗ ${e.message}`]]);
    $('spLogin').hidden = spotify.isLoggedIn();
    $('spLogout').hidden = !spotify.isLoggedIn();
  }
}

// Step 5
async function findDevices() {
  result('r5', [['', 'Asking Spotify…']]);
  try {
    const devices = await spotify.getDevices();
    const sel = $('devSelect');
    sel.replaceChildren(new Option('Automatic (active device, else this iPhone)', ''));
    for (const d of devices) sel.append(new Option(`${d.name} (${d.type})`, d.id));
    sel.value = devices.some((d) => d.id === settings.deviceId) ? settings.deviceId : '';
    if (!devices.length) {
      result('r5', [['bad', '✗ No devices. Open the Spotify app, play any song for a second, come back and tap again.']]);
      return;
    }
    const chosen = spotify.chooseDevice(devices, settings.deviceId);
    result('r5', [
      ['ok', `✓ Found ${devices.length} device${devices.length > 1 ? 's' : ''}:`],
      ...devices.map((d) => ['', `• ${d.name} (${d.type})${d.is_active ? ', active' : ''}${d.is_restricted ? ', can’t be controlled' : ''}`]),
      ['', `GymSync will play on: ${chosen ? chosen.name : 'none'}`],
    ]);
  } catch (e) {
    result('r5', [['bad', `✗ ${e.message}`]]);
  }
}

async function testPlayback() {
  const btn = $('playTest');
  btn.disabled = true;
  try {
    let track;
    let pos;
    let note;
    if (lastTest && Date.now() - lastTest.at < 10 * 60_000) {
      result('r5', [['', `Finding “${lastTest.rec.title}” on Spotify…`]]);
      const found = await spotify.findTrack(lastTest.rec);
      if (!found) throw new AppError(`“${lastTest.rec.title}” isn’t on Spotify.`, 'not_found');
      track = found.track;
      pos = playTarget({ anchor: lastTest.anchor, nowMs: performance.now(), syncAdjustMs: settings.syncAdjustMs, leadMs: settings.leadMs, durationMs: track.duration_ms });
      if (pos === null) throw new AppError('That song is almost over. Run step 3 again on a new song.', 'late');
      note = `in sync with the song from step 3 (found by ${found.method})`;
    } else {
      result('r5', [['', 'Finding a test song…']]);
      const items = await spotify.searchTracks('Blinding Lights The Weeknd', 5);
      track = items.find((t) => t.is_playable !== false) || items[0];
      if (!track) throw new AppError('Spotify search returned nothing.', 'not_found');
      pos = 30_000;
      note = 'from 0:30 (run step 3 first to test a synced start)';
    }
    engine.deviceId = null;
    const deviceId = await getDeviceId(true);
    await spotify.play({ deviceId, uri: track.uri, positionMs: pos });
    result('r5', [['ok', `✓ Playing “${track.name}” on ${engine.deviceName}, ${note}.`]]);
  } catch (e) {
    result('r5', [['bad', `✗ ${e.message}`]]);
  } finally {
    btn.disabled = false;
  }
}

// Step 6
async function testWake() {
  if (!('wakeLock' in navigator)) {
    result('r6', [['bad', '✗ Not supported here. Update iOS, or set Auto-Lock to Never while training.']]);
    return;
  }
  try {
    const s = await navigator.wakeLock.request('screen');
    result('r6', [['ok', '✓ Wake lock works. GymSync keeps the screen on while it runs.']]);
    setTimeout(() => s.release().catch(() => {}), 5000);
  } catch (e) {
    result('r6', [['bad', `✗ ${e.message}. Low Power Mode can block this.`]]);
  }
}

// ============================================================ boot

function bindUI() {
  $('startBtn').addEventListener('click', start);
  $('stopBtn').addEventListener('click', () => stop());
  $('nudgeBack').addEventListener('click', () => nudge(-NUDGE_MS));
  $('nudgeFwd').addEventListener('click', () => nudge(NUDGE_MS));
  $('openSetup').addEventListener('click', openSetup);
  $('closeSetup').addEventListener('click', closeSetup);
  $('doneSetup').addEventListener('click', closeSetup);
  $('pwSave').addEventListener('click', checkServer);
  $('micTest').addEventListener('click', testMic);
  $('recTest').addEventListener('click', testRecognition);
  $('spLogin').addEventListener('click', async () => {
    try {
      await spotify.beginLogin();
    } catch (e) {
      result('r4', [['bad', `✗ ${e.message}`]]);
    }
  });
  $('spLogout').addEventListener('click', () => {
    spotify.logout();
    result('r4', [['', 'Disconnected.']]);
    refreshSpotifyStatus();
  });
  $('ownSave').addEventListener('click', useOwnApp);
  $('ownClear').addEventListener('click', stopUsingOwnApp);
  $('copyOwnRedirect').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(spotify.redirectUri());
      $('copyOwnRedirect').textContent = 'Copied';
      setTimeout(() => ($('copyOwnRedirect').textContent = 'Copy'), 1500);
    } catch {
      /* the address is visible on screen */
    }
  });
  $('copyRedirect').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(spotify.redirectUri());
      $('copyRedirect').textContent = 'Copied';
      setTimeout(() => ($('copyRedirect').textContent = 'Copy'), 1500);
    } catch {
      /* the address is visible on screen */
    }
  });
  $('copyLog').addEventListener('click', async () => {
    const lines = [...document.querySelectorAll('#log li')].reverse().map((li) => li.textContent);
    const text = [`GymSync activity (${navigator.userAgent})`, ...lines].join('\n');
    try {
      await navigator.clipboard.writeText(text);
      $('copyLog').textContent = 'Copied';
      setTimeout(() => ($('copyLog').textContent = 'Copy'), 1500);
    } catch {
      $('copyLog').textContent = 'Copy failed';
    }
  });
  $('devFind').addEventListener('click', findDevices);
  $('playTest').addEventListener('click', testPlayback);
  $('wakeTest').addEventListener('click', testWake);
  bindSettings();
  // If iOS dropped the wake lock, any tap while running takes it back.
  document.addEventListener('click', () => {
    if (engine.running && !(wake.sentinel && !wake.sentinel.released)) acquireWakeLock();
  });
}

async function init() {
  bindUI();
  renderNow();
  renderSettings();
  await loadConfig();
  const login = await spotify.handleRedirect();
  if (login.handled) {
    openSetup();
    if (login.ok) log(login.ownApp ? 'Connected to Spotify with your own Spotify app.' : 'Connected to Spotify.', 'ok');
    else result(settings.ownClientId ? 'rOwn' : 'r4', [['bad', `✗ ${login.error}`]]);
    return;
  }
  if (!window.isSecureContext) {
    showBanner('Open GymSync from its https:// address, or the microphone won’t work.');
  } else if (!spotify.isLoggedIn() || !hasAccess()) {
    showBanner('First time here? Open Setup and follow the steps.', { level: 'info', tag: 'firstrun', actions: [{ label: 'Open Setup', onClick: () => { hideBanner('firstrun'); openSetup(); } }] });
  }
}

init();
