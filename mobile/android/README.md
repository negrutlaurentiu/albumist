# Albumist for Android

A small native app (Java, no Kotlin, no npm) whose only screen is a WebView showing the phone app from `mobile/app/`.
The app's files are copied into the APK at build time and served from
`https://appassets.androidplatform.net/app/` by androidx.webkit's `WebViewAssetLoader`, so:

- it works offline from the first launch, and nothing is fetched at run time;
- every APK update brings its own copy of the app (there is no service worker cache to go stale);
- the APK has **no INTERNET permission**: photos and albums stay on the phone.

iPhone users get the same app as a PWA from GitHub Pages; see `mobile/README.md`.

## What the native shell adds

A WebView lacks a few things a browser has. The shell (`app/src/main/java/io/github/negrutlaurentiu/albumist/`) adds them:

| The page does | The shell answers with |
|---|---|
| `<input type=file accept="image/*" multiple>` | the system photo picker (Google Photos cloud items included; on Android 8 to 10 the version Google Play services installs) |
| `<input type=file accept=".jpg,.jpeg,...">` | the document picker (Drive, OneDrive, Downloads, WhatsApp), multi-select |
| save an export (`export/save.js` `saveBlob`, `saveZip`) | `window.AlbumistAndroid` writes it to **Downloads** (MediaStore; Android 8 and 9 ask for the storage permission once) |
| share an export (`shareFiles`) | the files are staged in the app's private cache and handed to the **share sheet** through a FileProvider |
| nothing: another app shares photos to Albumist | `ACTION_SEND` / `ACTION_SEND_MULTIPLE` of images; the page lists and reads them through `import/picker.js` |
| a link to another site | opens in the phone's browser, never inside the app |
| Back | closes an open sheet, then goes back a screen, then leaves the app |
| the page's renderer dies (out of memory during an export) | a fresh WebView on the albums list; albums are already saved |

Light and dark mode follow the phone (the page gets `prefers-color-scheme`), and the page sits between the system bars
and above the keyboard.

### The bridge: `window.AlbumistAndroid`

The page owns the contract (`mobile/app/export/save.js`, `mobile/app/import/picker.js`); `NativeBridge.java` implements it:

| Method | Returns |
|---|---|
| `saveBegin(name, mime, size, target)` with target `"downloads"` or `"share"` | a token, or `""` when refused |
| `saveChunk(token, base64)` | `true`, or `false` after which the file is dropped |
| `saveEnd(token)` | `"ok"` or `"error:<reason>"` |
| `shareStaged(title)` | `"ok"` (the share sheet opens with every file staged since the last call) |
| `sharedFiles()` | JSON `[{url, name, type, size, lastModified}]`, each `url` on the app's own origin (`/shared/...`) |
| `clearShared()` | nothing; the shared files' URLs stop working |

What the bridge accepts, so a page bug cannot write anything else: the file types Albumist exports (`.zip`, `.mp4`,
`.jpg`, `.png`, `.webp`, `.txt`; the type follows the extension), a sanitised name (last path segment, no control or
bidi characters, at most 200 UTF-8 bytes), at most 2 GiB, and exactly the announced number of bytes. Incoming shares
are only `content://` URIs from other apps; a `file://` URI or Albumist's own FileProvider is refused.

### Privacy settings

- No INTERNET permission; any request outside the app's origin is answered 403 inside the app.
- No cloud backup (`allowBackup=false`, and `data_extraction_rules.xml` excludes everything from cloud backup); a
  device-to-device transfer to a new phone still carries the albums over.
- WebView Safe Browsing lookups and usage metrics are off; the WebView cannot read `file://` or `content://` URLs.
- Albums (IndexedDB) and photo copies (OPFS) live in the app's private storage.

## Building

Needs a JDK 17 or newer and the Android SDK (the build downloads platform 37 and build-tools 36.0.0 itself once the
SDK licences are accepted). From this folder:

```sh
./gradlew testDebugUnitTest assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

- `bundle<Variant>WebApp` copies `../app/` into the APK's `assets/app/`, without `sw.js`. Change the phone app in
  `mobile/app/`, never in the build folder.
- `-PalbumistVersion=0.5.0` sets the version; the versionCode is derived from it (0.5.0 gives 5000), so each release
  can update the previous one. Without it the version is `0.0.0-dev`.
- The debug build can be inspected from desktop Chrome at `chrome://inspect`; the release build cannot.
- `assembleRelease` signs with the key named by `ALBUMIST_KEYSTORE`, `ALBUMIST_KEYSTORE_PASSWORD`, `ALBUMIST_KEY_ALIAS`
  and `ALBUMIST_KEY_PASSWORD`, or with the local debug key when they are not set.
- The launcher icon is drawn from the desktop icon's art: `python mobile/android/make_icons.py` (from the repository
  root, with Pillow) rewrites the `mipmap-*/ic_launcher_{foreground,monochrome}.png` files.

## Releases

The release APK is built on the maintainer's Mac. `packaging/build_android.sh` runs the unit tests and
`assembleRelease`, then checks the result: `apksigner verify`, the signing certificate (it must be the release key
below) and the versionName/versionCode. `packaging/release_local.sh` runs it for every release from the tag and
attaches the APK to the tag's GitHub Release as `Albumist-android.apk`; the release notes get one Android paragraph
with the certificate's SHA-256. The site links `releases/latest/download/Albumist-android.apk`.

```sh
bash packaging/build_android.sh        # from the repository root; version from app/albumist/__init__.py
                                       # -> dist/Albumist-android.apk
```

It uses Android Studio's JDK and the SDK in `~/Library/Android/sdk` (`JAVA_HOME` and `ANDROID_HOME` override them).

### Signing key

The release key lives on the maintainer's Mac, outside every repository, in `~/Documents/Albumist-Android-Key/`:
`albumist-release.jks` (alias `albumist`) and `keystore-password.txt` (one password for the store and the key).
`ALBUMIST_KEY_DIR` points the scripts at another folder. `build_android.sh` reads the password into Gradle's
environment only, and refuses an APK whose certificate is not this one:

```
43:E9:56:E8:C9:64:6D:B2:78:FF:9A:28:79:A7:6D:3E:42:81:0B:09:75:61:DC:68:ED:40:E3:43:71:D0:0C:B3
```

Keep an offline copy of the folder (a USB stick, a password manager). Android installs an update only when it is
signed with the same key: **a lost key means every user must uninstall, which deletes their albums, before they can
update.** `mobile/android/make-keystore.sh` made the key and refuses to replace it; a fork runs it once for its own.

## Tests

- `./gradlew testDebugUnitTest`: JVM tests of the rules the shell applies to untrusted input (`FileNamesTest`,
  `SaveRequestTest`, `AssetPathsTest`).
- Checked on an emulator (Android 16, API 36, WebView 134) on 2026-12-23, not part of the release checks: the app loads offline from
  the APK, OPFS and IndexedDB work, requests outside the app are refused, the bridge refuses bad names, types, sizes and
  base64, a ZIP and a 5 MB file reach Downloads byte-identical (about 35 MB/s through the bridge), same names are kept
  apart, the share sheet opens with staged files, `SEND_MULTIPLE` from another app reaches `picker.js` with intact
  bytes, a share without read access and a `file://` share are refused, both pickers return files (EXIF dates intact),
  cancelling fires `cancel`, Back closes a sheet and then goes back, an outside link opens the browser, the app
  recovers from a renderer crash, dark mode and the minified release build work.
- Not checked yet, on real phones: the pickers on Samsung and Xiaomi, sharing from Google Photos and WhatsApp, the
  Android 8 and 9 storage permission, export memory use on a low-end phone.

## Known behaviour

- The system photo picker gives the page a neutral name (`1000012345.jpg`) and the pick time as `lastModified`;
  EXIF dates come through. Dates that only live in a file name (WhatsApp photos) need the files picker or a share.
- Google has announced that from 2027 sideloaded APKs must come from a registered developer (a Play Console account,
  25 USD once, with an ID check). Until the key's owner registers, some phones may refuse the APK; the PWA is not
  affected.
