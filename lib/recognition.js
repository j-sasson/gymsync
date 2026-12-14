// Song recognition providers (runs on the server, inside a Cloudflare Pages Function).
//
// Every provider returns the same normalized shape:
//   { matched: true, provider, title, artists: [..], album, durationMs,
//     positionAtClipEndMs, positionSource, isrc, spotifyId, acrid, score }
// or
//   { matched: false, provider, reason }
//
// positionAtClipEndMs = how far into the song the gym was at the moment the
// phone STOPPED recording. The phone adds the time that has passed since then.

export class ProviderError extends Error {
  constructor(message, { code = null, provider = null, retryWithNext = false } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.provider = provider;
    // true when another provider (if configured) is worth trying, e.g. quota used up.
    this.retryWithNext = retryWithNext;
  }
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const firstOf = (v) => (Array.isArray(v) ? v[0] : v);

// ---------- provider selection ----------

export function cleanHost(host) {
  return String(host || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '');
}

export function acrConfigured(env) {
  return Boolean(cleanHost(env.ACR_HOST) && String(env.ACR_ACCESS_KEY || '').trim() && String(env.ACR_ACCESS_SECRET || '').trim());
}

export function auddConfigured(env) {
  return Boolean(String(env.AUDD_API_TOKEN || '').trim());
}

// Order in which providers are tried. ACRCloud first (millisecond-precise
// position), AudD as an optional backup. RECOGNITION_PROVIDER=audd flips it.
export function providerOrder(env) {
  const order = [];
  if (acrConfigured(env)) order.push('acrcloud');
  if (auddConfigured(env)) order.push('audd');
  if (String(env.RECOGNITION_PROVIDER || '').toLowerCase() === 'audd' && order.length === 2) order.reverse();
  return order;
}

// ---------- ACRCloud ----------

export async function hmacSha1Base64(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
  let bin = '';
  for (const b of sig) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function acrStringToSign(accessKey, timestamp) {
  return ['POST', '/v1/identify', accessKey, 'audio', '1', String(timestamp)].join('\n');
}

const ACR_ERRORS = {
  2004: 'The clip could not be fingerprinted (too quiet or too short).',
  3001: 'ACRCloud rejected the Access Key. Check ACR_ACCESS_KEY in Cloudflare.',
  3002: 'ACRCloud had a server error. It will retry on the next check.',
  3003: 'ACRCloud says your usage limit is reached (free trial over or quota used up). Check billing in the ACRCloud console.',
  3006: 'ACRCloud rejected the request parameters.',
  3014: 'ACRCloud rejected the signature. Check ACR_ACCESS_SECRET (and that ACR_HOST belongs to the same project).',
  3015: 'ACRCloud: too many requests per second. It will retry on the next check.',
};

export function parseACR(data, clipMs) {
  const code = data?.status?.code;
  if (code === 1001) return { matched: false, provider: 'acrcloud', reason: 'no_match' };
  if (code === 2004) return { matched: false, provider: 'acrcloud', reason: 'bad_audio' };
  if (code !== 0) {
    const msg = ACR_ERRORS[code] || `ACRCloud error ${code ?? '?'}: ${data?.status?.msg || 'unknown error'}`;
    throw new ProviderError(msg, { code, provider: 'acrcloud', retryWithNext: code === 3003 || code === 3002 });
  }
  const m = data?.metadata?.music?.[0];
  if (!m) return { matched: false, provider: 'acrcloud', reason: 'no_music' };

  const durationMs = isNum(m.duration_ms) ? m.duration_ms : null;
  let positionAtClipEndMs = null;
  let positionSource = null;

  // Best: the exact alignment between the clip and the reference recording.
  // position at clip end = where the match ended in the song + clip time left after the match.
  if (isNum(m.db_end_time_offset_ms) && isNum(m.sample_end_time_offset_ms) && m.db_end_time_offset_ms > 0 && m.sample_end_time_offset_ms > 0 && isNum(clipMs) && clipMs > 0) {
    const p = m.db_end_time_offset_ms + Math.max(0, clipMs - m.sample_end_time_offset_ms);
    if (p >= 0 && (!durationMs || p <= durationMs + 5000)) {
      positionAtClipEndMs = p;
      positionSource = 'alignment';
    }
  }
  if (positionAtClipEndMs === null && isNum(m.play_offset_ms)) {
    positionAtClipEndMs = m.play_offset_ms;
    positionSource = 'play_offset';
  }
  if (positionAtClipEndMs === null) return { matched: false, provider: 'acrcloud', reason: 'no_position' };

  const sp = firstOf(m.external_metadata?.spotify);
  const isrc = firstOf(m.external_ids?.isrc) || null;
  return {
    matched: true,
    provider: 'acrcloud',
    title: m.title || '',
    artists: (m.artists || []).map((a) => a?.name).filter(Boolean),
    album: m.album?.name || '',
    durationMs,
    positionAtClipEndMs: Math.round(positionAtClipEndMs),
    positionSource,
    isrc: isrc ? String(isrc).toUpperCase() : null,
    spotifyId: sp?.track?.id || null,
    acrid: m.acrid || null,
    score: isNum(m.score) ? m.score : null,
  };
}

export async function identifyACR({ audio, contentType, clipMs, env, fetchImpl = fetch }) {
  const host = cleanHost(env.ACR_HOST);
  const accessKey = String(env.ACR_ACCESS_KEY).trim();
  const secret = String(env.ACR_ACCESS_SECRET).trim();
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = await hmacSha1Base64(secret, acrStringToSign(accessKey, timestamp));

  const form = new FormData();
  form.append('access_key', accessKey);
  form.append('sample_bytes', String(audio.byteLength));
  form.append('sample', new Blob([audio], { type: contentType || 'audio/wav' }), 'sample.wav');
  form.append('timestamp', String(timestamp));
  form.append('signature', signature);
  form.append('data_type', 'audio');
  form.append('signature_version', '1');

  let res;
  try {
    res = await fetchImpl(`https://${host}/v1/identify`, { method: 'POST', body: form });
  } catch (e) {
    throw new ProviderError(`Could not reach ACRCloud at ${host}. Check ACR_HOST.`, { provider: 'acrcloud', retryWithNext: true });
  }
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ProviderError(`ACRCloud sent an unexpected reply (HTTP ${res.status}). Check ACR_HOST.`, { provider: 'acrcloud', retryWithNext: true });
  }
  return parseACR(data, clipMs);
}

// ---------- AudD (optional backup) ----------

export function parseTimecode(tc) {
  if (typeof tc !== 'string' || !/^\d+(:\d+){1,2}$/.test(tc.trim())) return null;
  return tc.trim().split(':').reduce((acc, part) => acc * 60 + Number(part), 0);
}

export function parseAudD(data, clipMs) {
  if (data?.status === 'error') {
    const code = data?.error?.error_code ?? null;
    const msg = data?.error?.error_message || 'unknown error';
    throw new ProviderError(`AudD error ${code ?? ''}: ${msg}`.trim(), { code, provider: 'audd', retryWithNext: true });
  }
  const r = data?.result;
  if (!r) return { matched: false, provider: 'audd', reason: 'no_match' };
  const tcSec = parseTimecode(r.timecode);
  if (tcSec === null) return { matched: false, provider: 'audd', reason: 'no_position' };
  const sp = r.spotify || null;
  // AudD's timecode is whole seconds for where the clip sits in the song.
  // Treat it as the clip's start, add half a second to centre the rounding.
  const positionAtClipEndMs = Math.round(tcSec * 1000 + 500 + (isNum(clipMs) ? clipMs : 0));
  const artists = sp?.artists?.length ? sp.artists.map((a) => a.name).filter(Boolean) : String(r.artist || '').split(/\s*(?:,|&| feat\.? | ft\.? )\s*/i).filter(Boolean);
  const isrc = sp?.external_ids?.isrc || r.isrc || null;
  return {
    matched: true,
    provider: 'audd',
    title: r.title || sp?.name || '',
    artists,
    album: r.album || sp?.album?.name || '',
    durationMs: isNum(sp?.duration_ms) ? sp.duration_ms : null,
    positionAtClipEndMs,
    positionSource: 'timecode',
    isrc: isrc ? String(isrc).toUpperCase() : null,
    spotifyId: sp?.id || null,
    acrid: null,
    score: null,
  };
}

export async function identifyAudD({ audio, contentType, clipMs, env, fetchImpl = fetch }) {
  const form = new FormData();
  form.append('api_token', String(env.AUDD_API_TOKEN).trim());
  form.append('return', 'spotify');
  form.append('file', new Blob([audio], { type: contentType || 'audio/wav' }), 'sample.wav');
  let res;
  try {
    res = await fetchImpl('https://api.audd.io/', { method: 'POST', body: form });
  } catch {
    throw new ProviderError('Could not reach AudD.', { provider: 'audd', retryWithNext: true });
  }
  let data;
  try {
    data = await res.json();
  } catch {
    throw new ProviderError(`AudD sent an unexpected reply (HTTP ${res.status}).`, { provider: 'audd', retryWithNext: true });
  }
  return parseAudD(data, clipMs);
}

// ---------- run providers in order ----------

const RUNNERS = { acrcloud: identifyACR, audd: identifyAudD };

export async function identify({ audio, contentType, clipMs, env, fetchImpl = fetch }) {
  const order = providerOrder(env);
  if (!order.length) {
    throw new ProviderError('No song-recognition keys are set. Add ACR_HOST, ACR_ACCESS_KEY and ACR_ACCESS_SECRET in Cloudflare.', { code: 'not_configured' });
  }
  let lastError = null;
  for (const name of order) {
    try {
      return await RUNNERS[name]({ audio, contentType, clipMs, env, fetchImpl });
    } catch (e) {
      lastError = e;
      if (!(e instanceof ProviderError) || !e.retryWithNext) throw e;
    }
  }
  throw lastError;
}
