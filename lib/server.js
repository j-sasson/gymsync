// HTTP handlers shared by the Cloudflare Pages Functions in /functions/api.
// Kept here (outside /functions) so they can be unit-tested with plain Node.

import { identify, providerOrder, acrConfigured, auddConfigured, cleanHost, ProviderError } from './recognition.js';

const MAX_AUDIO_BYTES = 3 * 1024 * 1024; // a 10 s, 16 kHz WAV is about 320 KB

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a));
  const y = new TextEncoder().encode(String(b));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

// ---------- who may use the server ----------
//
// Two ways in:
//  * the owner's APP_PASSWORD (header x-gymsync-password), or
//  * a GymSync login (header x-gymsync-session), which /api/login hands out after a Spotify
//    login. The server swaps the Spotify login code itself, with this GymSync's Client ID, so a
//    login proves the person came through *this* GymSync, and Spotify only allows that for the
//    app's owner and the people added under User Management in the Spotify dashboard.
//    That Spotify list is the guest list. Logins are signed with APP_PASSWORD: changing the
//    password logs everyone out.
//    People who weren't invited can log in through their *own* Spotify developer app (they paste
//    its Client ID). That is only allowed once daily limits are on (a D1 database bound as DB),
//    so strangers can't run up the owner's ACRCloud bill.

const SESSION_DAYS = 180;
const SPOTIFY_TOKEN_URL = 'https://accounts.spotify.com/api/token';
const SPOTIFY_ME_URL = 'https://api.spotify.com/v1/me';

function b64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(str) {
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
async function sign(secret, data) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(`gymsync-session|${secret}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data))));
}

export async function signSession({ id, name = '' }, secret, nowMs = Date.now()) {
  const payload = b64url(new TextEncoder().encode(JSON.stringify({ u: id, n: name, e: nowMs + SESSION_DAYS * 86_400_000 })));
  return `${payload}.${await sign(secret, payload)}`;
}

// Returns { id, name } for a valid, unexpired login, else null.
export async function verifySession(token, secret, nowMs = Date.now()) {
  const [payload, sig, extra] = String(token || '').split('.');
  if (!payload || !sig || extra !== undefined || !secret) return null;
  if (!safeEqual(sig, await sign(secret, payload))) return null;
  try {
    const data = JSON.parse(new TextDecoder().decode(fromB64url(payload)));
    if (!data?.u || !(data.e > nowMs)) return null;
    return { id: String(data.u), name: String(data.n || '') };
  } catch {
    return null;
  }
}

// Returns { who } when the request may use the server, otherwise { response } to send back.
export async function authorize(request, env) {
  const secret = String(env.APP_PASSWORD || '').trim();
  if (!secret) {
    return { response: json({ error: 'APP_PASSWORD is not set in Cloudflare yet (Settings → Variables and Secrets). Add it, then redeploy.', code: 'no_password_configured' }, 500) };
  }
  const given = (request.headers.get('x-gymsync-password') || '').trim();
  if (given && safeEqual(given, secret)) return { who: { owner: true, name: 'owner' } };
  const session = (request.headers.get('x-gymsync-session') || '').trim();
  const user = session ? await verifySession(session, secret) : null;
  if (user) return { who: user };
  if (given) return { response: json({ error: 'Wrong app password.', code: 'bad_password' }, 401) };
  if (session) return { response: json({ error: 'Your GymSync login has expired. Open Setup and connect Spotify again.', code: 'session_expired' }, 401) };
  return { response: json({ error: 'Connect Spotify first (Setup → step 1).', code: 'login_needed' }, 401) };
}

// POST /api/login: body { code, codeVerifier, redirectUri } from Spotify's login redirect.
// Swaps the code for Spotify tokens, asks Spotify who this is, and returns the tokens plus a
// signed GymSync login.
export async function handleLogin(request, env, fetchImpl = fetch) {
  const secret = String(env.APP_PASSWORD || '').trim();
  const ownerClientId = String(env.SPOTIFY_CLIENT_ID || '').trim();
  if (!secret) return json({ error: 'APP_PASSWORD is not set in Cloudflare yet. It also signs logins, so set it and redeploy.', code: 'no_password_configured' }, 500);
  let body = null;
  try {
    body = await request.json();
  } catch {
    /* checked below */
  }
  const { code, codeVerifier, redirectUri } = body || {};
  if (![code, codeVerifier, redirectUri].every((v) => typeof v === 'string' && v)) {
    return json({ error: 'Incomplete login request.', code: 'bad_request' }, 400);
  }
  // Whose Spotify app: the owner's (invited people) or the person's own.
  const asked = typeof body.clientId === 'string' ? body.clientId.trim() : '';
  const own = Boolean(asked) && asked !== ownerClientId;
  if (own && !CLIENT_ID_RE.test(asked)) {
    return json({ error: 'That doesn’t look like a Spotify Client ID (32 letters and numbers, from your Spotify app’s Settings).', code: 'bad_client_id' }, 400);
  }
  if (own && !env.DB) {
    return json({ error: 'This GymSync doesn’t accept personal Spotify apps yet (its owner hasn’t turned on daily limits). Ask the owner to invite you instead.', code: 'own_apps_off' }, 403);
  }
  const clientId = own ? asked : ownerClientId;
  if (!clientId) return json({ error: 'SPOTIFY_CLIENT_ID is not set in Cloudflare yet.', code: 'no_client_id' }, 500);

  let tokens = {};
  let tokenRes;
  try {
    tokenRes = await fetchImpl(SPOTIFY_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: codeVerifier }),
    });
    tokens = await tokenRes.json().catch(() => ({}));
  } catch {
    return json({ error: 'Could not reach Spotify to finish the login.', code: 'spotify_unreachable' }, 502);
  }
  if (!tokenRes.ok || !tokens.access_token) {
    return json({ error: `Spotify login failed: ${tokens.error_description || tokens.error || `HTTP ${tokenRes.status}`}`, code: 'spotify_login_failed' }, 400);
  }

  let me = {};
  let meRes;
  try {
    meRes = await fetchImpl(SPOTIFY_ME_URL, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
    me = await meRes.json().catch(() => ({}));
  } catch {
    return json({ error: 'Could not reach Spotify to check your account.', code: 'spotify_unreachable' }, 502);
  }
  if (meRes.status === 403 && own) {
    return json({
      error: `Spotify refused (${me?.error?.message || 'HTTP 403'}). Check that your Spotify app has Web API ticked and that you logged in with the Spotify Premium account that created the app.`,
      code: 'own_app_refused',
    }, 403);
  }
  if (meRes.status === 403) {
    return json({
      error: 'Spotify hasn’t approved this account for this GymSync yet. Ask the owner to add your Spotify email in the Spotify dashboard (their app → User Management), then connect again.',
      code: 'not_registered',
    }, 403);
  }
  if (!meRes.ok || !me.id) return json({ error: `Spotify didn’t say who you are (HTTP ${meRes.status}).`, code: 'spotify_me_failed' }, 502);

  const name = me.display_name || me.id;
  return json({
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    expires_in: tokens.expires_in,
    scope: tokens.scope,
    session: await signSession({ id: me.id, name }, secret),
    user: { id: me.id, name },
    ownApp: own,
  });
}

// ---------- daily limits (only when a D1 database is bound as DB) ----------
//
// Each listen by anyone but the owner is counted per Spotify account and in total, per UTC day.
// Over a limit, /api/identify says so instead of calling ACRCloud. If the count can't be checked,
// it refuses too (better a pause than a surprise bill).

const CLIENT_ID_RE = /^[0-9a-f]{32}$/i;
const DEFAULT_PER_PERSON = 300;
const DEFAULT_TOTAL = 1000;

export function limitsOf(env) {
  const n = (v, d) => {
    const x = Math.floor(Number(String(v ?? '').trim()));
    return Number.isFinite(x) && x > 0 ? x : d;
  };
  return { perPerson: n(env.DAILY_LIMIT_PER_PERSON, DEFAULT_PER_PERSON), total: n(env.DAILY_LIMIT_TOTAL, DEFAULT_TOTAL) };
}

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const tablesReady = new WeakSet();
async function ensureTable(db) {
  if (tablesReady.has(db)) return;
  await db.prepare('CREATE TABLE IF NOT EXISTS usage (day TEXT NOT NULL, who TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, who))').run();
  tablesReady.add(db);
}
async function bump(db, day, who) {
  const row = await db.prepare('INSERT INTO usage (day, who, n) VALUES (?, ?, 1) ON CONFLICT (day, who) DO UPDATE SET n = n + 1 RETURNING n').bind(day, who).first();
  return Number(row?.n) || 0;
}
async function readCount(db, day, who) {
  const row = await db.prepare('SELECT n FROM usage WHERE day = ? AND who = ?').bind(day, who).first();
  return Number(row?.n) || 0;
}

// Counts one listen. Returns a Response to send back when it must not go ahead, else null.
export async function countListen(env, who, nowMs = Date.now()) {
  if (who.owner || !env.DB) return null;
  const { perPerson, total } = limitsOf(env);
  const day = utcDay(nowMs);
  try {
    await ensureTable(env.DB);
    if ((await bump(env.DB, day, `u:${who.id}`)) > perPerson) {
      return json({ error: `You’ve used today’s ${perPerson} listens. GymSync works again tomorrow.`, code: 'daily_limit', scope: 'person' }, 429);
    }
    const all = await bump(env.DB, day, '*');
    if (all === 1) await env.DB.prepare('DELETE FROM usage WHERE day < ?').bind(utcDay(nowMs - 30 * 86_400_000)).run();
    if (all > total) {
      return json({ error: 'GymSync has reached its limit for today. It works again tomorrow.', code: 'daily_limit', scope: 'total' }, 429);
    }
    return null;
  } catch (e) {
    return json({ error: `GymSync couldn’t check today’s listening limit (${e.message}). Try again in a minute.`, code: 'limit_check_failed' }, 503);
  }
}

async function usageInfo(env, who, nowMs = Date.now()) {
  if (!env.DB) return { limits: false };
  const { perPerson, total } = limitsOf(env);
  const day = utcDay(nowMs);
  try {
    await ensureTable(env.DB);
    // Refused attempts are counted too, so cap what's shown at the limit.
    return who.owner
      ? { limits: true, perPerson, total, everyoneToday: Math.min(total, await readCount(env.DB, day, '*')) }
      : { limits: true, perPerson, total, youToday: Math.min(perPerson, await readCount(env.DB, day, `u:${who.id}`)) };
  } catch (e) {
    return { limits: true, perPerson, total, error: e.message };
  }
}

// GET /api/config: public info the page needs before anything else.
// `country` is where the phone is connecting from (Cloudflare knows it from the IP address).
// Spotify needs it to pick versions of songs that play in your country, and
// Personal-tier Spotify apps can't read the country from your account.
export function handleConfig(env, request) {
  return json({
    spotifyClientId: String(env.SPOTIFY_CLIENT_ID || '').trim() || null,
    passwordConfigured: Boolean(String(env.APP_PASSWORD || '').trim()),
    ownApps: Boolean(env.DB), // people may use their own Spotify app (daily limits are on)
    country: request?.cf?.country || null,
  });
}

// POST /api/status: setup check. Says which keys are present, never their values.
export async function handleStatus(request, env) {
  const { who, response } = await authorize(request, env);
  if (response) return response;
  const host = cleanHost(env.ACR_HOST);
  return json({
    ok: true,
    user: who.owner ? 'owner' : who.name,
    usage: await usageInfo(env, who),
    providers: providerOrder(env),
    acrcloud: {
      configured: acrConfigured(env),
      host: Boolean(host),
      hostLooksRight: /^identify-[a-z0-9-]+\.acrcloud\.(com|cn)$/i.test(host),
      accessKey: Boolean(String(env.ACR_ACCESS_KEY || '').trim()),
      accessSecret: Boolean(String(env.ACR_ACCESS_SECRET || '').trim()),
    },
    audd: { configured: auddConfigured(env) },
    spotifyClientId: Boolean(String(env.SPOTIFY_CLIENT_ID || '').trim()),
  });
}

// POST /api/identify: body = WAV audio, header x-clip-ms = clip length in ms.
export async function handleIdentify(request, env, fetchImpl = fetch) {
  const { who, response } = await authorize(request, env);
  if (response) return response;

  const audio = await request.arrayBuffer();
  if (!audio.byteLength) return json({ error: 'No audio received.', code: 'empty' }, 400);
  if (audio.byteLength > MAX_AUDIO_BYTES) return json({ error: 'Audio clip is too large.', code: 'too_large' }, 413);
  const overLimit = await countListen(env, who);
  if (overLimit) return overLimit;
  const clipMs = Number(request.headers.get('x-clip-ms')) || null;
  const contentType = request.headers.get('content-type') || 'audio/wav';

  const started = Date.now();
  try {
    const result = await identify({ audio, contentType, clipMs, env, fetchImpl });
    return json({ ...result, serverMs: Date.now() - started });
  } catch (e) {
    if (e instanceof ProviderError) {
      const status = e.code === 'not_configured' ? 500 : 502;
      return json({ error: e.message, code: e.code, provider: e.provider }, status);
    }
    return json({ error: `Recognition failed: ${e?.message || e}`, code: 'internal' }, 500);
  }
}
