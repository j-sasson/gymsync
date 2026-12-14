// End-to-end check of the sync loop in Chromium, with a fake microphone and
// mocked recognition + Spotify APIs. Needs Playwright:  PW_CHANNEL=chromium node tests/browser.e2e.mjs
// (DEBUG=1 also prints the page's console.)
// (Not part of `npm test`; it takes about a minute.)

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
const SHOTS = process.env.SHOTS_DIR || null;

function serve() {
  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    try {
      const body = await readFile(join(ROOT, path === '/' ? 'index.html' : path));
      res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'text/html' });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

const TRACK_A = { id: 'trackA', uri: 'spotify:track:trackA', name: 'Blinding Lights', duration_ms: 200_000, artists: [{ name: 'The Weeknd' }], album: { images: [] } };
const TRACK_B = { id: 'trackB', uri: 'spotify:track:trackB', name: 'Levitating', duration_ms: 203_000, artists: [{ name: 'Dua Lipa' }], album: { images: [] }, external_ids: { isrc: 'GBAHT2000942' } };

async function scenario({ mode, gym, player, devicesEmptyFirst = false, userAgent, refuseAfterListenMs = 0, nudgeAtMs = null, friend = false, waitMs, check }) {
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}/`;
  // PW_CHANNEL=chromium uses full Chromium: Playwright's default headless shell can stall the audio timers.
  const browser = await chromium.launch({ ...(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {}), args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: SHOTS ? 2 : 1, ...(userAgent ? { userAgent } : {}) });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  if (process.env.DEBUG) page.on('console', (m) => console.log('  [page]', m.text()));

  const t0 = Date.now();
  const plays = [];
  const pauses = [];
  const seeks = [];
  let identifyCalls = 0;
  let lastIdentifyAt = -Infinity;
  let deviceCalls = 0;

  await context.addInitScript(
    ([m, f]) => {
      // friend: no app password, only the GymSync login handed out when they connected Spotify
      localStorage.setItem('gymsync.settings', JSON.stringify({ password: f ? '' : 'pw', clipSec: 3, intervalSec: 10, mode: m, leadMs: 500 }));
      localStorage.setItem('gymsync.spotify', JSON.stringify({ accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3_600_000, ...(f ? { session: 'friend-session' } : {}) }));
    },
    [mode, friend],
  );
  await page.route('**/api/config', (r) => r.fulfill({ json: { spotifyClientId: 'cid', passwordConfigured: true } }));
  await page.route('**/api/identify', async (r) => {
    identifyCalls++;
    const h = r.request().headers();
    if (friend) {
      assert.equal(h['x-gymsync-session'], 'friend-session', 'a friend sends their GymSync login');
      assert.equal(h['x-gymsync-password'], undefined, 'a friend sends no password');
    } else {
      assert.equal(h['x-gymsync-password'], 'pw');
    }
    const body = r.request().postDataBuffer();
    assert.equal(body.subarray(0, 4).toString(), 'RIFF', 'clip is a WAV file');
    // The "gym" decides what is playing; position = where the song is right now (clip just ended).
    lastIdentifyAt = Date.now() - t0;
    const answer = gym(identifyCalls, lastIdentifyAt);
    await r.fulfill(answer.httpStatus ? { status: answer.httpStatus, json: answer } : { json: answer });
  });
  await page.route('https://api.spotify.com/v1/**', async (r) => {
    const url = new URL(r.request().url());
    const p = url.pathname.replace('/v1', '');
    const method = r.request().method();
    if (p === '/me') return r.fulfill({ json: { display_name: 'Tester' } });
    if (p === '/me/player/devices') {
      deviceCalls++;
      const devices = devicesEmptyFirst && deviceCalls === 1 ? [] : [{ id: 'iphone', name: 'iPhone', type: 'Smartphone', is_active: false }];
      return r.fulfill({ json: { devices } });
    }
    if (p === '/tracks/trackA') return r.fulfill({ json: TRACK_A });
    if (p === '/search') {
      assert.equal(url.searchParams.get('q'), 'isrc:GBAHT2000942');
      assert.ok(Number(url.searchParams.get('limit')) <= 10);
      return r.fulfill({ json: { tracks: { items: [TRACK_B] } } });
    }
    if (p === '/me/player/play' && method === 'PUT') {
      // Like Spotify: without a device_id it needs an active device, and there is none in these tests.
      if (!url.searchParams.get('device_id')) return r.fulfill({ status: 404, json: { error: { status: 404, message: 'Player command failed: No active device found', reason: 'NO_ACTIVE_DEVICE' } } });
      // Like an iPhone whose Safari still holds the audio for a while after the mic closed.
      if (Date.now() - t0 - lastIdentifyAt < refuseAfterListenMs) return r.fulfill({ status: 404, json: { error: { status: 404, message: 'Device not found' } } });
      plays.push({ at: Date.now() - t0, device: url.searchParams.get('device_id'), ...JSON.parse(r.request().postData()) });
      return r.fulfill({ status: 204, body: '' });
    }
    if (p === '/me/player/seek' && method === 'PUT') {
      seeks.push({ at: Date.now() - t0, position_ms: Number(url.searchParams.get('position_ms')) });
      return r.fulfill({ status: 204, body: '' });
    }
    if (p === '/me/player/pause' && method === 'PUT') {
      pauses.push({ at: Date.now() - t0 });
      return r.fulfill({ status: 204, body: '' });
    }
    if (p === '/me/player' && method === 'GET') return r.fulfill({ json: player(plays, Date.now() - t0, pauses, seeks) });
    return r.fulfill({ status: 404, json: { error: { status: 404, message: 'unexpected ' + p } } });
  });

  await page.goto(base);
  await page.click('#startBtn');
  if (nudgeAtMs !== null) {
    await page.waitForTimeout(nudgeAtMs);
    await page.click('#nudgeFwd'); // "Spotify is behind": +0.25 s
    await page.waitForTimeout(waitMs - nudgeAtMs);
  } else {
    await page.waitForTimeout(waitMs);
  }
  const ui = await page.evaluate(() => ({
    title: document.getElementById('nowTitle').textContent,
    sync: document.getElementById('syncLine').textContent,
    state: document.getElementById('stateText').textContent,
    extra: document.getElementById('stateExtra').textContent,
    banner: document.getElementById('banner').hidden ? null : document.getElementById('bannerText').textContent,
    log: [...document.querySelectorAll('#log li')].map((li) => li.textContent).reverse(),
  }));
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `main-${mode}.png`) });
  if (await page.isVisible('#stopBtn')) await page.click('#stopBtn');
  if (SHOTS) {
    await page.click('#openSetup');
    await page.screenshot({ path: join(SHOTS, 'setup.png'), fullPage: false });
  }
  await browser.close();
  server.close();
  assert.deepEqual(errors, [], 'no page errors');
  check({ plays, pauses, seeks, ui, identifyCalls });
  return { plays, ui };
}

// Song A started 60 s before the test; song B starts at t = 25 s.
const gymSong = (call, elapsed) => {
  if (elapsed < 25_000) return { matched: true, provider: 'acrcloud', title: 'Blinding Lights', artists: ['The Weeknd'], durationMs: 200_040, positionAtClipEndMs: 60_000 + elapsed, positionSource: 'alignment', isrc: 'USUG11904206', spotifyId: 'trackA', acrid: 'acrA' };
  return { matched: true, provider: 'acrcloud', title: 'Levitating', artists: ['Dua Lipa'], durationMs: 203_000, positionAtClipEndMs: elapsed - 25_000, positionSource: 'alignment', isrc: 'GBAHT2000942', spotifyId: null, acrid: 'acrB' };
};
const inSyncPlayer = (plays, elapsed) => {
  const last = plays.at(-1);
  return { is_playing: true, progress_ms: last.position_ms + (elapsed - last.at), item: { ...(last.uris[0].endsWith('A') ? TRACK_A : TRACK_B) } };
};

console.log('Scenario 1 (a friend, no password): no device at first, then in sync, then the gym changes song');
await scenario({
  friend: true,
  mode: 'interval',
  gym: gymSong,
  player: inSyncPlayer,
  devicesEmptyFirst: true,
  waitMs: 42_000,
  check({ plays, ui, identifyCalls }) {
    console.log(ui.log.join('\n'));
    console.log('plays:', plays);
    assert.ok(ui.log.some((l) => l.includes('on try 2')), 'retried when Spotify listed no device at first, instead of giving up');
    assert.ok(plays.length >= 2, 'played A (after the device appeared) and then B');
    const a = plays[0];
    assert.deepEqual(a.uris, ['spotify:track:trackA']);
    assert.equal(a.device, 'iphone');
    const expectedA = 60_000 + a.at + 500; // gym position at the moment of the call + 0.5 s head start
    assert.ok(Math.abs(a.position_ms - expectedA) < 400, `A starts in sync (got ${a.position_ms}, expected ≈${expectedA})`);
    const b = plays.find((p) => p.uris[0] === 'spotify:track:trackB');
    assert.ok(b, 'switched to B when the gym changed songs');
    const expectedB = b.at - 25_000 + 500;
    assert.ok(Math.abs(b.position_ms - expectedB) < 400, `B starts in sync (got ${b.position_ms}, expected ≈${expectedB})`);
    assert.equal(plays.filter((p) => p.uris[0] === 'spotify:track:trackA').length, 1, 'no needless restarts while A stayed in sync');
    assert.equal(ui.title, 'Levitating');
    assert.ok(identifyCalls >= 4);
  },
});

console.log('\nScenario 2: the iPhone pauses Spotify while the mic listens');
await scenario({
  mode: 'auto',
  gym: (call, elapsed) => gymSong(call, Math.min(elapsed, 20_000)) && { ...gymSong(call, 0), positionAtClipEndMs: 60_000 + elapsed },
  player: (plays, elapsed) => ({ is_playing: false, progress_ms: plays.at(-1).position_ms + 3_000, item: TRACK_A }),
  waitMs: 30_000, // this fake Spotify never reports playing, so each start-position check waits its full 6 s
  check({ plays, ui }) {
    console.log(ui.log.join('\n'));
    assert.ok(ui.log.some((l) => l.includes('paused Spotify while the mic listened')), 'mic pause detected');
    assert.ok(plays.length >= 2, 'Spotify was restarted after the pause');
    const resume = plays[1];
    const expected = 60_000 + resume.at + 500;
    assert.ok(Math.abs(resume.position_ms - expected) < 400, `restarted at the gym's position (got ${resume.position_ms}, expected ≈${expected})`);
    const secs = Number((ui.extra.match(/(\d+) s/) || [])[1]);
    assert.ok(secs > 60, `switched to listening near the song end (next listen in ${ui.extra})`);
  },
});

console.log('\nScenario 3: iPhone — Spotify plays each song through, GymSync pauses it only at the song change');
// Song A ends at t = 15 s (position 185 s of 200 s at t = 0); song B starts then.
const changingGym = (call, elapsed) =>
  elapsed < 15_000
    ? { ...gymSong(call, 0), positionAtClipEndMs: 185_000 + elapsed }
    : { ...gymSong(call, 30_000), positionAtClipEndMs: elapsed - 15_000 };
await scenario({
  mode: 'auto',
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1',
  gym: changingGym,
  player: (plays, elapsed, pauses) => {
    const last = plays.at(-1);
    if (!last) return null; // nothing playing yet
    const paused = pauses.length && pauses.at(-1).at > last.at;
    return { is_playing: !paused, progress_ms: last.position_ms + (elapsed - last.at), item: last.uris[0].endsWith('A') ? TRACK_A : TRACK_B, device: { id: 'iphone' } };
  },
  waitMs: 27_000,
  check({ plays, pauses, seeks, ui, identifyCalls }) {
    console.log(ui.log.join('\n'));
    console.log('plays:', plays, 'pauses:', pauses, 'seeks:', seeks, 'listens:', identifyCalls);
    assert.equal(seeks.length, 2, 'on iPhone the position is set once more after each song starts');
    for (const sk of seeks) {
      const song = sk.at < 15_000 ? 185_000 + sk.at : sk.at - 15_000;
      assert.ok(Math.abs(sk.position_ms - (song + 500)) < 400, `re-set to the gym's position (got ${sk.position_ms}, expected ≈${song + 500})`);
    }
    const a = plays[0];
    assert.deepEqual(a.uris, ['spotify:track:trackA']);
    const expectedA = 185_000 + a.at + 500;
    assert.ok(Math.abs(a.position_ms - expectedA) < 400, `A starts in sync (got ${a.position_ms}, expected ≈${expectedA})`);
    assert.equal(identifyCalls, 2, 'listened only twice: at Start and when A should end (no listening mid-song)');
    assert.equal(pauses.length, 1, 'paused Spotify once, before listening at the song change');
    assert.ok(pauses[0].at > 15_000 && pauses[0].at < 18_000, `paused right after A should end (at ${pauses[0].at} ms)`);
    const b = plays.find((pl) => pl.uris[0] === 'spotify:track:trackB');
    assert.ok(b && b.at > pauses[0].at, 'started B after listening');
    const expectedB = b.at - 15_000 + 500;
    assert.ok(Math.abs(b.position_ms - expectedB) < 400, `B starts in sync (got ${b.position_ms}, expected ≈${expectedB})`);
    assert.ok(b.at - pauses[0].at < 6_000, `short gap at the song change (${b.at - pauses[0].at} ms with a 3 s clip)`);
    assert.equal(ui.title, 'Levitating');
  },
});

console.log('\nScenario 4: iPhone whose Spotify refuses to play for 6 s after each listen');
await scenario({
  mode: 'auto',
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1',
  gym: (call, elapsed) => ({ ...gymSong(call, 0), positionAtClipEndMs: 60_000 + elapsed }),
  player: () => null,
  refuseAfterListenMs: 6_000,
  waitMs: 20_000,
  check({ plays, ui }) {
    console.log(ui.log.join('\n'));
    assert.equal(plays.length, 1, 'Spotify started once it accepted');
    const a = plays[0];
    const expectedA = 60_000 + a.at + 500;
    assert.ok(Math.abs(a.position_ms - expectedA) < 400, `still in sync after waiting (got ${a.position_ms}, expected ≈${expectedA})`);
    assert.ok(ui.log.some((l) => /on try 5 \(\d+\.\d s after the first\)/.test(l)), 'kept trying and logged when Spotify accepted');
  },
});

console.log('\nScenario 5: Spotify ignores the start position and plays from 0:00; then fine-tune +0.25 s');
await scenario({
  mode: 'auto',
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1',
  gym: (call, elapsed) => ({ ...gymSong(call, 0), positionAtClipEndMs: 60_000 + elapsed }),
  player: (plays, elapsed, pauses, seeks) => {
    const last = plays.at(-1);
    if (!last) return null;
    const seek = seeks.at(-1);
    const progress = seek && seek.at > last.at ? seek.position_ms + (elapsed - seek.at) : elapsed - last.at; // started at 0:00
    return { is_playing: true, progress_ms: progress, item: TRACK_A, device: { id: 'iphone' } };
  },
  nudgeAtMs: 9_000,
  waitMs: 13_000,
  check({ plays, seeks, ui }) {
    console.log(ui.log.join('\n'));
    assert.equal(plays.length, 1, 'never restarted the song (fine-tune jumps instead)');
    assert.equal(seeks.length, 2, 'moved Spotify once after the start, once for the fine-tune');
    const expected = 60_000 + seeks[0].at + 500;
    assert.ok(Math.abs(seeks[0].position_ms - expected) < 400, `moved to the gym's position (got ${seeks[0].position_ms}, expected ≈${expected})`);
    assert.ok(ui.log.some((l) => l.includes('Moved it to the right spot')), 'reported the fix');
    const expectedNudge = 60_000 + seeks[1].at + 500 + 250;
    assert.ok(Math.abs(seeks[1].position_ms - expectedNudge) < 400, `fine-tune jumped 0.25 s ahead (got ${seeks[1].position_ms}, expected ≈${expectedNudge})`);
    assert.ok(ui.log.some((l) => l.includes('Fine-tune is now +0.25 s')), 'fine-tune logged');
  },
});

// ---------- a friend comes back from Spotify's login page ----------
async function loginScenario({ loginResponse, expect }) {
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch({ ...(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {}) });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await context.addInitScript(() => {
    if (!sessionStorage.getItem('seeded')) {
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem('gymsync.pkce', JSON.stringify({ verifier: 'the-verifier', state: 'st8' }));
    }
  });
  let loginBody = null;
  await page.route('**/api/config', (r) => r.fulfill({ json: { spotifyClientId: 'cid', passwordConfigured: true, country: 'GB' } }));
  await page.route('**/api/login', (r) => {
    loginBody = r.request().postDataJSON();
    return r.fulfill(loginResponse);
  });
  await page.route('**/api/status', (r) => {
    const h = r.request().headers();
    return h['x-gymsync-session'] === 'friend-session'
      ? r.fulfill({ json: { ok: true, user: 'Alex', providers: ['acrcloud'], acrcloud: { configured: true }, audd: {} } })
      : r.fulfill({ status: 401, json: { error: 'Connect Spotify first (Setup → step 1).', code: 'login_needed' } });
  });
  await page.route('https://api.spotify.com/v1/me', (r) => r.fulfill({ json: { id: 'alex', display_name: 'Alex' } }));
  await page.goto(`${base}?code=c0de&state=st8`);
  await page.waitForTimeout(1500);
  const r4 = await page.locator('#r4').innerText();
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('gymsync.spotify') || 'null'));
  const address = page.url();
  await browser.close();
  server.close();
  assert.deepEqual(errors, []);
  assert.deepEqual(loginBody, { code: 'c0de', codeVerifier: 'the-verifier', redirectUri: base, clientId: 'cid' }, 'invited: the owner’s app');
  assert.ok(!address.includes('code='), 'login code removed from the address');
  expect({ r4, stored });
}

console.log('\nScenario 6: a friend connects Spotify (no password anywhere)');
await loginScenario({
  loginResponse: { json: { access_token: 'AT', refresh_token: 'RT', expires_in: 3600, scope: 'user-read-playback-state user-modify-playback-state user-read-currently-playing', session: 'friend-session', user: { id: 'alex', name: 'Alex' } } },
  expect({ r4, stored }) {
    console.log(r4);
    assert.equal(stored.session, 'friend-session', 'GymSync login kept on the phone');
    assert.equal(stored.accessToken, 'AT');
    assert.match(r4, /Connected as Alex/);
    assert.match(r4, /Access to GymSync’s song recognition/);
  },
});

console.log('\nScenario 7: someone the owner hasn’t added in Spotify');
await loginScenario({
  loginResponse: { status: 403, json: { error: 'Spotify hasn’t approved this account for this GymSync yet. Ask the owner to add your Spotify email in the Spotify dashboard (their app → User Management), then connect again.', code: 'not_registered' } },
  expect({ r4, stored }) {
    console.log(r4);
    assert.equal(stored, null, 'nothing stored');
    assert.match(r4, /hasn’t approved this account/);
  },
});

console.log('\nScenario 8: a friend reaches the daily limit mid-workout');
await scenario({
  friend: true,
  mode: 'interval',
  gym: (call, elapsed) =>
    call === 1
      ? gymSong(call, elapsed)
      : { httpStatus: 429, error: 'You’ve used today’s 300 listens. GymSync works again tomorrow.', code: 'daily_limit', scope: 'person' },
  player: inSyncPlayer,
  waitMs: 22_000,
  check({ plays, ui, identifyCalls }) {
    console.log(ui.log.join('\n'));
    assert.equal(plays.length, 1);
    assert.equal(identifyCalls, 2, 'stopped listening after the limit');
    assert.ok(ui.log.some((l) => l.includes('Stopped: daily limit reached.')), 'logged the stop');
    assert.match(ui.banner || '', /works again tomorrow/);
  },
});

// ---------- someone who wasn't invited uses their own Spotify app ----------
console.log('\nScenario 9: a stranger sets up their own Spotify app, logs in, and the login refreshes with it');
{
  const OWN = 'abcdef0123456789abcdef0123456789';
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch({ ...(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {}) });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let authorizeUrl = null;
  let loginBody = null;
  const refreshes = [];
  await page.route('**/api/config', (r) => r.fulfill({ json: { spotifyClientId: 'ownerclient', passwordConfigured: true, ownApps: true, country: 'GB' } }));
  await page.route('**/api/login', (r) => {
    loginBody = r.request().postDataJSON();
    return r.fulfill({ json: { access_token: 'AT', refresh_token: 'RT', expires_in: 3600, scope: 'user-read-playback-state user-modify-playback-state user-read-currently-playing', session: 'own-session', user: { id: 'sam', name: 'Sam' }, ownApp: true } });
  });
  await page.route('**/api/status', (r) =>
    r.fulfill({ json: { ok: true, user: 'Sam', providers: ['acrcloud'], usage: { limits: true, perPerson: 300, total: 1000, youToday: 12 } } }));
  await page.route('https://accounts.spotify.com/**', (r) => {
    const url = r.request().url();
    if (url.includes('/authorize')) {
      authorizeUrl = new URL(url);
      return r.fulfill({ contentType: 'text/html', body: '<p>Spotify login page</p>' });
    }
    refreshes.push(new URLSearchParams(r.request().postData()));
    return r.fulfill({ json: { access_token: 'AT2', expires_in: 3600 } });
  });
  await page.route('https://api.spotify.com/v1/me', (r) => r.fulfill({ json: { id: 'sam', display_name: 'Sam' } }));

  await page.goto(base);
  await page.click('#openSetup');
  assert.ok(await page.isVisible('#ownApp'), 'own-app section offered');
  await page.click('#ownApp summary');
  assert.equal(await page.locator('#ownRedirectUri').innerText(), base, 'shows the Redirect URI to paste');
  await page.fill('#ownClientId', 'my-client-secret-by-mistake');
  await page.click('#ownSave');
  assert.match(await page.locator('#rOwn').innerText(), /doesn’t look like a Client ID/);
  await page.fill('#ownClientId', ` ${OWN} `);
  await page.click('#ownSave');
  await page.waitForURL(/accounts\.spotify\.com/);
  assert.equal(authorizeUrl.searchParams.get('client_id'), OWN, 'logs in with their own app');

  await page.goto(`${base}?code=c0de&state=${authorizeUrl.searchParams.get('state')}`); // Spotify sends them back
  await page.waitForTimeout(1500);
  assert.equal(loginBody.clientId, OWN, 'server is told which app');
  const r4 = await page.locator('#r4').innerText();
  const rOwn = await page.locator('#rOwn').innerText();
  console.log(r4);
  console.log(rOwn);
  assert.match(r4, /Connected as Sam/);
  assert.match(r4, /Today: 12 of your 300 listens used/);
  assert.match(rOwn, /Using your own Spotify app \(Client ID …6789\)/);

  // An hour later the Spotify login is refreshed, with their app (not the owner's).
  await page.evaluate(() => {
    const t = JSON.parse(localStorage.getItem('gymsync.spotify'));
    localStorage.setItem('gymsync.spotify', JSON.stringify({ ...t, expiresAt: 0 }));
  });
  await page.click('#closeSetup');
  await page.click('#openSetup');
  await page.waitForTimeout(1000);
  assert.equal(refreshes.length, 1, 'refreshed once');
  assert.equal(refreshes[0].get('client_id'), OWN);

  await page.click('#ownClear');
  const after = await page.evaluate(() => ({ settings: JSON.parse(localStorage.getItem('gymsync.settings')), tokens: localStorage.getItem('gymsync.spotify') }));
  assert.equal(after.settings.ownClientId, '');
  assert.equal(after.tokens, null, 'logged out of the own-app login');
  await browser.close();
  server.close();
  assert.deepEqual(errors, []);
}

console.log('\nAll browser checks passed.');
