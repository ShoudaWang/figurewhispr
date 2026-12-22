# Google sign-in and settings sync

FigureWhispr (this fork of OpenWhispr) has no OpenWhispr account. Dictation works with no
sign-in at all, on local models or your own API keys. Signing in with Google is
optional and does one thing: it keeps your settings in sync across your
computers.

## How it works

- Sign-in uses Google's OAuth flow for desktop apps: your browser opens, you
  approve, and Google redirects to a temporary `http://127.0.0.1:<port>`
  listener in FigureWhispr. The refresh token is encrypted with the OS keychain
  (Electron `safeStorage`) under `%APPDATA%\FigureWhispr\google-account\`.
- Settings are stored in a single file, `figurewhispr-settings.json`, in your
  Google Drive's hidden **app data folder** (scope `drive.appdata`). Only this
  OAuth client can read it, and it doesn't appear in your Drive file list.
- What syncs: every preference in Settings (models, providers, prompts,
  dictionary, snippets, hotkeys, tone, agent name, UI language). What doesn't:
  what belongs to one computer (microphone, connected calendars, note folder),
  onboarding state, and your API keys, unless you turn on **Include API keys**.
- Local edits upload about 5 seconds after you make them, and every pass (at
  launch, after an edit, every 15 minutes) merges both ways. FigureWhispr
  remembers what this computer and the account last agreed on, so it can tell
  which side changed each setting. If both changed the same one, the computer
  that syncs last keeps its value; dictionary words and snippets are merged one
  by one. On the first sync with an account, the account's settings win and
  both word lists are combined.
- Words, snippets and API keys from another computer apply at once. Other
  settings need a restart, which waits until nothing is being recorded or
  transcribed and no FigureWhispr window is in use. **Sync now** and **Restore
  from Google** restart right away unless something is recording.
- A setting this computer can't use (a hotkey another app has taken) stays as it
  was, here and in the account, until you change it on either side.
- **Include API keys** never replaces a stored key with an empty one. Turning it
  off removes the keys from the account on the next sync; another computer that
  still has it on puts its own back.
- **Reset app data** signs out of Google first, so your saved settings are kept.
  Sign in again to get them back. While a stock OpenWhispr profile exists on
  the computer, a reset leaves the downloaded models, which both apps share.
- If Google ends the sign-in (access revoked, password changed), Settings →
  Account says so and syncing stops until you sign in again.

## One-time setup: create an OAuth client

Google requires every app that signs users in to have its own OAuth client.
Create one in a Google Cloud project you control:

1. Open <https://console.cloud.google.com/> and create (or pick) a project.
2. **APIs & Services → Library**: enable the **Google Drive API**.
3. **APIs & Services → OAuth consent screen**: choose _Internal_ (Google
   Workspace orgs) or _External_. Add the scopes `openid`, `email`, `profile`
   and `.../auth/drive.appdata`. For _External_ in testing mode, add your
   Google account under **Test users**.
4. **APIs & Services → Credentials → Create credentials → OAuth client ID**,
   application type **Desktop app**.
5. Copy the client ID and client secret. (For desktop apps the "secret" is not
   confidential; Google's PKCE flow is what protects the sign-in.)

Then give them to FigureWhispr, either way:

- **In the app**: Settings → Account → paste the client ID and secret → Save.
- **At build/launch time**: put them in `%APPDATA%\FigureWhispr\.env` (or the
  project's `.env` for development):

  ```
  GOOGLE_OAUTH_CLIENT_ID=1234567890-abc.apps.googleusercontent.com
  GOOGLE_OAUTH_CLIENT_SECRET=GOCSPX-...
  ```

  A client saved in Settings takes precedence over the environment.

## Google Calendar

Integrations → Calendars → **Google Calendar** reuses the same Desktop client
(unless a build sets its own `GOOGLE_CALENDAR_CLIENT_ID`). In that client's
Cloud project:

1. **APIs & Services → Library**: enable the **Google Calendar API**.
2. **Google Auth Platform → Data Access**: add the scopes
   `https://www.googleapis.com/auth/calendar.events.readonly` and
   `https://www.googleapis.com/auth/calendar.calendarlist.readonly`. With an
   _Internal_ audience no review is needed; _External_ works for test users
   only.

Calendar has its own consent and tokens, so it can use a different Google
account than settings sync, and disconnecting it doesn't sign you out. Signing
out of settings sync keeps Calendar connected too: when both use the same
Google account, the access they share stays listed in your Google account until
you remove it there.
Without any Google client, the Home page's "Connect your calendar" card and the
Google Calendar row stay hidden. Microsoft Calendar needs
`MICROSOFT_CALENDAR_CLIENT_ID`, which only OpenWhispr's builds ship, so it's
hidden too.

## Gemini Ultrafast

Settings → Speech to Text → Dictation → **Gemini Ultrafast** sends the
recording _and_ the cleanup prompt to Gemini in one `generateContent` request,
so the cleaned-up text arrives after a single round trip instead of
transcribe → send transcript → clean up. It uses your Gemini API key, your
cleanup prompt, custom dictionary, language and tone settings. If the request
fails, or the answer can't be a transcript (cut off, or far longer than the
recording), the dictation falls back to your regular transcription and cleanup
setup. Dictations addressed to the voice agent ("Hey <agent name>, …") still
take the agent route after the single-pass transcript.

## Coming from OpenWhispr

FigureWhispr installs as its own app (`ai.figure.figurewhispr`, data in
`%APPDATA%\FigureWhispr`), so it can sit beside a stock OpenWhispr install. On
its first launch it copies the OpenWhispr profile from `%APPDATA%\open-whispr`:
settings, API keys, dictionary, history and recordings. Caches, the OpenWhispr
sign-in and workspace policy stay behind. Notes, folders and chats made while
signed in to OpenWhispr show up as this computer's own. Downloaded models are
shared, not copied. Both apps can run at once, but only one should own a given
hotkey.

If the copy fails (a full disk, a database OpenWhispr has locked), FigureWhispr
says so and closes without creating a profile, and tries once more on the next
launch. After a second failure it starts without the import.

## Bringing the OpenWhispr account back

Build with `VITE_ENABLE_OPENWHISPR_ACCOUNTS=true` to restore the original
OpenWhispr account, cloud and workspace features (`src/config/accounts.ts`).
