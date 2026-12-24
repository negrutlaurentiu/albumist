# Third-party software in Albumist

Albumist's own code is licensed under the GNU General Public License v3.0 (see `LICENSE`).

The installable builds (the macOS `.dmg` and the Windows `-setup.exe`) also contain the third-party
components below. Some of them are licensed under the GPL (x264, x265), which is why Albumist itself is
GPL-3.0: the builds as a whole are distributed under the GPL.

| Component | Version in the builds | License | Source |
|---|---|---|---|
| CPython | 3.12 | PSF License | https://www.python.org/downloads/source/ |
| Pillow | 13.0.0 | MIT-CMU (HPND) | https://github.com/python-pillow/Pillow |
| ↳ libjpeg-turbo, libpng, zlib, libtiff, libwebp, openjpeg, lcms2, freetype, harfbuzz | bundled by Pillow | BSD-style / IJG / zlib / libtiff / MIT / FreeType (FTL) | https://github.com/python-pillow/pillow-wheels |
| pillow-heif | 1.9.0 | BSD-3-Clause | https://github.com/bigcat88/pillow_heif |
| ↳ libheif, libde265 | bundled by pillow-heif | LGPL-3.0 | https://github.com/strukturag/libheif, https://github.com/strukturag/libde265 |
| ↳ x265 | bundled by pillow-heif | GPL-2.0-or-later | https://bitbucket.org/multicoreware/x265_git |
| PyAV | 19.1.0 | BSD-3-Clause | https://github.com/PyAV-Org/PyAV |
| ↳ FFmpeg (libavcodec 63, libavformat 63, libavutil 61, libswscale 10, …) | bundled by PyAV | LGPL-2.1-or-later, built with GPL parts (GPL-2.0-or-later as a whole) | https://ffmpeg.org/download.html, build scripts: https://github.com/PyAV-Org/pyav-ffmpeg |
| ↳ x264 | bundled by PyAV | GPL-2.0-or-later | https://code.videolan.org/videolan/x264 |
| ↳ x265 | bundled by PyAV | GPL-2.0-or-later | https://bitbucket.org/multicoreware/x265_git |
| ↳ dav1d, SVT-AV1, libvpx, libopus, libvmaf, libwebp | bundled by PyAV | BSD-2-Clause / BSD-3-Clause-Clear / BSD-3-Clause | linked from the PyAV build scripts above |
| ↳ freetype, harfbuzz, fribidi, libunibreak | bundled by PyAV | FTL / MIT / LGPL-2.1-or-later / zlib | linked from the PyAV build scripts above |
| pywebview | 6.2.1 | BSD-3-Clause | https://github.com/r0x0r/pywebview |
| ↳ bottle, proxy_tools | bundled by pywebview | MIT | https://github.com/bottlepy/bottle |
| ↳ PyObjC (macOS) | 13.1 | MIT | https://github.com/ronaldoussoren/pyobjc |
| PyObjC Photos wrapper (`pyobjc-framework-Photos`, macOS: "Add from cloud" → Photos albums) | 13.1 | MIT | https://github.com/ronaldoussoren/pyobjc |
| ↳ pythonnet (Windows) | per build | MIT | https://github.com/pythonnet/pythonnet |
| PyInstaller bootloader | 6.22.3 | GPL-2.0 with the PyInstaller exception | https://github.com/pyinstaller/pyinstaller |

Not bundled, used from the operating system: WebKit (macOS), Microsoft Edge WebView2 (Windows), the
system H.264 encoders (VideoToolbox on macOS).

## The phone app

The phone app (`mobile/app`: the web app on GitHub Pages and the files inside the Android APK) contains one
third-party file, copied unmodified with its license header:

| Component | Version | License | File | Source |
|---|---|---|---|---|
| Mediabunny (MP4 writer for the slideshow film) | 1.66.6 | MPL-2.0 | `mobile/app/vendor/mediabunny.min.mjs` (license text: `mobile/app/vendor/mediabunny.LICENSE.txt`) | https://github.com/Vanilagy/mediabunny, npm package `mediabunny@1.66.6` |

The file is the package's `dist/bundles/mediabunny.min.mjs` (npm integrity
`sha512-qn9hkmQYkfMs1EBPUlEYIHmmsZXa19965LIybkpH1ZnGgyXUv3JTSUWuAttJGH6ccztSULJYw9YWkag8pLnmMw==`, file SHA-256
`59e49d659d5e1abcd55ec3fba3539b3f63ae5f26eeab3fe0f347c700cfdbb8da`). MPL-2.0 is a file-level license that allows
combining with GPL-3.0 code (MPL-2.0 section 3.3); the file keeps its own license. Its readable source is the
package's `src/` folder and the repository above, at that version.

Not bundled, used from the phone: the browser's (or Android System WebView's) image decoders and its WebCodecs
H.264 encoder.

### The Android APK

`Albumist-android.apk` (built from `mobile/android`) carries the phone app files above plus a small native shell
(Albumist's own code, GPL-3.0) and the libraries below, compiled in and shrunk by R8. All are Apache-2.0; the
versions are the ones Gradle resolves for the release build (`./gradlew :app:dependencies --configuration
releaseRuntimeClasspath`).

| Component | Version | License | Source |
|---|---|---|---|
| AndroidX Activity | 1.13.0 | Apache-2.0 | https://developer.android.com/jetpack/androidx/releases/activity |
| AndroidX Core (core, core-ktx, core-viewtree 1.0.0) | 1.19.1 | Apache-2.0 | https://developer.android.com/jetpack/androidx/releases/core |
| AndroidX WebKit | 1.18.0 | Apache-2.0 | https://developer.android.com/jetpack/androidx/releases/webkit |
| ↳ AndroidX pulled in by the three above: annotation 1.10.0, annotation-experimental 1.4.1, arch-core 2.2.0, collection 1.4.2, compose runtime-annotation 1.9.0, concurrent-futures 1.1.0, interpolator 1.0.0, lifecycle 2.10.0, navigationevent 1.0.0, profileinstaller 1.4.0, savedstate 1.4.0, startup-runtime 1.1.1, tracing 1.2.0, versionedparcelable 1.1.1 | as listed | Apache-2.0 | https://android.googlesource.com/platform/frameworks/support |
| Kotlin standard library | 2.2.10 | Apache-2.0 | https://github.com/JetBrains/kotlin |
| kotlinx.coroutines (core, android) | 1.9.0 | Apache-2.0 | https://github.com/Kotlin/kotlinx.coroutines |
| kotlinx.serialization (core) | 1.7.3 | Apache-2.0 | https://github.com/Kotlin/kotlinx.serialization |
| Guava ListenableFuture | 1.0 | Apache-2.0 | https://github.com/google/guava |
| JetBrains Java Annotations | 23.0.0 | Apache-2.0 | https://github.com/JetBrains/java-annotations |
| JSpecify | 1.0.0 | Apache-2.0 | https://github.com/jspecify/jspecify |

The APK also carries data: `mobile/android/app/src/main/assets/places/places.bin`, the place names of the Gallery.
**Place names: © GeoNames (https://www.geonames.org), CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/),
modified.** `tools/gen_places.py` made it from the GeoNames data of 2026-12-24 (`cities500`, `cities5000`, `RO` and
`alternateNamesV2`): a selection of places, with Romanian names and rounded coordinates. The Places view shows the credit.

In the repository but not in the APK: the Gradle wrapper 9.8.2 (`mobile/android/gradlew`, `gradlew.bat`,
`gradle/wrapper/gradle-wrapper.jar`, unmodified, Apache-2.0, https://github.com/gradle/gradle), which downloads
Gradle to build the APK.

## Corresponding source

- Albumist: this repository, at the tag of each release.
- Third-party components: the upstream source links above, at the versions listed. The exact versions of the
  Python packages are the ones `app/requirements.txt` resolves to at build time (in the build environment,
  `.venv-dist` on the maintainer's Mac).
- Written offer: for at least three years after a release, anyone can ask for the complete corresponding
  source of the GPL components in that release by opening an issue in this repository.

## Why GPL

The video export uses FFmpeg built with x264/x265 (from the PyAV wheels). A build that avoids GPL code would
need FFmpeg compiled with only LGPL components and the operating system's own H.264 encoders (VideoToolbox on
macOS, Media Foundation on Windows).

## The website

The site (`site/`) serves these files from its own address. None of them is part of the apps.

| Component | License | Files | Source |
|---|---|---|---|
| Sansita (Black Italic) | OFL-1.1 | `site/fonts/sansita-black-italic.woff2` (subset) | https://fonts.google.com/specimen/Sansita |
| Radio Canada Big | OFL-1.1 | `site/fonts/radio-canada-big.woff2` (subset) | https://github.com/googlefonts/radiocanadadisplay |
| Playwrite RO | OFL-1.1 | `site/fonts/playwrite-ro.woff2` (subset) | https://github.com/TypeTogether/Playwrite |
| 29 photographs from Wikimedia Commons | CC0-1.0 | `site/photos/` | authors and pages: `site/photos/CREDITS.md` |

The font license texts are next to the fonts (`site/fonts/OFL-*.txt`).
