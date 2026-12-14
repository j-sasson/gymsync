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

// Returns a Response when the request must be rejected, otherwise null.
export function checkPassword(request, env) {
  const expected = String(env.APP_PASSWORD || '').trim();
  if (!expected) {
    return json({ error: 'APP_PASSWORD is not set in Cloudflare yet (Settings → Variables and Secrets). Add it, then redeploy.', code: 'no_password_configured' }, 500);
  }
  const given = (request.headers.get('x-gymsync-password') || '').trim();
  if (!given || !safeEqual(given, expected)) {
    return json({ error: 'Wrong app password.', code: 'bad_password' }, 401);
  }
  return null;
}

// GET /api/config: public info the page needs before anything else.
// `country` is where the phone is connecting from (Cloudflare knows it from the IP address).
// Spotify needs it to pick versions of songs that play in your country, and
// Personal-tier Spotify apps can't read the country from your account.
export function handleConfig(env, request) {
  return json({
    spotifyClientId: String(env.SPOTIFY_CLIENT_ID || '').trim() || null,
    passwordConfigured: Boolean(String(env.APP_PASSWORD || '').trim()),
    country: request?.cf?.country || null,
  });
}

// POST /api/status: setup check. Says which keys are present, never their values.
export function handleStatus(request, env) {
  const rejected = checkPassword(request, env);
  if (rejected) return rejected;
  const host = cleanHost(env.ACR_HOST);
  return json({
    ok: true,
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
  const rejected = checkPassword(request, env);
  if (rejected) return rejected;

  const audio = await request.arrayBuffer();
  if (!audio.byteLength) return json({ error: 'No audio received.', code: 'empty' }, 400);
  if (audio.byteLength > MAX_AUDIO_BYTES) return json({ error: 'Audio clip is too large.', code: 'too_large' }, 413);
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
