// Pure logic: comparing songs, picking the right Spotify track, timing maths
// and deciding when to listen next. No browser APIs here, so it is unit-tested.

// ---------- text matching ----------

export function norm(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

// Words that mark "the same song, different packaging" (feat. credits, remasters, radio edits...).
const PACKAGING = /\b(feat|ft|featuring|with|remaster|remastered|version|edit|radio|mono|stereo|explicit|clean|single|bonus|deluxe|from)\b/i;

export function coreTitle(title) {
  let s = String(title || '');
  s = s.replace(/[([]([^)\]]*)[)\]]/g, (m, inner) => (PACKAGING.test(inner) ? ' ' : m));
  s = s.replace(/\s[-–—]\s(.*)$/, (m, rest) => (PACKAGING.test(rest) ? '' : m));
  return norm(s);
}

function artistList(a) {
  if (!a) return [];
  const arr = Array.isArray(a) ? a : [a];
  return arr.map((x) => norm(typeof x === 'string' ? x : x?.name)).filter(Boolean);
}

function artistsOverlap(a, b) {
  const x = artistList(a);
  const y = artistList(b);
  return x.some((p) => y.some((q) => p === q || p.includes(q) || q.includes(p)));
}

// Is recognition result `b` the same song as `a`? (used to decide whether the gym changed songs)
export function sameSong(a, b) {
  if (!a || !b) return false;
  if (a.acrid && b.acrid && a.acrid === b.acrid) return true;
  if (a.isrc && b.isrc && a.isrc.toUpperCase() === b.isrc.toUpperCase()) return true;
  if (a.spotifyId && b.spotifyId && a.spotifyId === b.spotifyId) return true;
  const ta = coreTitle(a.title);
  if (!ta || ta !== coreTitle(b.title)) return false;
  return artistsOverlap(a.artists, b.artists);
}

// ---------- choosing the Spotify track ----------

export function scoreCandidate(track, rec) {
  if (!track) return -Infinity;
  let s = 0;
  const t1 = coreTitle(rec.title);
  const t2 = coreTitle(track.name);
  if (t1 && t2) {
    if (t1 === t2) s += 50;
    else if (t1.includes(t2) || t2.includes(t1)) s += 30;
  }
  if (artistsOverlap(rec.artists, track.artists)) s += 30;
  if (rec.durationMs && track.duration_ms) {
    const d = Math.abs(rec.durationMs - track.duration_ms);
    if (d < 1500) s += 25;
    else if (d < 4000) s += 15;
    else if (d < 10000) s += 5;
    else s -= 10;
  }
  const isrc = track.external_ids?.isrc;
  if (rec.isrc && isrc && isrc.toUpperCase() === rec.isrc.toUpperCase()) s += 40;
  if (track.is_playable === false) s -= 1000;
  return s;
}

export function pickBest(candidates, rec, minScore) {
  let best = null;
  let bestScore = -Infinity;
  for (const c of candidates || []) {
    const sc = scoreCandidate(c, rec);
    if (sc > bestScore) {
      best = c;
      bestScore = sc;
    }
  }
  return best && bestScore >= minScore ? best : null;
}

// Spotify search query helpers. Quotes inside field filters would break the query.
const q = (s) => String(s || '').replace(/["]/g, '').trim();
export function searchQueries(rec) {
  const out = [];
  const artist = q(Array.isArray(rec.artists) ? rec.artists[0] : rec.artists);
  const title = q(rec.title);
  const plainTitle = q(String(rec.title || '').replace(/[([][^)\]]*[)\]]/g, ' ').replace(/\s[-–—]\s.*$/, ''));
  if (title && artist) out.push({ q: `track:"${plainTitle || title}" artist:"${artist}"`, minScore: 60 });
  if (title) out.push({ q: `${plainTitle || title} ${artist}`.trim(), minScore: 60 });
  return out;
}

// ---------- timing ----------

// anchor = { positionMs, atMs }: the gym song was at positionMs at local time atMs (performance.now()).
export function gymPositionAt(anchor, nowMs) {
  return anchor.positionMs + (nowMs - anchor.atMs);
}

// Where to start Spotify so it lines up with the gym.
//   syncAdjustMs: user fine-tune (positive = Spotify further ahead, e.g. to cover Bluetooth delay)
//   leadMs:       how long Spotify takes to actually start after we ask it to
// Returns null if the song is (almost) over: better to wait for the next one.
export function playTarget({ anchor, nowMs, syncAdjustMs = 0, leadMs = 0, durationMs = null }) {
  const pos = Math.round(gymPositionAt(anchor, nowMs) + syncAdjustMs + leadMs);
  if (durationMs && pos > durationMs - 2500) return null;
  return Math.max(0, pos);
}

export function msUntilSongEnd(anchor, nowMs, durationMs) {
  if (!anchor || !durationMs) return null;
  return durationMs - gymPositionAt(anchor, nowMs);
}

// When should the next listen start?
//   mode 'interval': every intervalMs, but also just after the current song should end.
//   mode 'songend':  only just after the current song should end (fewer interruptions);
//                    falls back to intervalMs when no song is known or the end has passed.
export function nextCheckDelay({ mode, intervalMs, msSinceLastStart = 0, songRemainingMs = null, minGapMs = 2500, endPadMs = 4000 }) {
  const regular = Math.max(minGapMs, intervalMs - msSinceLastStart);
  const endCheck = songRemainingMs !== null && songRemainingMs > 0 ? Math.max(minGapMs, songRemainingMs + endPadMs) : null;
  if (mode === 'songend') return endCheck ?? regular;
  return endCheck !== null ? Math.min(regular, endCheck) : regular;
}

// ---------- formatting ----------

export function fmtTime(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '–:––';
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function fmtSigned(ms) {
  const sign = ms > 0 ? '+' : ms < 0 ? '−' : '±';
  return `${sign}${(Math.abs(ms) / 1000).toFixed(2)} s`;
}
