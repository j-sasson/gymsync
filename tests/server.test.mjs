import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { hmacSha1Base64, acrStringToSign, parseACR, parseAudD, parseTimecode, providerOrder, cleanHost } from '../lib/recognition.js';
import { handleIdentify, handleStatus, handleConfig, handleLogin, signSession, verifySession, countListen, limitsOf } from '../lib/server.js';
import { DatabaseSync } from 'node:sqlite';

const ENV = {
  APP_PASSWORD: 'open-sesame',
  ACR_HOST: 'https://identify-eu-west-1.acrcloud.com/',
  ACR_ACCESS_KEY: 'key123',
  ACR_ACCESS_SECRET: 'secret456',
  SPOTIFY_CLIENT_ID: 'client789',
};

const acrSuccess = (over = {}) => ({
  status: { code: 0, msg: 'Success' },
  metadata: {
    music: [
      {
        title: 'Blinding Lights',
        artists: [{ name: 'The Weeknd' }],
        album: { name: 'After Hours' },
        duration_ms: 200040,
        play_offset_ms: 61040,
        db_end_time_offset_ms: 61280,
        sample_end_time_offset_ms: 8900,
        acrid: 'abc123',
        score: 100,
        external_ids: { isrc: 'usug11904206' },
        external_metadata: { spotify: { track: { id: '0VjIjW4GlUZAMYd2vXMi3b', name: 'Blinding Lights' } } },
        ...over,
      },
    ],
  },
});

function request(body, headers = {}) {
  return new Request('https://gymsync.pages.dev/api/identify', { method: 'POST', body, headers: { 'content-type': 'audio/wav', ...headers } });
}

test('HMAC-SHA1 signature matches Node crypto', async () => {
  const msg = acrStringToSign('key123', 1700000000);
  assert.equal(msg, 'POST\n/v1/identify\nkey123\naudio\n1\n1700000000');
  const expected = createHmac('sha1', 'secret456').update(msg).digest('base64');
  assert.equal(await hmacSha1Base64('secret456', msg), expected);
});

test('cleanHost strips scheme and path', () => {
  assert.equal(cleanHost(' https://identify-eu-west-1.acrcloud.com/v1/identify '), 'identify-eu-west-1.acrcloud.com');
});

test('parseACR uses the exact alignment when present', () => {
  const r = parseACR(acrSuccess(), 9000);
  assert.equal(r.matched, true);
  assert.equal(r.title, 'Blinding Lights');
  assert.deepEqual(r.artists, ['The Weeknd']);
  assert.equal(r.positionAtClipEndMs, 61280 + (9000 - 8900));
  assert.equal(r.positionSource, 'alignment');
  assert.equal(r.isrc, 'USUG11904206');
  assert.equal(r.spotifyId, '0VjIjW4GlUZAMYd2vXMi3b');
  assert.equal(r.durationMs, 200040);
});

test('parseACR falls back to play_offset_ms', () => {
  const r = parseACR(acrSuccess({ db_end_time_offset_ms: undefined, sample_end_time_offset_ms: undefined }), 9000);
  assert.equal(r.positionAtClipEndMs, 61040);
  assert.equal(r.positionSource, 'play_offset');
});

test('parseACR handles array-shaped ISRC and Spotify metadata', () => {
  const r = parseACR(acrSuccess({ external_ids: { isrc: ['GBAAA0000001'] }, external_metadata: { spotify: [{ track: { id: 'xyz' } }] } }), 9000);
  assert.equal(r.isrc, 'GBAAA0000001');
  assert.equal(r.spotifyId, 'xyz');
});

test('parseACR: no result and errors', () => {
  assert.deepEqual(parseACR({ status: { code: 1001, msg: 'No result' } }, 9000), { matched: false, provider: 'acrcloud', reason: 'no_match' });
  assert.equal(parseACR({ status: { code: 2004 } }, 9000).reason, 'bad_audio');
  assert.throws(() => parseACR({ status: { code: 3003, msg: 'limit exceeded' } }, 9000), (e) => e.retryWithNext === true && /limit/.test(e.message));
  assert.throws(() => parseACR({ status: { code: 3014, msg: 'invalid signature' } }, 9000), (e) => e.retryWithNext === false && /ACR_ACCESS_SECRET/.test(e.message));
});

test('parseTimecode', () => {
  assert.equal(parseTimecode('00:56'), 56);
  assert.equal(parseTimecode('3:05'), 185);
  assert.equal(parseTimecode('1:02:03'), 3723);
  assert.equal(parseTimecode('abc'), null);
  assert.equal(parseTimecode(undefined), null);
});

test('parseAudD', () => {
  const r = parseAudD(
    {
      status: 'success',
      result: {
        artist: 'The Weeknd',
        title: 'Blinding Lights',
        timecode: '01:01',
        spotify: { id: 'sp1', duration_ms: 200040, external_ids: { isrc: 'USUG11904206' }, artists: [{ name: 'The Weeknd' }], name: 'Blinding Lights' },
      },
    },
    9000,
  );
  assert.equal(r.matched, true);
  assert.equal(r.positionAtClipEndMs, 61000 + 500 + 9000);
  assert.equal(r.spotifyId, 'sp1');
  assert.equal(r.isrc, 'USUG11904206');
  assert.deepEqual(parseAudD({ status: 'success', result: null }, 9000).matched, false);
  assert.throws(() => parseAudD({ status: 'error', error: { error_code: 901, error_message: 'no api_token' } }, 9000), /AudD error 901/);
});

test('providerOrder', () => {
  assert.deepEqual(providerOrder(ENV), ['acrcloud']);
  assert.deepEqual(providerOrder({ ...ENV, AUDD_API_TOKEN: 't' }), ['acrcloud', 'audd']);
  assert.deepEqual(providerOrder({ ...ENV, AUDD_API_TOKEN: 't', RECOGNITION_PROVIDER: 'audd' }), ['audd', 'acrcloud']);
  assert.deepEqual(providerOrder({ AUDD_API_TOKEN: 't' }), ['audd']);
  assert.deepEqual(providerOrder({}), []);
});

test('identify endpoint refuses without APP_PASSWORD configured', async () => {
  const res = await handleIdentify(request(new Uint8Array(10), { 'x-gymsync-password': 'x' }), { ...ENV, APP_PASSWORD: '' });
  assert.equal(res.status, 500);
  assert.equal((await res.json()).code, 'no_password_configured');
});

test('identify endpoint rejects a wrong or missing password', async () => {
  assert.equal((await handleIdentify(request(new Uint8Array(10), { 'x-gymsync-password': 'nope' }), ENV)).status, 401);
  assert.equal((await handleIdentify(request(new Uint8Array(10)), ENV)).status, 401);
});

test('identify endpoint rejects empty audio', async () => {
  const res = await handleIdentify(request(new Uint8Array(0), { 'x-gymsync-password': 'open-sesame' }), ENV);
  assert.equal(res.status, 400);
});

test('identify endpoint signs and forwards to ACRCloud', async () => {
  const audio = new Uint8Array(1234).fill(7);
  let seen = null;
  const fakeFetch = async (url, init) => {
    seen = { url, form: init.body };
    return new Response(JSON.stringify(acrSuccess()), { status: 200 });
  };
  const res = await handleIdentify(request(audio, { 'x-gymsync-password': 'open-sesame', 'x-clip-ms': '9000' }), ENV, fakeFetch);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.matched, true);
  assert.equal(body.positionAtClipEndMs, 61380);

  assert.equal(seen.url, 'https://identify-eu-west-1.acrcloud.com/v1/identify');
  const f = seen.form;
  assert.equal(f.get('access_key'), 'key123');
  assert.equal(f.get('data_type'), 'audio');
  assert.equal(f.get('signature_version'), '1');
  assert.equal(f.get('sample_bytes'), '1234');
  assert.equal((await f.get('sample').arrayBuffer()).byteLength, 1234);
  const expectedSig = createHmac('sha1', 'secret456').update(acrStringToSign('key123', f.get('timestamp'))).digest('base64');
  assert.equal(f.get('signature'), expectedSig);
});

test('identify falls back to AudD when ACRCloud quota is used up', async () => {
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(url);
    if (url.includes('acrcloud')) return new Response(JSON.stringify({ status: { code: 3003, msg: 'limit exceeded' } }));
    return new Response(JSON.stringify({ status: 'success', result: { artist: 'A', title: 'B', timecode: '00:10' } }));
  };
  const res = await handleIdentify(request(new Uint8Array(100), { 'x-gymsync-password': 'open-sesame', 'x-clip-ms': '9000' }), { ...ENV, AUDD_API_TOKEN: 'tok' }, fakeFetch);
  const body = await res.json();
  assert.equal(body.provider, 'audd');
  assert.equal(calls.length, 2);
});

test('identify reports provider errors clearly', async () => {
  const fakeFetch = async () => new Response(JSON.stringify({ status: { code: 3001, msg: 'Missing/Invalid Access Key' } }));
  const res = await handleIdentify(request(new Uint8Array(100), { 'x-gymsync-password': 'open-sesame' }), ENV, fakeFetch);
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /ACR_ACCESS_KEY/);
});

test('status endpoint reports presence of keys, never values', async () => {
  const req = new Request('https://x/api/status', { method: 'POST', headers: { 'x-gymsync-password': 'open-sesame' } });
  const res = await handleStatus(req, ENV);
  const text = await res.text();
  assert.equal(res.status, 200);
  assert.ok(!text.includes('secret456') && !text.includes('key123') && !text.includes('open-sesame'));
  const body = JSON.parse(text);
  assert.equal(body.acrcloud.configured, true);
  assert.equal(body.acrcloud.hostLooksRight, true);
  assert.equal(body.spotifyClientId, true);
});

test('config endpoint exposes only the public Spotify client ID', async () => {
  const body = await handleConfig(ENV).json();
  assert.deepEqual(body, { spotifyClientId: 'client789', passwordConfigured: true, ownApps: false, country: null });
});

test('config endpoint passes on the visitor country Cloudflare detected', async () => {
  const req = new Request('https://x/api/config');
  Object.defineProperty(req, 'cf', { value: { country: 'CH' } });
  const body = await handleConfig(ENV, req).json();
  assert.equal(body.country, 'CH');
});

// ---------- Spotify-based logins (the friends version) ----------

test('signed logins: valid, tampered, expired, other password', async () => {
  const token = await signSession({ id: 'alex', name: 'Alex' }, 'open-sesame', 1_000);
  assert.deepEqual(await verifySession(token, 'open-sesame', 2_000), { id: 'alex', name: 'Alex' });
  const [payload, sig] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ u: 'mallory', n: 'M', e: 9e15 })).toString('base64url');
  assert.equal(await verifySession(`${forged}.${sig}`, 'open-sesame', 2_000), null, 'payload changed');
  assert.equal(await verifySession(`${payload}.${sig}x`, 'open-sesame', 2_000), null, 'signature changed');
  assert.equal(await verifySession(token, 'open-sesame', 1_000 + 181 * 86_400_000), null, 'expired after 180 days');
  assert.equal(await verifySession(token, 'new-password', 2_000), null, 'changing APP_PASSWORD logs everyone out');
  assert.equal(await verifySession('', 'open-sesame'), null);
});

test('identify accepts a GymSync login instead of the password', async () => {
  const session = await signSession({ id: 'alex', name: 'Alex' }, 'open-sesame');
  const fakeFetch = async () => new Response(JSON.stringify({ status: { code: 1001, msg: 'No result' } }));
  const ok = await handleIdentify(request(new Uint8Array(100), { 'x-gymsync-session': session }), ENV, fakeFetch);
  assert.equal(ok.status, 200);
  const stale = await signSession({ id: 'alex' }, 'old-password');
  const res = await handleIdentify(request(new Uint8Array(100), { 'x-gymsync-session': stale }), ENV, fakeFetch);
  assert.equal(res.status, 401);
  assert.equal((await res.json()).code, 'session_expired');
  const none = await handleIdentify(request(new Uint8Array(100)), ENV, fakeFetch);
  assert.equal((await none.json()).code, 'login_needed');
});

test('status says who is logged in', async () => {
  const session = await signSession({ id: 'alex', name: 'Alex' }, 'open-sesame');
  const res = await handleStatus(new Request('https://x/api/status', { method: 'POST', headers: { 'x-gymsync-session': session } }), ENV);
  assert.equal((await res.json()).user, 'Alex');
});

function loginRequest(body) {
  return new Request('https://gymsync.pages.dev/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}
const LOGIN = { code: 'c0de', codeVerifier: 'v3rifier', redirectUri: 'https://gymsync.pages.dev/' };

test('login swaps the code with this GymSync’s client ID and hands out a login', async () => {
  const calls = [];
  const fakeFetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/api/token')) return new Response(JSON.stringify({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600, scope: 'user-read-playback-state' }));
    return new Response(JSON.stringify({ id: 'alex', display_name: 'Alex' }));
  };
  const res = await handleLogin(loginRequest(LOGIN), ENV, fakeFetch);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.access_token, 'AT');
  assert.equal(body.refresh_token, 'RT');
  assert.deepEqual(body.user, { id: 'alex', name: 'Alex' });
  assert.deepEqual(await verifySession(body.session, 'open-sesame'), { id: 'alex', name: 'Alex' });
  const form = new URLSearchParams(calls[0].init.body);
  assert.equal(form.get('client_id'), 'client789');
  assert.equal(form.get('code_verifier'), 'v3rifier');
  assert.equal(form.get('redirect_uri'), 'https://gymsync.pages.dev/');
  assert.equal(calls[1].init.headers.Authorization, 'Bearer AT');
});

test('login refuses accounts the owner has not added in Spotify', async () => {
  const fakeFetch = async (url) =>
    String(url).includes('/api/token')
      ? new Response(JSON.stringify({ access_token: 'AT', refresh_token: 'RT' }))
      : new Response(JSON.stringify({ error: { status: 403, message: 'User not registered in the Developer Dashboard' } }), { status: 403 });
  const res = await handleLogin(loginRequest(LOGIN), ENV, fakeFetch);
  assert.equal(res.status, 403);
  const body = await res.json();
  assert.equal(body.code, 'not_registered');
  assert.equal(body.session, undefined);
});

test('login reports Spotify errors and bad requests', async () => {
  const badCode = async () => new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid authorization code' }), { status: 400 });
  const res = await handleLogin(loginRequest(LOGIN), ENV, badCode);
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /Invalid authorization code/);
  assert.equal((await handleLogin(loginRequest({ code: 'x' }), ENV, badCode)).status, 400);
  assert.equal((await handleLogin(loginRequest(LOGIN), { ...ENV, APP_PASSWORD: '' }, badCode)).status, 500);
});

// ---------- people's own Spotify apps + daily limits ----------

// Stands in for Cloudflare D1 (same calls GymSync uses), backed by a real SQLite database.
function fakeD1({ failing = false } = {}) {
  const db = new DatabaseSync(':memory:');
  return {
    prepare(sql) {
      if (failing) throw new Error('D1 is down');
      const st = db.prepare(sql);
      const bound = (args) => ({
        bind: (...a) => bound(a),
        first: async () => st.get(...args) ?? null,
        run: async () => (st.run(...args), { success: true }),
      });
      return bound([]);
    },
  };
}
const OWN_ID = 'abcdef0123456789abcdef0123456789';

test('limitsOf: defaults and Cloudflare overrides', () => {
  assert.deepEqual(limitsOf({}), { perPerson: 300, total: 1000 });
  assert.deepEqual(limitsOf({ DAILY_LIMIT_PER_PERSON: ' 50 ', DAILY_LIMIT_TOTAL: '400' }), { perPerson: 50, total: 400 });
  assert.deepEqual(limitsOf({ DAILY_LIMIT_PER_PERSON: 'lots', DAILY_LIMIT_TOTAL: '0' }), { perPerson: 300, total: 1000 });
});

test('config says whether own Spotify apps are allowed', async () => {
  assert.equal((await handleConfig({ ...ENV, DB: fakeD1() }).json()).ownApps, true);
});

test('own-app login: refused until daily limits are on, then uses the person’s Client ID', async () => {
  const calls = [];
  const fakeFetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/api/token')) return new Response(JSON.stringify({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600 }));
    return new Response(JSON.stringify({ id: 'sam', display_name: 'Sam' }));
  };
  const off = await handleLogin(loginRequest({ ...LOGIN, clientId: OWN_ID }), ENV, fakeFetch);
  assert.equal(off.status, 403);
  assert.equal((await off.json()).code, 'own_apps_off');
  assert.equal(calls.length, 0, 'never contacted Spotify');

  const bad = await handleLogin(loginRequest({ ...LOGIN, clientId: 'not-an-id' }), { ...ENV, DB: fakeD1() }, fakeFetch);
  assert.equal((await bad.json()).code, 'bad_client_id');

  const res = await handleLogin(loginRequest({ ...LOGIN, clientId: OWN_ID }), { ...ENV, DB: fakeD1() }, fakeFetch);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ownApp, true);
  assert.equal(new URLSearchParams(calls[0].init.body).get('client_id'), OWN_ID);
  assert.deepEqual(await verifySession(body.session, 'open-sesame'), { id: 'sam', name: 'Sam' });
});

test('login with the owner’s Client ID sent explicitly still counts as invited', async () => {
  const fakeFetch = async (url) =>
    String(url).includes('/api/token') ? new Response(JSON.stringify({ access_token: 'AT', refresh_token: 'RT' })) : new Response(JSON.stringify({ id: 'alex' }));
  const res = await handleLogin(loginRequest({ ...LOGIN, clientId: 'client789' }), ENV, fakeFetch);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ownApp, false);
});

test('own-app login explains a Spotify refusal', async () => {
  const fakeFetch = async (url) =>
    String(url).includes('/api/token')
      ? new Response(JSON.stringify({ access_token: 'AT', refresh_token: 'RT' }))
      : new Response(JSON.stringify({ error: { status: 403, message: 'Active premium subscription required for the owner of the app.' } }), { status: 403 });
  const res = await handleLogin(loginRequest({ ...LOGIN, clientId: OWN_ID }), { ...ENV, DB: fakeD1() }, fakeFetch);
  const body = await res.json();
  assert.equal(body.code, 'own_app_refused');
  assert.match(body.error, /Active premium subscription required/);
});

test('daily limits: per person, in total, owner never counted, new day resets', async () => {
  const env = { ...ENV, DB: fakeD1(), DAILY_LIMIT_PER_PERSON: '2', DAILY_LIMIT_TOTAL: '3' };
  const day1 = Date.UTC(2026, 11, 14, 12);
  const sam = { id: 'sam' };
  const kim = { id: 'kim' };
  assert.equal(await countListen(env, sam, day1), null);
  assert.equal(await countListen(env, sam, day1), null);
  const samOver = await countListen(env, sam, day1);
  assert.equal(samOver.status, 429);
  assert.equal((await samOver.json()).scope, 'person');
  assert.equal(await countListen(env, kim, day1), null, '3rd listen in total is fine');
  const allOver = await countListen(env, kim, day1);
  assert.equal((await allOver.json()).scope, 'total');
  for (let i = 0; i < 5; i++) assert.equal(await countListen(env, { owner: true }, day1), null, 'owner is never limited');
  assert.equal(await countListen(env, sam, day1 + 86_400_000), null, 'next UTC day starts again');
});

test('daily limits: off without a database; refuses when the database fails', async () => {
  for (let i = 0; i < 5; i++) assert.equal(await countListen({ ...ENV, DAILY_LIMIT_PER_PERSON: '1' }, { id: 'sam' }), null);
  const res = await countListen({ ...ENV, DB: fakeD1({ failing: true }) }, { id: 'sam' });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).code, 'limit_check_failed');
});

test('identify stops at the limit before calling ACRCloud', async () => {
  const env = { ...ENV, DB: fakeD1(), DAILY_LIMIT_PER_PERSON: '1' };
  const session = await signSession({ id: 'sam', name: 'Sam' }, 'open-sesame');
  let upstream = 0;
  const fakeFetch = async () => (upstream++, new Response(JSON.stringify({ status: { code: 1001, msg: 'No result' } })));
  assert.equal((await handleIdentify(request(new Uint8Array(100), { 'x-gymsync-session': session }), env, fakeFetch)).status, 200);
  const res = await handleIdentify(request(new Uint8Array(100), { 'x-gymsync-session': session }), env, fakeFetch);
  assert.equal(res.status, 429);
  assert.equal(upstream, 1, 'ACRCloud called only for the allowed listen');
});

test('status shows today’s usage: yours, or everyone’s for the owner', async () => {
  const env = { ...ENV, DB: fakeD1() };
  await countListen(env, { id: 'sam' });
  await countListen(env, { id: 'sam' });
  await countListen(env, { id: 'kim' });
  const session = await signSession({ id: 'sam', name: 'Sam' }, 'open-sesame');
  const mine = await (await handleStatus(new Request('https://x/api/status', { method: 'POST', headers: { 'x-gymsync-session': session } }), env)).json();
  assert.deepEqual(mine.usage, { limits: true, perPerson: 300, total: 1000, youToday: 2 });
  const owner = await (await handleStatus(new Request('https://x/api/status', { method: 'POST', headers: { 'x-gymsync-password': 'open-sesame' } }), env)).json();
  assert.deepEqual(owner.usage, { limits: true, perPerson: 300, total: 1000, everyoneToday: 3 });
  for (let i = 0; i < 400; i++) await countListen(env, { id: 'sam' });
  const capped = await (await handleStatus(new Request('https://x/api/status', { method: 'POST', headers: { 'x-gymsync-session': session } }), env)).json();
  assert.equal(capped.usage.youToday, 300, 'never shows more than the limit');
  const noDb = await (await handleStatus(new Request('https://x/api/status', { method: 'POST', headers: { 'x-gymsync-password': 'open-sesame' } }), ENV)).json();
  assert.deepEqual(noDb.usage, { limits: false });
});
