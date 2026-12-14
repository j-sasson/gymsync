// End-to-end check of the sync loop in Chromium, with a fake microphone and
// mocked recognition + Spotify APIs. Needs Playwright:  node tests/browser.e2e.mjs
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

async function scenario({ mode, gym, player, devicesEmptyFirst = false, waitMs, check }) {
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: SHOTS ? 2 : 1 });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  const t0 = Date.now();
  const plays = [];
  let identifyCalls = 0;
  let deviceCalls = 0;

  await context.addInitScript(
    ([m]) => {
      localStorage.setItem('gymsync.settings', JSON.stringify({ password: 'pw', clipSec: 3, intervalSec: 10, mode: m, leadMs: 500 }));
      localStorage.setItem('gymsync.spotify', JSON.stringify({ accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3_600_000 }));
    },
    [mode],
  );
  await page.route('**/api/config', (r) => r.fulfill({ json: { spotifyClientId: 'cid', passwordConfigured: true } }));
  await page.route('**/api/identify', async (r) => {
    identifyCalls++;
    assert.equal(r.request().headers()['x-gymsync-password'], 'pw');
    const body = r.request().postDataBuffer();
    assert.equal(body.subarray(0, 4).toString(), 'RIFF', 'clip is a WAV file');
    // The "gym" decides what is playing; position = where the song is right now (clip just ended).
    await r.fulfill({ json: gym(identifyCalls, Date.now() - t0) });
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
      plays.push({ at: Date.now() - t0, device: url.searchParams.get('device_id'), ...JSON.parse(r.request().postData()) });
      return r.fulfill({ status: 204, body: '' });
    }
    if (p === '/me/player' && method === 'GET') return r.fulfill({ json: player(plays, Date.now() - t0) });
    return r.fulfill({ status: 404, json: { error: { status: 404, message: 'unexpected ' + p } } });
  });

  await page.goto(base);
  await page.click('#startBtn');
  await page.waitForTimeout(waitMs);
  const ui = await page.evaluate(() => ({
    title: document.getElementById('nowTitle').textContent,
    sync: document.getElementById('syncLine').textContent,
    state: document.getElementById('stateText').textContent,
    extra: document.getElementById('stateExtra').textContent,
    banner: document.getElementById('banner').hidden ? null : document.getElementById('bannerText').textContent,
    log: [...document.querySelectorAll('#log li')].map((li) => li.textContent).reverse(),
  }));
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `main-${mode}.png`) });
  await page.click('#stopBtn');
  if (SHOTS) {
    await page.click('#openSetup');
    await page.screenshot({ path: join(SHOTS, 'setup.png'), fullPage: false });
  }
  await browser.close();
  server.close();
  assert.deepEqual(errors, [], 'no page errors');
  check({ plays, ui, identifyCalls });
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

console.log('Scenario 1: no device at first, then in sync, then the gym changes song');
await scenario({
  mode: 'interval',
  gym: gymSong,
  player: inSyncPlayer,
  devicesEmptyFirst: true,
  waitMs: 42_000,
  check({ plays, ui, identifyCalls }) {
    console.log(ui.log.join('\n'));
    console.log('plays:', plays);
    assert.ok(ui.log.some((l) => l.includes('isn’t ready')), 'no-device problem was reported');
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
  waitMs: 20_000,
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

console.log('\nAll browser checks passed.');
