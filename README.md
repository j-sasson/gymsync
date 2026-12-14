# GymSync

A personal web app for iPhone Safari. It listens to the music on the gym speakers, works out which song it is and how far into the song the gym is, then starts that song in your Spotify at the same second. It keeps listening and only switches when the gym changes songs.

No App Store, no Mac. It's a web page with a tiny server function, hosted free on Cloudflare.

```
iPhone Safari ──9 s mic clip──▶ your Cloudflare function ──▶ ACRCloud
      │                         (keeps the API keys)          "Blinding Lights, at 1:03.2"
      │◀──────────── song + position ────────────────────────┘
      └──▶ Spotify Web API: play spotify:track:… at position 1:03.2 + time since the clip ended
```

---

## 1. Decisions (and why)

### Song recognition: ACRCloud (AudD as an optional backup)

| | ACRCloud | AudD |
|---|---|---|
| Position in the song | **Milliseconds** (exact alignment between your clip and the original) | Whole seconds (`"01:03"`) |
| Spotify track ID / ISRC in the answer | Yes, when you enable it on the project | Yes |
| Price | 14-day free trial, then pay per recognition (rate shown in your console after sign-up) | 300 free requests, then about $5 per 1,000 |

ACRCloud wins because sync is the whole point. A one-second error is clearly audible (the beats don't line up), and ACRCloud gives the position to the millisecond. It can also return the exact Spotify track ID, so GymSync plays the right version without guessing. AudD is built in as an automatic backup: add an `AUDD_API_TOKEN` and GymSync falls back to it if ACRCloud's quota runs out.

### Hosting: Cloudflare Pages (free)

* Free HTTPS address (`https://<name>.pages.dev`). The iPhone microphone only works over HTTPS.
* Deploys automatically from GitHub, so every fix pushed to the branch goes live; you just reload the page.
* Runs the small server function that holds your ACRCloud keys, so they never sit on the phone or in the page's code. Only people who log in with a Spotify account you approved (or who know your app password) can use it.

### Spotify login: PKCE, development mode

No client secret is needed. (Since February 2026 a development-mode app, now called the "Personal" tier, needs its owner to have Premium and allows up to 5 users.)

The GymSync server finishes each Spotify login itself and then hands the phone a GymSync login, signed with `APP_PASSWORD`. Spotify only lets people log in to your Spotify app if you added them under **User Management**, so **that list is your guest list**: no one else can use your ACRCloud quota, even with the link. Changing `APP_PASSWORD` logs everyone out (they just tap Connect Spotify again).

---

## 2. Accounts and keys you need

| # | Account | What you get | Where it goes |
|---|---|---|---|
| A | **Cloudflare** (free) | Your app's address, e.g. `https://gymsync.pages.dev` | Spotify's Redirect URI (step C) |
| B | **ACRCloud** (14-day trial, then paid) | `Host`, `Access Key`, `Access Secret` | Cloudflare variables `ACR_HOST`, `ACR_ACCESS_KEY`, `ACR_ACCESS_SECRET` |
| C | **Spotify for Developers** (free, uses your Premium login) | `Client ID` | Cloudflare variable `SPOTIFY_CLIENT_ID` |
| D | *You make it up* | An app password, e.g. four random words | Cloudflare variable `APP_PASSWORD` **and** typed once on your phone |
| (opt.) | AudD | API token | Cloudflare variable `AUDD_API_TOKEN` |
| (opt.) | Cloudflare D1 database (free) | daily limits, needed to let anyone join (section G) | Pages binding `DB` |

You also need **GitHub**, which you already have. The code is in its own private repository, `gymsync`, on branch `main`.

Do them in the order A → B → C → D → E. Spotify needs your Cloudflare address, so Cloudflare comes first.

---

## 3. Step-by-step setup

You can do all of this in a browser. A computer is easier for steps A–D; your iPhone works too.

### A. Cloudflare: put the app online

1. Sign up at **dash.cloudflare.com/sign-up** (Free plan) and confirm your email.
2. In the left menu open **Workers & Pages** (it may be under *Compute*) and click **Create**.
   Choose the **Pages** tab. If you only see Workers, look for the link *"Looking to deploy Pages? Get started"*.
3. Choose **Import an existing Git repository** → **Connect GitHub**. In GitHub's window choose **Only select repositories → gymsync** → **Install & Authorize**.
4. Pick **gymsync** → **Begin setup**, then fill in:
   * **Project name:** `gymsync` (this becomes `gymsync.pages.dev`; if it's taken, pick another name and remember it)
   * **Production branch:** `main`
   * **Framework preset:** None
   * **Build command:** *(leave empty)*
   * **Build output directory:** `public`
   * **Root directory (advanced):** *(leave empty)*
5. Click **Save and Deploy**, then wait about a minute. Write down your address: `https://<project-name>.pages.dev`.

✅ **Test:** open your address in iPhone Safari. You should see GymSync with a "First time here? Open Setup" banner.

### B. ACRCloud: song recognition

1. Sign up at **console.acrcloud.com/signup** (free trial, no card needed).
2. In the console go to **Audio & Video Recognition → Projects → Create Project**:
   * **Project name:** GymSync
   * **Audio source:** *Recorded audio* (the mic hears speakers in a noisy room; "Line-in" is for clean cable feeds)
   * **Audio engine:** *Audio Fingerprinting*
   * **Bucket:** *ACRCloud Music*
   * **3rd-party ID integration:** tick **Spotify** (and **ISRC** if it's listed separately). This makes ACRCloud return the exact Spotify track.
   * Click **Create**. Labels may differ slightly; these are the important choices.
3. Open the project and copy three values into a note:
   * **Host**, which looks like `identify-eu-west-1.acrcloud.com`
   * **Access Key**
   * **Access Secret** (treat it like a password)
4. Before the 14-day trial ends, add a payment method under billing in the console. The per-recognition price is shown there.

### C. Spotify: let GymSync control your player

1. Go to **developer.spotify.com/dashboard** and log in with your **Premium** account. Accept the terms and verify your email if asked.
2. Click **Create app**:
   * **App name:** GymSync
   * **App description:** Personal gym music sync
   * **Redirect URIs:** `https://<project-name>.pages.dev/`. Include the `/` at the end, then click **Add**.
   * **Which API/SDKs:** tick **Web API**
   * Accept the terms, then **Save**.
3. Open the app's **Settings** and copy the **Client ID**. You do not need the Client secret.
4. Only if you later see an error about the user not being registered: **Settings → User Management**, add your name and Spotify email.

### D. Put the keys into Cloudflare

1. Cloudflare → **Workers & Pages → gymsync → Settings → Variables and Secrets → Add**. Add each one to **Production**:

   | Variable name | Type | Value |
   |---|---|---|
   | `APP_PASSWORD` | Secret | the password you made up |
   | `ACR_HOST` | Text | e.g. `identify-eu-west-1.acrcloud.com` |
   | `ACR_ACCESS_KEY` | Text | from ACRCloud |
   | `ACR_ACCESS_SECRET` | Secret | from ACRCloud |
   | `SPOTIFY_CLIENT_ID` | Text | from Spotify |
   | `AUDD_API_TOKEN` *(optional)* | Secret | from AudD |

2. **Save.** Variables only apply to new deploys, so redeploy: **Deployments** → the latest Production deployment → **⋯ → Retry deployment**.

### E. On your iPhone

1. Open `https://<project-name>.pages.dev` in **Safari**.
2. Tap **aA** in the address bar → **Website Settings → Microphone → Allow**, so Safari stops asking every time.
3. Optional: **Share → Add to Home Screen** for a one-tap icon.
4. Tap **Setup**. Open **Owner only** at the bottom, type your `APP_PASSWORD`, tap **Save & check server**. Then work through steps 1–6 below.

### F. Letting a friend use it (up to 5 people)

1. [developer.spotify.com/dashboard](https://developer.spotify.com/dashboard) → your app → **User Management** → add their name and the **email of their Spotify account**. They need Spotify Premium.
2. Send them the link (`https://<project-name>.pages.dev`).
3. They open it in Safari → **Setup** → **Connect Spotify** → steps 2–6. No password, no accounts to create.

To remove someone, delete them from User Management. If someone you didn't add tries, they see "Spotify hasn't approved this account for this GymSync yet". Everyone who uses it adds to your ACRCloud bill once the trial ends.

### G. Letting anyone join with their own Spotify app (no limit on people)

Spotify allows each app only 5 people, so people you haven't invited can make their own free Spotify app (about 5 minutes, once) and paste its Client ID into GymSync. Their logins don't use your 5 places. This is a grey area in Spotify's developer rules: each person becomes the "developer" of their own app.

Because anyone with the link could then use your ACRCloud account, this only switches on once **daily limits** are on. Limits need a small free Cloudflare database:

1. Cloudflare → **Storage & Databases → D1 SQL Database → Create**. Name it `gymsync`, keep the defaults, **Create**. (GymSync makes its own table on first use.)
2. **Workers & Pages → gymsync → Settings → Bindings → Add → D1 database.** Variable name: `DB` (exactly that). Database: `gymsync`. **Save.**
3. Optional, under **Variables and Secrets** (Text):

   | Variable name | Default | What it means |
   |---|---|---|
   | `DAILY_LIMIT_PER_PERSON` | `300` | listens per Spotify account per day (on iPhone, about 15–25 an hour of training) |
   | `DAILY_LIMIT_TOTAL` | `1000` | listens per day for everyone together: your cap on the ACRCloud bill |

4. **Deployments → latest Production deployment → ⋯ → Retry deployment.**
5. Check: on your phone, **Setup → Owner only → Save & check server** should say "✓ Daily limits on: … Used today by everyone: …".

Days are counted in UTC. You (with the app password) are never limited. Invited friends count towards the limits too. Over a limit, GymSync stops and says "works again tomorrow" instead of calling ACRCloud. If the database can't be reached, it also refuses rather than risk a bill. To switch public joining off again, remove the `DB` binding and redeploy.

### How to join GymSync (send this to people)

> **GymSync** plays the gym's music in your headphones, from your own Spotify, in sync. You need an iPhone and Spotify Premium.
>
> 1. Open **https://gymsync-6xr.pages.dev** in Safari, tap **Setup**.
> 2. Under **1. Connect Spotify**, open **Not invited? Use your own Spotify app** and follow the 4 steps (about 5 minutes, once): make a free app at developer.spotify.com, paste in the address GymSync shows, tick Web API, then copy the app's **Client ID** back into GymSync.
> 3. Tap **Use my app & connect Spotify**, then do the short tests 2–5 on the same screen.
> 4. At the gym: open GymSync, tap **Start**, keep Safari open.

---

## 4. Build and test, one step at a time

Each part has its own test button on the **Setup** screen. Go in order: each step needs the one before it.

| Step | What it does | How to test | What you should see |
|---|---|---|---|
| **Owner only** (bottom of Setup) | Checks the Cloudflare function and which keys it has (never their values) | Type your `APP_PASSWORD` → **Save & check server** | ✓ Server reachable, ✓ ACRCloud keys found, ✓ Spotify Client ID found. Any ✗ line names the missing variable. Friends skip this. |
| **1. Connect Spotify** | Spotify login (finished by the GymSync server), token saved on the phone and refreshed automatically | **Connect Spotify** → Agree | ✓ Connected as *your name*, ✓ Access to GymSync's song recognition. "Invalid redirect URI" means the Spotify setting doesn't match the address shown in the Owner box exactly. |
| **2. Microphone** | Records 3 s from the mic (no voice processing, which would hurt music recognition) | Play music nearby → **Test microphone** → allow the mic → press play on the recording | ✓ Microphone works (peak 20–90%), and you hear the clip. If you use AirPods, check that "Mic used" says iPhone. |
| **3. Song recognition** | Records 9 s, sends it to ACRCloud, shows the song and position | Play a well-known song on a TV, laptop or speaker → **Identify a song** | ✓ Title and artist, plus "Right now it should be at about 1:23". Compare with the player's clock: it should match to about a second. |
| **4. Device & playback** | Finds your Spotify device and plays a song | Open the Spotify app, play then pause any song, come back → **Find my devices** → **Play test song** | Your iPhone is listed. If you ran step 3 within the last 10 min, the same song starts **in sync** with the speaker. That's the core feature, done by hand. |
| **5. Wake lock** | Keeps the screen on | **Test screen wake lock** | ✓ Wake lock works |
| **6. Full run** | The automatic loop | Headphones on, music on a speaker, tap **Start**, put the phone down | Within about 12 s Spotify plays the same song in sync. On iPhone, Spotify plays the song through; when it ends, Spotify pauses for about 10 s while GymSync listens to the next song, then plays that one in sync. The screen stays on. |

**Also test the "no device" message:** swipe Spotify away in the app switcher, then tap **Play test song**. You should get a clear message telling you to open Spotify. During a real run, GymSync catches up on its own when you come back to Safari.

**Fine-tuning sync:** headphones add a little delay (AirPods about 0.2 s). If Spotify sounds late, tap **Spotify is behind ▶**; if early, **◀ Spotify is ahead**. Each tap moves 0.25 s, and the setting is remembered. If every song starts a bit late, raise **Spotify start delay** in Settings.

---

## 5. At the gym

1. Open the Spotify app and play/pause any song, so it's awake as a device.
2. Open GymSync in Safari and tap **Start**.
3. Leave Safari open with the screen on and the phone face-up (don't cover the mic). Don't switch apps or lock the phone: iOS stops the microphone for background web pages. GymSync pauses and resumes by itself if you do.
4. Tap **Stop** when you're done. Spotify keeps playing; pause it from Control Center.

---

## 6. What to expect (honest limits)

* **On iPhone, Spotify pauses for about 10 s at each song change.** Safari can't use the microphone while another app plays audio: iOS stops Spotify, and a Spotify stopped that way refuses to restart from the background (confirmed on a real iPhone, December 2026). A website can't change this. So on iPhone GymSync:
  * lets each song play through without listening;
  * when the song should be ending, **pauses Spotify itself**, listens to the gym's next song, then starts it **at the exact right spot** (retrying for a few seconds if Spotify is slow to answer);
  * only notices a song the gym skips midway when the song it expected ends.
  * On Android or a computer it listens every 25 s instead, and switches to the iPhone way if it notices the mic pausing Spotify. Settings → *When to listen* lets you force either behaviour.
* **AirPods:** while the mic is on, iOS can switch AirPods to call-quality audio. Setup step 2 lets you pick the iPhone mic (Automatic tries to).
* **Gym remixes and DJ mixes** (sped-up "workout" versions, crossfades) may be recognised as the original, which won't line up. GymSync warns when the lengths differ and re-syncs if it drifts more than 2.5 s.
* **Songs not on Spotify** are shown, and Spotify is left alone.
* **Recognition costs.** At one listen per 25 s, an hour at the gym is about 140 recognitions. In "song ending" mode it's about 15–20.

---

## 7. Troubleshooting

| Message / symptom | Fix |
|---|---|
| "APP_PASSWORD is not set in Cloudflare yet" | Do section D, then **Retry deployment**. |
| "Wrong app password" | Re-type it in Setup → Owner only (it's case-sensitive). |
| "Spotify hasn't approved this account for this GymSync yet" | The owner adds that Spotify account's email under User Management (section F), then the person taps Connect Spotify again. |
| "You've used today's … listens" / "GymSync has reached its limit for today" | Daily limits (section G). It works again after midnight UTC. The owner can raise `DAILY_LIMIT_PER_PERSON` / `DAILY_LIMIT_TOTAL`. |
| "This GymSync doesn't accept personal Spotify apps yet" | The owner hasn't added the `DB` database (section G). |
| "That doesn't look like a Client ID" | Copy the **Client ID** from your Spotify app's Settings, not the Client secret. |
| Spotify page says "INVALID_CLIENT: Invalid redirect URI" (own app) | In your Spotify app's Settings, the Redirect URI must be exactly the address GymSync shows in Setup, including the `/` at the end. |
| "Spotify refused (…)" after using your own app | Tick **Web API** in your Spotify app, and log in with the Premium account that created the app. |
| "Your GymSync login has expired" | Setup → 1 → Disconnect, then Connect Spotify. Happens after 180 days or when `APP_PASSWORD` changes. |
| "ACRCloud rejected the signature / Access Key" | Re-copy `ACR_ACCESS_SECRET` / `ACR_ACCESS_KEY`; check `ACR_HOST` is from the same project; redeploy. |
| "Usage limit is reached" | ACRCloud trial or quota is over. Add billing, or add an `AUDD_API_TOKEN` as backup. |
| "No song recognised" often | Move closer to a speaker; keep the mic uncovered. Talking near the phone hurts. |
| Spotify "Invalid redirect URI" | The Redirect URI in your Spotify app must equal the one shown in Setup → Owner only, including the trailing `/`. |
| "Spotify isn't ready on this iPhone" | Open Spotify, play any song for a second, come back to Safari. |
| "Spotify says this needs Premium" | Log in (Setup → 1) with a Premium account. |
| Screen locks anyway | Turn off Low Power Mode, or set Settings → Display & Brightness → Auto-Lock → Never while training. |
| Page looks old after an update | Pull down to reload. |

---

## 8. For the curious: what's where

```
gymsync/
├── public/                  ← the web page (served by Cloudflare)
│   ├── index.html           main screen + Setup screen
│   ├── styles.css
│   ├── _headers             security headers, no-cache so updates show up
│   └── js/
│       ├── app.js           the sync loop, Start/Stop, Setup tests
│       ├── recorder.js      mic → 16 kHz WAV (releases the mic after each clip)
│       ├── recorder-worklet.js
│       ├── wav.js           WAV encoding
│       ├── spotify.js       PKCE login, search, devices, play
│       ├── sync.js          song matching, timing maths, when to listen next
│       └── settings.js      settings stored on the phone
├── functions/api/           ← Cloudflare Pages Functions (server side)
│   ├── identify.js          POST /api/identify  (needs a GymSync login or the app password)
│   ├── login.js             POST /api/login     (finishes the Spotify login with the owner's or the person's own app, hands out a GymSync login)
│   ├── status.js            POST /api/status    (setup check)
│   └── config.js            GET  /api/config    (public Spotify Client ID)
├── lib/
│   ├── recognition.js       ACRCloud request signing + parsing, AudD backup
│   └── server.js            who may use it (password or signed login), daily limits (D1), request handling
└── tests/                   npm test (unit), PW_CHANNEL=chromium node tests/browser.e2e.mjs (full loop in Chromium)
```

**The sync maths:** ACRCloud reports where the gym's song was when the clip *ended*. The phone notes that moment, and right before telling Spotify to play it computes:
`position = song position at clip end + time since the clip ended + start delay (0.5 s) + your fine-tune`.
"Time since the clip ended" covers the upload, recognition and Spotify search.
