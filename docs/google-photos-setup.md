# Google Photos direct selection: owner setup

Albumist can let a user pick photos straight from Google Photos ("Add from cloud" → "Google Photos: pick
directly"). This uses Google's **Photos Picker API**, which needs a Google Cloud project and an OAuth client owned
by you. Until that client is installed, the card shows the Google Takeout guide and says that direct selection is
not enabled in this build. Every other "Add from cloud" source works without any of this.

Cost: free. No billing account is needed.

## What you need

- A Google account to own the Cloud project.
- About 15 minutes.
- For public use (anyone, not only people you name): a homepage and a privacy policy page on the Albumist site, and
  1 to 2 weeks for Google's review (see "Releasing to everyone").

## 1. Create the project and enable the API

1. Open https://console.cloud.google.com and sign in.
2. In the project picker at the top, choose **New project**. Name it `Albumist` and click **Create**. Make sure the
   new project is selected in the picker before you continue.
3. Open **APIs & Services → Library**, search for **Google Photos Picker API** and click **Enable**.
   It is not the "Google Picker API" (that one is for Google Drive).

## 2. Set up the consent screen

Google's console calls this section **Google Auth Platform** (older consoles: **APIs & Services → OAuth consent
screen**).

1. Click **Get started**.
   - App name: `Albumist`
   - User support email: your address
   - Audience: **External**
   - Contact information: your address
   - Accept the policy and click **Create**.
2. **Branding** (needed for verification; optional while testing):
   - App home page: `https://negrutlaurentiu.github.io/albumist`
   - Privacy policy: `https://negrutlaurentiu.github.io/albumist/privacy.html` (the page must exist on the site)
   - Authorized domain: `negrutlaurentiu.github.io`. Whether Google accepts a `github.io` address is not verified;
     if it is refused, a custom domain pointed at GitHub Pages is needed (about 10 to 15 EUR per year).
   - Click **Save**.
3. **Data Access → Add or remove scopes**. In **Manually add scopes**, paste
   `https://www.googleapis.com/auth/photospicker.mediaitems.readonly`, click **Add to table**, then **Update** and
   **Save**. This is the only scope Albumist asks for.
4. **Audience → Test users → Add users**: add the Google accounts of the people who will use it (yourself
   included). While the app is in **Testing**, only these accounts (at most 100) can sign in, and Google asks them to
   consent again after 7 days.

## 3. Create the Desktop client

1. **Clients → Create client**.
2. Application type: **Desktop app**. Name: `Albumist desktop`. Click **Create**.
   A "Web application" client does not work: Albumist receives Google's answer on its own local address
   (`http://127.0.0.1:<port>/oauth/google`), which Google allows only for Desktop clients. No redirect URI needs to
   be entered.
3. In the dialog that follows, click **Download JSON**. Do it now: newer consoles show the client secret only at
   creation. If it is lost, open the client and add a new secret.

## 4. Install the client in Albumist

Rename the downloaded file to `google_client.json`. Albumist reads it as downloaded (`{"installed": {...}}`) or in
the short form:

```json
{"client_id": "1234567890-abc.apps.googleusercontent.com", "client_secret": "GOCSPX-..."}
```

Put it in Albumist's data folder:

| System | Folder |
|---|---|
| macOS | `~/Library/Application Support/Albumist/` |
| Windows | `%APPDATA%\Albumist\` |
| Linux | `~/.local/share/albumist/` (or `$XDG_DATA_HOME/albumist/`) |
| Started with `--data DIR` | `DIR` |

To ship the client inside a build instead, place the file at `app/albumist/google_client.json` before building; the
packaging must include it next to the `albumist` package. A file in the data folder wins over a bundled one.

A Desktop client's secret is not confidential: Google's guidance for installed apps says it cannot be kept secret
and may ship with the app. Albumist protects the sign-in with PKCE and a single-use `state` instead.

Restart Albumist. If the card still says direct selection is not enabled, the file was not found or not accepted;
the app log names `google_client.json` and the reason (never its values).

## 5. Check it works

1. In Albumist: **Add from cloud → Google Photos: pick directly**.
2. Your browser opens Google's sign-in. While the app is in Testing, Google shows "Google hasn't verified this app":
   choose **Continue**. Allow access to the photos you select.
3. Google Photos opens its picker in the same tab. Select a few photos (albums are found by typing the album name in
   the search box) and click **Done**. The tab closes.
4. Albumist downloads the photos into `~/Pictures/Albumist Imports/google-YYYYMMDD-HHMM/` and adds that folder to the
   album.

## What users should know

- At most 2,000 items per pick. Picking more means a second pick.
- Google removes the location (GPS) from downloaded photos. The capture date stays.
- Videos are skipped in this version (Google only offers a re-encoded copy, not the original).
- Nothing is stored: Albumist keeps the access only in memory for one pick, does not ask for offline access, and
  closes Google's selection session when it is done. Users can remove Albumist's access at any time at
  https://myaccount.google.com/connections.

## Releasing to everyone

While the app is in Testing, only the named test users can use it. For everyone:

1. **Audience → Publish app**.
2. Verify the site's domain in Google Search Console (https://search.google.com/search-console).
3. Record an unlisted YouTube video, in English, that shows the sign-in and consent screens and the client ID.
4. **Verification Center**: submit for verification with the scope justification ("the user selects photos in
   Google Photos to print them in a photo album; files are downloaded to the user's computer only").

Google states up to 10 days for the review. No fee is charged for this scope. Until the review passes, a published
but unverified app shows the "unverified app" warning and is limited to 100 new users in total.

## Troubleshooting

| Message | Cause |
|---|---|
| `Error 400: redirect_uri_mismatch` | The client is not of type **Desktop app**. |
| `Access blocked: ... has not completed the Google verification process` | The account is not in **Test users**. |
| Albumist reports that Google Photos did not open a selection | The **Google Photos Picker API** is not enabled in the project. |
| Consent screen again after a week | Normal while the app is in Testing. |
