import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coreTitle, norm, sameSong, pickBest, searchQueries, gymPositionAt, playTarget, msUntilSongEnd, nextCheckDelay, fmtTime, fmtSigned } from '../public/js/sync.js';
import { downsample, encodeWav, normalize, peakOf } from '../public/js/wav.js';
import { sanitize, DEFAULTS } from '../public/js/settings.js';
import { chooseDevice, guessMarket } from '../public/js/spotify.js';

test('norm keeps non-Latin letters and drops punctuation/accents', () => {
  assert.equal(norm('Beyoncé – Halo!'), 'beyonce halo');
  assert.equal(norm('Rock & Roll'), 'rock and roll');
  assert.equal(norm('עומר אדם'), 'עומר אדם');
});

test('coreTitle removes packaging but keeps remixes distinct', () => {
  assert.equal(coreTitle('Levitating (feat. DaBaby)'), 'levitating');
  assert.equal(coreTitle('Bohemian Rhapsody - Remastered 2011'), 'bohemian rhapsody');
  assert.equal(coreTitle('Titanium [Radio Edit]'), 'titanium');
  assert.equal(coreTitle('Titanium (Alesso Remix)'), 'titanium alesso remix');
  assert.equal(coreTitle('Hips Don’t Lie'), 'hips don t lie');
});

test('sameSong', () => {
  const a = { title: 'Levitating', artists: ['Dua Lipa'], isrc: 'GBAHT2000942', acrid: 'x1' };
  assert.ok(sameSong(a, { title: 'Levitating (feat. DaBaby)', artists: ['Dua Lipa', 'DaBaby'] }));
  assert.ok(sameSong(a, { title: 'Something else entirely', artists: ['?'], acrid: 'x1' }));
  assert.ok(sameSong(a, { title: '', artists: [], isrc: 'gbaht2000942' }));
  assert.ok(!sameSong(a, { title: 'Physical', artists: ['Dua Lipa'] }));
  assert.ok(!sameSong(a, { title: 'Levitating', artists: ['Someone Else'] }));
  assert.ok(!sameSong(null, a));
});

test('pickBest prefers the version with the matching length and ISRC', () => {
  const rec = { title: 'Titanium', artists: ['David Guetta', 'Sia'], durationMs: 245000, isrc: 'GB28K1100036' };
  const cands = [
    { name: 'Titanium (feat. Sia) - Extended', artists: [{ name: 'David Guetta' }], duration_ms: 330000 },
    { name: 'Titanium (feat. Sia)', artists: [{ name: 'David Guetta' }, { name: 'Sia' }], duration_ms: 245040, external_ids: { isrc: 'GB28K1100036' } },
    { name: 'Titanium', artists: [{ name: 'Cover Band' }], duration_ms: 245000 },
  ];
  assert.equal(pickBest(cands, rec, 60), cands[1]);
  assert.equal(pickBest([{ name: 'Other song', artists: [{ name: 'X' }], duration_ms: 1 }], rec, 60), null);
  assert.equal(pickBest([{ ...cands[1], is_playable: false }], rec, 60), null);
});

test('searchQueries strips quotes and packaging', () => {
  const qs = searchQueries({ title: 'Don\'t Stop Me Now - Remastered 2011', artists: ['Queen'] });
  assert.equal(qs[0].q, 'track:"Don\'t Stop Me Now" artist:"Queen"');
  assert.equal(qs[1].q, 'Don\'t Stop Me Now Queen');
});

test('timing maths', () => {
  const anchor = { positionMs: 60_000, atMs: 1_000 };
  assert.equal(gymPositionAt(anchor, 4_000), 63_000);
  // 3 s after the clip ended, with 0.5 s head start and +0.25 s fine-tune
  assert.equal(playTarget({ anchor, nowMs: 4_000, syncAdjustMs: 250, leadMs: 500, durationMs: 200_000 }), 63_750);
  // too close to the end: wait for the next song
  assert.equal(playTarget({ anchor: { positionMs: 198_000, atMs: 0 }, nowMs: 0, durationMs: 200_000 }), null);
  assert.equal(playTarget({ anchor: { positionMs: -400, atMs: 0 }, nowMs: 0 }), 0);
  assert.equal(msUntilSongEnd(anchor, 1_000, 200_000), 140_000);
});

test('nextCheckDelay', () => {
  // interval mode: regular interval, minus time already spent
  assert.equal(nextCheckDelay({ mode: 'interval', intervalMs: 25_000, msSinceLastStart: 12_000, songRemainingMs: 100_000 }), 13_000);
  // interval mode: song ends soon -> listen just after it ends
  assert.equal(nextCheckDelay({ mode: 'interval', intervalMs: 25_000, msSinceLastStart: 12_000, songRemainingMs: 5_000 }), 9_000);
  // songend mode: wait for the end
  assert.equal(nextCheckDelay({ mode: 'songend', intervalMs: 25_000, msSinceLastStart: 12_000, songRemainingMs: 100_000 }), 104_000);
  // songend mode, end already passed or unknown: regular interval (no tight loop)
  assert.equal(nextCheckDelay({ mode: 'songend', intervalMs: 25_000, msSinceLastStart: 12_000, songRemainingMs: -3_000 }), 13_000);
  assert.equal(nextCheckDelay({ mode: 'songend', intervalMs: 25_000, msSinceLastStart: 0, songRemainingMs: null }), 25_000);
  // never shorter than the minimum gap
  assert.equal(nextCheckDelay({ mode: 'interval', intervalMs: 25_000, msSinceLastStart: 40_000 }), 2_500);
});

test('formatting', () => {
  assert.equal(fmtTime(61_999), '1:01');
  assert.equal(fmtTime(null), '–:––');
  assert.equal(fmtSigned(250), '+0.25 s');
  assert.equal(fmtSigned(-500), '−0.50 s');
  assert.equal(fmtSigned(0), '±0.00 s');
});

test('WAV encoding', () => {
  const samples = new Float32Array(16000).map((_, i) => Math.sin(i / 10) * 0.5);
  const buf = encodeWav(samples, 16000);
  const v = new DataView(buf);
  const str = (o, n) => String.fromCharCode(...new Uint8Array(buf, o, n));
  assert.equal(buf.byteLength, 44 + 32000);
  assert.equal(str(0, 4), 'RIFF');
  assert.equal(str(8, 4), 'WAVE');
  assert.equal(v.getUint16(20, true), 1); // PCM
  assert.equal(v.getUint16(22, true), 1); // mono
  assert.equal(v.getUint32(24, true), 16000);
  assert.equal(v.getUint16(34, true), 16);
  assert.equal(v.getUint32(40, true), 32000);
});

test('downsample and normalize', () => {
  const input = new Float32Array(48000).fill(0.01);
  const out = downsample(input, 48000, 16000);
  assert.equal(out.length, 16000);
  assert.ok(Math.abs(out[100] - 0.01) < 1e-6);
  assert.equal(downsample(new Float32Array(44100), 44100, 16000).length, 16000);
  const loud = normalize(out);
  assert.ok(Math.abs(peakOf(loud) - 0.2) < 1e-6, 'gain is capped at 20x');
  const already = new Float32Array([0.95, -0.2]);
  assert.equal(normalize(already), already);
});

test('settings are clamped', () => {
  assert.deepEqual(sanitize({}), DEFAULTS);
  const s = sanitize({ intervalSec: 2, clipSec: 99, mode: 'weird', syncAdjustMs: 'x', leadMs: -5 });
  assert.equal(s.intervalSec, 10);
  assert.equal(s.clipSec, 15);
  assert.equal(s.mode, 'auto');
  assert.equal(s.syncAdjustMs, 0);
  assert.equal(s.leadMs, 0);
});

test('chooseDevice: saved > active > phone > first', () => {
  const devs = [
    { id: 'tv', name: 'TV', type: 'TV', is_active: false },
    { id: 'phone', name: 'iPhone', type: 'Smartphone', is_active: false },
    { id: 'mac', name: 'Laptop', type: 'Computer', is_active: true },
    { id: 'locked', name: 'Car', type: 'Automobile', is_active: false, is_restricted: true },
  ];
  assert.equal(chooseDevice(devs, 'tv').id, 'tv');
  assert.equal(chooseDevice(devs, '').id, 'mac');
  assert.equal(chooseDevice(devs.filter((d) => d.id !== 'mac'), '').id, 'phone');
  assert.equal(chooseDevice(devs, 'locked').id, 'mac');
  assert.equal(chooseDevice([], ''), null);
});

test('guessMarket: Cloudflare country > browser language region > US', () => {
  assert.equal(guessMarket({ serverCountry: 'CH', languages: ['en-US'] }), 'CH');
  assert.equal(guessMarket({ serverCountry: 'ch' }), 'CH');
  assert.equal(guessMarket({ serverCountry: 'XX', languages: ['fr-CH', 'en'] }), 'CH');
  assert.equal(guessMarket({ serverCountry: 'T1', languages: ['zh-Hant-TW'] }), 'TW');
  assert.equal(guessMarket({ serverCountry: null, languages: ['en'] }), 'US');
  assert.equal(guessMarket(), 'US');
});
