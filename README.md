# GymSync

GymSync is an iPhone web app that plays the gym's music in your own headphones. It listens to the speakers for a few seconds, works out which song is playing and how far in it is, then starts the same song in your Spotify at the same point. When the gym changes song, so does Spotify.

It runs in Safari, with nothing to install.

**Live at [gymsync-6xr.pages.dev](https://gymsync-6xr.pages.dev).** Login is invite-only, because Spotify limits apps like this to 5 users.

## How it works

```
iPhone ──9 s clip──▶ Cloudflare function ──▶ ACRCloud
  │ ◀──song, position── (holds the API keys)
  │
  └──▶ Spotify: play this track at 1:03
```

1. The phone records a 9-second clip and converts it to 16 kHz WAV in the browser.
2. A serverless function signs the request and sends the clip to ACRCloud, which returns the song and the position in milliseconds. AudD can be added as a backup.
3. The app finds the matching track on Spotify.
4. It works out where the gym's song is *now*, allowing for the time spent uploading, recognising and searching, and starts Spotify there.

## The interesting problems

**Staying in sync.** Even a one-second gap is easy to hear. The app notes when the clip ended, adds the time that has passed since, plus a head start for Spotify's own delay. Buttons nudge the timing by 0.25 s, which helps with Bluetooth lag. If Spotify drifts more than 2.5 s, it syncs again.

**iPhones stop Spotify when the microphone opens.** A Spotify stopped that way won't restart from the background. So on iPhone the app lets each song play through, pauses Spotify itself when the song should be ending, listens for the next one, then starts it in the right place. On other devices it listens every 25 seconds.

**Spotify sometimes ignores the start position** and plays from 0:00. The app checks where Spotify really is after each start and moves it if needed.

**Finding the right version.** The same song can appear on Spotify as a remaster, a radio edit or a single. Search results are scored on title, artist, length and ISRC (a recording's unique code), and weak matches are rejected.

**Protecting the API keys.** Keys stay on the server. People log in with Spotify (OAuth with PKCE), and the server gives them a signed session. Only accounts approved by the owner can log in, and optional daily limits cap the recognition bill.

## Built with

- **Front end:** plain JavaScript, HTML and CSS, with no framework or build step. Web Audio and AudioWorklet for recording, Wake Lock to keep the screen on.
- **Back end:** Cloudflare Pages Functions, with an optional D1 (SQLite) database for daily limits.
- **APIs:** Spotify Web API, ACRCloud, AudD.

## Project structure

```
public/           the web page
  js/app.js       main loop and setup screen
  js/recorder.js  microphone recording
  js/spotify.js   login, search and playback
  js/sync.js      song matching and timing
functions/api/    server endpoints
lib/              recognition, login and daily limits
tests/            unit tests and browser tests
docs/SETUP.md     how to run your own copy
```

## Tests

```bash
npm test
```

The unit tests need Node 22.13 or later. They cover song matching, timing, request signing, logins and daily limits.

`tests/browser.e2e.mjs` runs whole sessions in Chromium with fake Spotify and recognition services, including the iPhone behaviour and Spotify refusing to play. It needs Playwright:

```bash
PW_CHANNEL=chromium node tests/browser.e2e.mjs
```

## Limitations

- It needs Spotify Premium.
- On iPhone, the music pauses for about 10 seconds at each song change while the app listens.
- Safari has to stay open with the screen on.
- Sped-up gym remixes and DJ mixes may be recognised as the original song, so they won't line up.
- Only people the owner has invited can log in, up to Spotify's limit of 5.
