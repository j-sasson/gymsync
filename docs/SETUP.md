# Running your own copy

You need a Spotify Premium account and free accounts with Cloudflare and ACRCloud. ACRCloud is free for 14 days, then charges per recognition.

## 1. Put it online with Cloudflare Pages

1. Fork this repository.
2. In the Cloudflare dashboard, go to **Workers & Pages → Create → Pages** and import the fork.
3. Set the production branch to `main` and the build output directory to `public`. Leave the build command empty.
4. Deploy, and note the address: `https://<project>.pages.dev`.

## 2. Create an ACRCloud project

1. In the ACRCloud console, create an **Audio & Video Recognition** project.
2. Choose **Recorded audio**, **Audio Fingerprinting** and the **ACRCloud Music** bucket. Turn on the **Spotify** ID integration.
3. Copy the host, access key and access secret.

## 3. Create a Spotify app

1. In the [Spotify developer dashboard](https://developer.spotify.com/dashboard), create an app with **Web API** ticked.
2. Add `https://<project>.pages.dev/` as a redirect URI, including the final `/`.
3. Copy the Client ID. The client secret isn't needed.

## 4. Add the keys to Cloudflare

Under **Settings → Variables and Secrets**, add these for Production, then redeploy:

| Name | Value |
|---|---|
| `APP_PASSWORD` | A long, random password. It also signs logins, so changing it logs everyone out. |
| `ACR_HOST` | For example `identify-eu-west-1.acrcloud.com` |
| `ACR_ACCESS_KEY` | From ACRCloud |
| `ACR_ACCESS_SECRET` | From ACRCloud |
| `SPOTIFY_CLIENT_ID` | From Spotify |
| `AUDD_API_TOKEN` | Optional: uses AudD as a backup |

## 5. Set up the phone

1. Open the address in Safari and allow the microphone.
2. Tap **Setup**, open **Owner only**, enter the app password and tap **Save & check server**.
3. Work through the steps on that screen. Each one has its own test button.

To use it, open Spotify and play any song for a second, then go back to GymSync and tap **Start**. Keep Safari open and the screen on.

## Inviting people

Spotify allows up to 5 users. In the Spotify dashboard, open your app's **User Management** and add each person's name and Spotify email. They open the address, tap **Setup**, then **Connect Spotify**. They don't need the password.

## Daily limits (optional)

Limits cap the recognition bill. The owner isn't limited.

1. In Cloudflare, create a **D1** database.
2. In the Pages project, go to **Settings → Bindings** and add the database with the variable name `DB`.
3. Optionally set `DAILY_LIMIT_PER_PERSON` (default 300) and `DAILY_LIMIT_TOTAL` (default 1000).
4. Redeploy.

## Common problems

| Problem | Fix |
|---|---|
| "Invalid redirect URI" | The address in the Spotify dashboard must match the one shown in Setup exactly, including the final `/`. |
| "Spotify hasn't approved this account" | Add the person under User Management. |
| "Spotify on this iPhone didn't respond" | Open Spotify, play a song for a second, then go back to Safari. |
| ACRCloud rejects the key or signature | Check that the host, key and secret come from the same project, then redeploy. |
| Songs are rarely recognised | Move closer to a speaker and keep the microphone uncovered. |
