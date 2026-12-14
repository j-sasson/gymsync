// Spotify: login with PKCE (no client secret needed) and the few Web API calls GymSync uses.

import { pickBest, searchQueries } from './sync.js';

const AUTH_URL = 'https://accounts.spotify.com/authorize';
const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const API = 'https://api.spotify.com/v1';
const SCOPES = ['user-read-playback-state', 'user-modify-playback-state', 'user-read-currently-playing'];
const TOKEN_KEY = 'gymsync.spotify';
const PKCE_KEY = 'gymsync.pkce';

export class SpotifyError extends Error {
  constructor(message, { status = 0, reason = '', detail = '' } = {}) {
    super(message);
    this.name = 'SpotifyError';
    this.status = status;
    this.reason = reason;
    this.detail = detail; // Spotify's own error text
  }
}

let clientId = null;
export function setClientId(id) {
  clientId = id || null;
}

// The country Spotify uses to pick playable versions of songs (`market`).
// Personal-tier apps don't get the account's country from Spotify, so market=from_token
// can't work for them (the likely cause of an "Insufficient client scope" error seen
// on 2026-12-14). So we pass the country ourselves.
let market = 'US';
export function setMarket(code) {
  market = code || 'US';
}
export function getMarket() {
  return market;
}
const COUNTRY = /^[A-Z]{2}$/;
const NOT_COUNTRIES = new Set(['XX', 'T1', 'EU', 'AP']); // Cloudflare's "unknown", Tor, and region codes
export function guessMarket({ serverCountry, languages = [] } = {}) {
  const fromServer = String(serverCountry || '').toUpperCase();
  if (COUNTRY.test(fromServer) && !NOT_COUNTRIES.has(fromServer)) return fromServer;
  for (const lang of languages) {
    const region = String(lang || '').split('-').slice(1).find((part) => COUNTRY.test(part.toUpperCase()) && part.length === 2);
    if (region) return region.toUpperCase();
  }
  return 'US';
}

// Spotify must have this exact address registered under "Redirect URIs".
export function redirectUri() {
  return `${location.origin}/`;
}

// ---------- tokens ----------

function loadTokens() {
  try {
    return JSON.parse(localStorage.getItem(TOKEN_KEY) || 'null');
  } catch {
    return null;
  }
}
function saveTokens(t) {
  localStorage.setItem(TOKEN_KEY, JSON.stringify(t));
}
export function isLoggedIn() {
  return Boolean(loadTokens()?.refreshToken);
}
// Permissions GymSync asked for that Spotify didn't grant (empty when all is well).
export function missingScopes() {
  const granted = String(loadTokens()?.scope || '').split(/\s+/).filter(Boolean);
  if (!granted.length) return [];
  return SCOPES.filter((s) => !granted.includes(s));
}
export function logout() {
  localStorage.removeItem(TOKEN_KEY);
}

function base64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function randomString(len) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

export async function beginLogin() {
  if (!clientId) throw new SpotifyError('The Spotify Client ID is not set in Cloudflare yet (SPOTIFY_CLIENT_ID).');
  if (!crypto.subtle) throw new SpotifyError('Login needs the https:// address of GymSync.');
  const verifier = randomString(64);
  const state = randomString(16);
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  localStorage.setItem(PKCE_KEY, JSON.stringify({ verifier, state, clientId }));
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    scope: SCOPES.join(' '),
    code_challenge_method: 'S256',
    code_challenge: challenge,
    redirect_uri: redirectUri(),
    state,
  });
  location.assign(`${AUTH_URL}?${params}`);
}

async function tokenRequest(params) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const desc = data.error_description || data.error || `HTTP ${res.status}`;
    throw new SpotifyError(`Spotify login failed: ${desc}`, { status: res.status, reason: data.error || '' });
  }
  return data;
}

function storeTokenResponse(data, previous) {
  const t = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || previous?.refreshToken,
    expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
    scope: data.scope || previous?.scope || '',
    session: data.session || previous?.session || '', // GymSync login from /api/login
    user: data.user || previous?.user || null,
    clientId: data.clientId || previous?.clientId || '', // the Spotify app this login belongs to
  };
  saveTokens(t);
  return t;
}

// The GymSync login the server handed out when this phone connected Spotify ('' if none).
export function getSession() {
  return loadTokens()?.session || '';
}
export function getUser() {
  return loadTokens()?.user || null;
}

// Call once on page load. Finishes the login when Spotify sends us back with ?code=...
// Returns { handled: false } | { handled: true, ok: true } | { handled: true, ok: false, error }
export async function handleRedirect() {
  const url = new URL(location.href);
  const code = url.searchParams.get('code');
  const error = url.searchParams.get('error');
  if (!code && !error) return { handled: false };
  history.replaceState(null, '', url.pathname); // remove ?code= from the address bar
  if (error) return { handled: true, ok: false, error: error === 'access_denied' ? 'You cancelled the Spotify login.' : `Spotify login error: ${error}` };
  let pkce = null;
  try {
    pkce = JSON.parse(localStorage.getItem(PKCE_KEY) || 'null');
  } catch {
    /* ignore */
  }
  localStorage.removeItem(PKCE_KEY);
  if (!pkce || pkce.state !== url.searchParams.get('state')) {
    return { handled: true, ok: false, error: 'Login could not be verified (it was started in a different tab or app). Please tap "Connect Spotify" again.' };
  }
  // The GymSync server finishes the login (so it knows you came through this GymSync)
  // and hands back the Spotify tokens plus a GymSync login.
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, codeVerifier: pkce.verifier, redirectUri: redirectUri(), clientId: pkce.clientId || clientId || '' }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.access_token) return { handled: true, ok: false, error: data?.error || `Login failed (HTTP ${res.status}).` };
    storeTokenResponse({ ...data, clientId: pkce.clientId || clientId || '' }, null);
    return { handled: true, ok: true, ownApp: Boolean(data.ownApp) };
  } catch {
    return { handled: true, ok: false, error: 'Could not reach the GymSync server to finish the login.' };
  }
}

let refreshing = null;
async function refresh() {
  if (!refreshing) {
    refreshing = (async () => {
      const t = loadTokens();
      if (!t?.refreshToken) throw new SpotifyError('Not connected to Spotify. Open Setup and tap "Connect Spotify".', { status: 401, reason: 'NOT_LOGGED_IN' });
      try {
        // A login must be refreshed with the Spotify app it was made with (the person's own app, or the owner's).
        const data = await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refreshToken, client_id: t.clientId || clientId });
        return storeTokenResponse(data, t);
      } catch (e) {
        if (e.status === 400 || e.status === 401) {
          logout();
          throw new SpotifyError('Your Spotify login expired. Open Setup and tap "Connect Spotify" again.', { status: 401, reason: 'NOT_LOGGED_IN' });
        }
        throw e;
      }
    })().finally(() => {
      refreshing = null;
    });
  }
  return refreshing;
}

async function accessToken() {
  const t = loadTokens();
  if (!t?.refreshToken) throw new SpotifyError('Not connected to Spotify. Open Setup and tap "Connect Spotify".', { status: 401, reason: 'NOT_LOGGED_IN' });
  if (!t.accessToken || Date.now() > t.expiresAt - 60_000) return (await refresh()).accessToken;
  return t.accessToken;
}

// ---------- generic API call ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function api(method, path, { query, body } = {}, _attempt = 0) {
  const url = new URL(API + path);
  if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  const headers = { Authorization: `Bearer ${await accessToken()}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  let res;
  try {
    res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new SpotifyError('Could not reach Spotify (no internet?).', { reason: 'NETWORK' });
  }
  const receivedAt = performance.now();
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (res.ok) return { status: res.status, data, receivedAt };

  if (res.status === 401 && _attempt === 0) {
    await refresh();
    return api(method, path, { query, body }, 1);
  }
  if (res.status === 429 && _attempt === 0) {
    const wait = Number(res.headers.get('retry-after')) || 1;
    if (wait <= 5) {
      await sleep(wait * 1000);
      return api(method, path, { query, body }, 1);
    }
  }
  if (res.status >= 500 && _attempt === 0) {
    await sleep(400);
    return api(method, path, { query, body }, 1);
  }
  const reason = data?.error?.reason || '';
  const message = data?.error?.message || data?.error_description || `HTTP ${res.status}`;
  throw new SpotifyError(friendlyError(res.status, reason, message, `${method} ${path}`), { status: res.status, reason, detail: message });
}

function friendlyError(status, reason, message, call) {
  if (reason === 'NO_ACTIVE_DEVICE' || (status === 404 && /device/i.test(message))) {
    return 'Spotify has no active device. Open the Spotify app on your iPhone, play any song for a second, then come back to Safari.';
  }
  if (reason === 'PREMIUM_REQUIRED') return 'Spotify says this needs Premium. Make sure you logged in with your Premium account.';
  if (status === 403 && /registered|developer|allowlist|user may not/i.test(message)) {
    return 'Spotify blocked this account for the app. In the Spotify developer dashboard → your app → User Management, add your Spotify email.';
  }
  if (status === 403) return `Spotify refused the command (${message}; ${call}).`;
  if (status === 429) return 'Spotify says too many requests. GymSync will slow down and retry.';
  return `Spotify error: ${message}`;
}

// ---------- the calls GymSync uses ----------

export async function getMe() {
  return (await api('GET', '/me')).data;
}

export async function getDevices() {
  return (await api('GET', '/me/player/devices')).data?.devices || [];
}

// Returns { data, receivedAt }; data is null when nothing is playing anywhere.
export async function getPlayer() {
  const r = await api('GET', '/me/player', { query: { market } });
  return { data: r.status === 204 ? null : r.data, receivedAt: r.receivedAt };
}

export async function getTrack(id) {
  return (await api('GET', `/tracks/${encodeURIComponent(id)}`, { query: { market } })).data;
}

export async function searchTracks(q, limit = 10) {
  // Development-mode apps get at most 10 results per search (since Feb 2026).
  const r = await api('GET', '/search', { query: { q, type: 'track', limit: Math.min(10, limit), market } });
  return r.data?.tracks?.items || [];
}

export async function play({ deviceId, uri, positionMs }) {
  await api('PUT', '/me/player/play', { query: { device_id: deviceId }, body: { uris: [uri], position_ms: Math.max(0, Math.round(positionMs)) } });
}

export async function seek({ deviceId, positionMs }) {
  await api('PUT', '/me/player/seek', { query: { position_ms: Math.max(0, Math.round(positionMs)), device_id: deviceId } });
}

export async function pause({ deviceId } = {}) {
  await api('PUT', '/me/player/pause', { query: { device_id: deviceId } });
}

// Pick the device to play on: saved choice > active device > a phone > anything.
export function chooseDevice(devices, preferredId = '') {
  const usable = devices.filter((d) => !d.is_restricted);
  if (!usable.length) return null;
  return (
    (preferredId && usable.find((d) => d.id === preferredId)) ||
    usable.find((d) => d.is_active) ||
    usable.find((d) => /smartphone/i.test(d.type)) ||
    usable[0]
  );
}

// Find the gym's song on Spotify: Spotify ID from the recogniser > ISRC search > title + artist search.
export async function findTrack(rec) {
  if (rec.spotifyId) {
    try {
      const t = await getTrack(rec.spotifyId);
      if (t && t.is_playable !== false) return { track: t, method: 'Spotify ID' };
    } catch (e) {
      if (e.reason === 'NOT_LOGGED_IN') throw e;
      /* fall through to search */
    }
  }
  if (rec.isrc) {
    const hit = pickBest(await searchTracks(`isrc:${rec.isrc}`, 5), rec, 20);
    if (hit) return { track: hit, method: 'ISRC' };
  }
  for (const { q, minScore } of searchQueries(rec)) {
    const hit = pickBest(await searchTracks(q, 10), rec, minScore);
    if (hit) return { track: hit, method: 'title + artist' };
  }
  return null;
}
