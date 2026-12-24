# Albumist

**Turn folders of photos into a printed album, an album for a tablet or a digital photo frame, and a slideshow
video, on your own computer or on your phone.** macOS, Windows, Android and iPhone, open source (GPL-3.0).

Website: **[negrutlaurentiu.github.io/albumist](https://negrutlaurentiu.github.io/albumist/)**

<p align="center">
  <img src="docs/screenshots/05-editor-pocket-album.png" width="49%" alt="The album editor with a slip-in album: pages drawn to scale, with crop, date and resolution badges">
  <img src="docs/screenshots/08-video-studio-dark.png" width="49%" alt="The video studio in dark mode: preview frame, transition settings and the filmstrip">
</p>

You point Albumist at your photo folders. It reads when each photo was taken, sorts them, and lays them out on the
pages of the album you picked. You rearrange what you like, then export:

| Output | What you get |
|---|---|
| Printed album | Print-ready JPEGs at the format's size and resolution (300 dpi by default), one per slot or one per photobook page |
| Screen album | One image per screen at its exact pixel size, for a TV, tablet or digital photo frame |
| Slideshow | An MP4 video with transitions, a slow Ken Burns zoom, captions and a title card |

Everything runs locally: no account, no upload, no network. **Your photos are never modified.**

The interface is in Romanian (default) and English.

## Download

Latest release: **[github.com/negrutlaurentiu/albumist/releases/latest](https://github.com/negrutlaurentiu/albumist/releases/latest)**

| System | Download | Needs |
|---|---|---|
| macOS | [Albumist-0.6.0-mac.dmg](https://github.com/negrutlaurentiu/albumist/releases/download/v0.6.0/Albumist-0.6.0-mac.dmg) | macOS 14 Sonoma or later, Apple silicon (M1 or newer) |
| Windows | [Albumist-0.5.0-setup.exe](https://github.com/negrutlaurentiu/albumist/releases/download/v0.5.0/Albumist-0.5.0-setup.exe) | Windows 10 or 11, 64-bit |
| Android | [Albumist-android.apk](https://github.com/negrutlaurentiu/albumist/releases/download/v0.6.0/Albumist-android.apk) | Android 8 or later |
| iPhone, iPad | [negrutlaurentiu.github.io/albumist/app](https://negrutlaurentiu.github.io/albumist/app/), then Share → Add to Home Screen | iOS / iPadOS 16.4 or later |

The Mac build is made on an Apple silicon Mac, so it runs on Apple silicon only. On an Intel Mac,
[build it from source](#build-from-source) on that Mac.

### First open (unsigned builds)

The builds are not signed with a paid developer certificate, so the system asks once before the first start.

- **macOS 15 and later:** open the `.dmg` and drag Albumist to Applications. Open it once; macOS says it cannot
  check it. Go to **System Settings → Privacy & Security**, scroll down, click **Open Anyway** and confirm.
- **macOS 14:** in Applications, **right-click Albumist → Open**, then **Open** again.
- **Windows:** if SmartScreen shows "Windows protected your PC", click **More info → Run anyway**. The installer
  needs no admin rights; it adds a Start menu shortcut and an uninstaller.

## On your phone

The phone app is the same album editor, standalone: no server, no account, no upload. You pick photos with the
phone's own picker (which also lists what Google Photos or iCloud can give it), lay out the album, and export the
print files as a ZIP or a slideshow as an MP4, all on the phone. **Photos never leave the phone.**

- **Android:** install `Albumist-android.apk` from the release. Every file of the app is inside the APK and it has no
  internet permission, so it works offline from the first launch. Its Gallery groups the phone's photos by event, place
  and date, and one tap selects a whole trip. Other apps can share photos into it. A new version
  is a new APK. Opening the web app in Chrome and installing it from there works too.
- **iPhone and iPad:** open [negrutlaurentiu.github.io/albumist/app](https://negrutlaurentiu.github.io/albumist/app/) in
  Safari and choose Share → Add to Home Screen. GitHub Pages only delivers the app's files; after the first open it
  starts offline.

Step-by-step guides with pictures: [negrutlaurentiu.github.io/albumist/telefon.html](https://negrutlaurentiu.github.io/albumist/telefon.html).
The code is in [`mobile/`](mobile/README.md).

## Add from cloud

On the computer, "Add from cloud" (in the editor's menu, the album settings and the new-album wizard) brings in photos
kept by other services, and **needs no account for most of them**:

- **Synced folders used in place:** OneDrive, iCloud Drive, iCloud Photos (Windows), Dropbox, Google Drive and
  WhatsApp Desktop folders already on this computer are found and added like any other folder. Photos that are only
  in the cloud are counted and left out until you agree to download them.
- **Archives:** Google Takeout exports (several parts are read together, with their `.json` dates), icloud.com
  downloads or any zip are copied into `Pictures/Albumist Imports`; the archive itself is only read.
- **The macOS Photos app:** pick an album; its photos are exported into `Pictures/Albumist Imports`.
- **Google Photos directly (optional):** picking straight from a Google account needs a Google client set up once,
  see [docs/google-photos-setup.md](docs/google-photos-setup.md). Without it, use a Takeout export.

## Features

- **Several folders per album**, subfolders included. Add or remove folders later, in the album's settings.
- **[Add from cloud](#add-from-cloud):** OneDrive, iCloud, Dropbox, Google Drive and WhatsApp folders, Google Takeout
  and icloud.com archives, and albums of the macOS Photos app.
- **Dates from everything:** EXIF, Google Takeout `.json` sidecars, file names (`IMG_20240315_…`, WhatsApp,
  screenshots), dated folder names, and the file's date as a last resort. Exact duplicates are set aside.
- **Fix wrong or missing dates (old cameras whose clock was never set):** the album's Dates panel flags folders whose
  dates look wrong (a reset clock on 1 January, a camera a year off, photos with no date) and proposes a date from the
  folder name: day, month, year, Christmas, New Year's Eve, Orthodox Easter, Pentecost. Accept it in one click, tag a
  folder or a selection with a day, month or year, or fix a camera's clock by giving the real date of one photo: every
  photo from that camera in the folder moves by the same offset. You see the effect before applying it, everything
  is undoable, and the photo files are never changed.
- **34 ready-made formats** from a [study of the albums sold in Romania](docs/market-research-ro-2026-12.md):
  slip-in albums, glue-in and self-adhesive albums, single prints, photobooks and screens.
- **44 standard sizes and 12 page templates:** prints from 9×13 to 40×60 cm, A6 to A3 and US Letter, photobook
  pages, square books, Full HD and 4K screens, iPads, Android tablets, digital photo frames (7″ to 15.6″), phone and
  Instagram. Or your own grid.
- **Prints in each photo's own orientation:** the single-print formats print every photo standing or lying, like the
  photo itself, so nothing is cut beyond the difference in aspect ratio.
- **Smart layout:** portrait photos go to portrait slots and landscape to landscape, in date order.
- **Editor:** drag to swap, drag from the photo drawer, rotate, move the crop, put two photos in one slot, remove,
  undo/redo. Badges flag a heavy crop, a low resolution and an uncertain date.
- **Album settings:** rename, add or remove folders, find new photos, change the format, pick the export folder.
- **Export where you choose.** An export never overwrites anything: if the folder already holds files, it writes
  `<album> (2)` next to it. An `album.txt` lists what goes where.
- **Slideshow and MP4:** crossfade, through black, slide or zoom transitions, Ken Burns motion, date or folder
  captions, a title card. Sizes from 720p to 4K, plus photo frames, tablets, phone (vertical), 4:5 and square.
- **Formats read:** JPEG, HEIC/HEIF, PNG, WebP, TIFF.

### Screenshots

<table>
  <tr>
    <td><a href="docs/screenshots/01-home.png"><img src="docs/screenshots/01-home.png" width="250" alt="Home: three albums"></a><br><sub>Your albums</sub></td>
    <td><a href="docs/screenshots/02-new-album-folders.png"><img src="docs/screenshots/02-new-album-folders.png" width="250" alt="New album: two photo folders"></a><br><sub>New album: one or more folders</sub></td>
    <td><a href="docs/screenshots/03-format-standard-sizes.png"><img src="docs/screenshots/03-format-standard-sizes.png" width="250" alt="Format step: standard sizes"></a><br><sub>Format: standard sizes</sub></td>
  </tr>
  <tr>
    <td><a href="docs/screenshots/04-format-ready-made.png"><img src="docs/screenshots/04-format-ready-made.png" width="250" alt="Format step: ready-made albums, grouped"></a><br><sub>Format: ready-made albums</sub></td>
    <td><a href="docs/screenshots/05-editor-pocket-album.png"><img src="docs/screenshots/05-editor-pocket-album.png" width="250" alt="Editor: slip-in album with badges"></a><br><sub>Editor: a slip-in album</sub></td>
    <td><a href="docs/screenshots/06-album-settings.png"><img src="docs/screenshots/06-album-settings.png" width="250" alt="Album settings with three folders"></a><br><sub>Album settings</sub></td>
  </tr>
  <tr>
    <td><a href="docs/screenshots/07-screen-album-en.png"><img src="docs/screenshots/07-screen-album-en.png" width="250" alt="Screen album for a 10.1 inch photo frame, English interface"></a><br><sub>Photo frame album (English)</sub></td>
    <td><a href="docs/screenshots/08-video-studio-dark.png"><img src="docs/screenshots/08-video-studio-dark.png" width="250" alt="Video studio, dark mode"></a><br><sub>Video studio (dark mode)</sub></td>
    <td><a href="docs/screenshots/09-export-en.png"><img src="docs/screenshots/09-export-en.png" width="250" alt="Export dialog, English interface"></a><br><sub>Export (English)</sub></td>
  </tr>
</table>

The screenshots use generated test pictures (`tools/make_sample_photos.py`), not real photos.

## Build from source

Both builds are PyInstaller one-folder, windowed apps with the web UI, HEIC support and the native web view inside.
The version in the file names comes from `__version__` in `app/albumist/__init__.py`.

### macOS

You need Python 3.12 from [uv](https://docs.astral.sh/uv/) or [python.org](https://www.python.org/downloads/macos/).

```bash
git clone https://github.com/negrutlaurentiu/albumist.git && cd albumist

# a build venv on a portable Python (uv shown; python.org's python3.12 -m venv .venv-dist works too)
uv python install 3.12.13
uv venv --python 3.12.13 .venv-dist
uv pip install --python .venv-dist/bin/python -r app/requirements.txt "pyinstaller>=6.10"

bash packaging/build_mac.sh    # -> dist/Albumist.app and dist/Albumist-<version>-mac.dmg
```

- **Why `.venv-dist`:** Homebrew's Python bundles OpenSSL and other libraries built for your Mac's own macOS, so an
  app built on it only opens on that macOS or later. The script uses `.venv-dist` when it exists (`PYTHON=...`
  overrides it).
- **Why macOS 14:** PyAV's wheels (the MP4 export) need it. The script reads the built app's minimum macOS and stops,
  naming the libraries, if anything raises it above 14.0 (`MAX_MACOS=15.0` accepts a higher one).
- The app is signed ad hoc and not notarized, and it is built for the architecture of the Mac that builds it.

### Windows

You need Python 3.12 from [python.org](https://www.python.org/downloads/windows/) (on PATH) and
[Inno Setup 6](https://jrsoftware.org/isinfo.php) for the installer.

```powershell
git clone https://github.com/negrutlaurentiu/albumist.git; cd albumist
./packaging/build_windows.ps1    # -> dist\Albumist-<version>-setup.exe
```

The script creates `.venv`, installs the requirements and PyInstaller, builds `dist\Albumist\`, then runs Inno
Setup. If PowerShell blocks scripts, run `powershell -ExecutionPolicy Bypass -File packaging\build_windows.ps1`;
`-Python C:\path\to\python.exe` picks another Python. Albumist uses the Edge WebView2 runtime that ships with
Windows 10 and 11.

### Build and release

Releases are built and published from the maintainer's Mac, with no CI. One script checks the tag, builds the macOS,
Android and site files from it, and publishes them:

```bash
git tag -a v0.6.0 -m "Albumist 0.6.0" && git push origin v0.6.0   # the tag must match __version__
bash packaging/release_local.sh 0.6.0                                # checks and builds into dist/, publishes nothing
bash packaging/release_local.sh 0.6.0 --windows-exe ~/Downloads/Albumist-0.6.0-setup.exe --publish
```

It checks out the tag in a temporary worktree, so commits made after the tag never reach the files, and runs:

1. the Python suite (`.venv`) and `packaging/check_mobile.sh`: the phone app's data, goldens and EXIF fixtures are
   regenerated and compared, every script is parsed, the app shell is checked and the node tests run;
2. `dist/Albumist-<version>-mac.dmg`: `packaging/build_mac.sh` with `.venv-dist`;
3. `dist/Albumist-android.apk`: `packaging/build_android.sh` builds it signed with the release key, verifies the
   signature and checks the certificate and version ([mobile/android/README.md](mobile/android/README.md#releases));
4. `dist/site/`: `packaging/publish_site.sh` puts `site/` and the phone app (`mobile/app/` at `app/`, `__BUILD__` in
   `sw.js` stamped with the last commit that changed it) together;
5. `dist/release-notes.md`: a desktop and an Android paragraph, with the APK's signing certificate.

`--publish` then creates the GitHub Release "Albumist 0.6.0" (or reuses it), uploads the files (replacing ones of
the same name), puts the two paragraphs into its notes, commits `dist/site` to the `gh-pages` branch and pushes it.
It refuses uncommitted changes and a tag that is not on GitHub. Rerunning is safe. Logs: `build/release/logs/`.

- **Needed on the Mac:** `.venv` and `.venv-dist` (above), Node 22+, Android Studio (its JDK) with the SDK in
  `~/Library/Android/sdk`, the signing key folder `~/Documents/Albumist-Android-Key` (`ALBUMIST_KEY_DIR` points
  elsewhere), and `gh` logged in for `--publish`.
- **Windows:** build the installer on a Windows PC with `packaging/build_windows.ps1` (above), copy
  `dist\Albumist-<version>-setup.exe` to the Mac and pass it with `--windows-exe`. A later
  `--windows-exe ... --publish` run adds it to a release published without it.
- **The site between releases:** `bash packaging/publish_site.sh --ref origin/main --push`.
- **GitHub Pages must serve the `gh-pages` branch** (Settings → Pages → Deploy from a branch → `gh-pages`, `/ (root)`).
  The scripts never change that setting; `--publish` warns when it is different.

## Run from source

Python 3.11 or later:

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r app/requirements.txt    # Pillow, pillow-heif, pywebview, av (PyAV)

cd app
../.venv/bin/python -m albumist              # desktop window
../.venv/bin/python -m albumist --browser    # in your browser instead (Ctrl+C to stop)
```

Options: `--port N` (default: a free port), `--data DIR` (app data folder), `--debug`, `--version`.
On Windows use `.venv\Scripts\python`.

A test library of generated pictures: `.venv/bin/python tools/make_sample_photos.py sample-photos --count 120`.

### Tests

```bash
cd app && ../.venv/bin/python -m unittest -v
```

Standard-library `unittest` only; every test works on generated images in a temporary folder. The phone app's
tests run on Node 22 or later with no npm packages: `node --test "mobile/tests/**/*.test.mjs" mobile/tests/parity/run.mjs`
(see [mobile/README.md](mobile/README.md)). `bash packaging/check_mobile.sh` runs every phone-app check a release
runs; use it before committing a change to `mobile/`, `tools/gen_*.py` or `app/albumist/*.py`.

### Project layout

```
app/albumist/        the app: local server, scan, dates, formats, layout, export, video, desktop shell
app/albumist/web/    the interface (vanilla HTML/CSS/JS, no build step)
app/tests/           unittest suite
packaging/           PyInstaller spec, macOS, Windows and Android build scripts, Inno Setup script, icons, release scripts
tools/               make_sample_photos.py (test library), the generators of the phone app's data and goldens
mobile/app/          the phone app (vanilla ES modules): the iPhone PWA and the files inside the Android APK
mobile/android/      the Android WebView shell (Gradle) that bundles mobile/app/
mobile/tests/        node:test suites, parity goldens, the end-to-end phone walk
site/                product page: GitHub Pages (gh-pages branch, packaging/publish_site.sh), locally site/serve.sh -> http://127.0.0.1:8090
docs/                market study, screenshots
SPEC.md              the specification
```

## Privacy

- **Your photos are never modified.** Albumist only reads the photo folders. It never writes, renames, moves or
  deletes anything in them, and it refuses an export or a video inside one of them.
- **Nothing leaves your computer.** No account, no upload, no telemetry, no network calls. The window talks to a
  small server on `127.0.0.1` that only the app can use (a random token per run). The one exception is opt-in:
  "Pick from Google Photos", when a Google client is installed, signs in through your browser and downloads the
  photos you pick from Google; the sign-in token stays in memory for that pick only.
- **Photos from the cloud are not downloaded behind your back.** A OneDrive or iCloud folder is read from what is
  already on this computer; photos kept only in the cloud are counted and left out until you confirm downloading them.
  Imported archives, Photos albums and Google picks are copied into `Pictures/Albumist Imports`, never into a synced
  folder; the archives themselves are only read.
- Album layouts and thumbnails live in the app data folder: `~/Library/Application Support/Albumist` (macOS),
  `%APPDATA%\Albumist` (Windows), `~/.local/share/albumist` (Linux, from source). Uninstalling on Windows asks before
  deleting it.

## License

Albumist is licensed under the [GNU General Public License v3.0](LICENSE).

The builds bundle third-party components, listed with their licenses and sources in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). The reason for the GPL: the MP4 export uses PyAV, whose wheels
contain FFmpeg built with x264 and x265, which are GPL-licensed. The source of each release is this repository at
its tag.
