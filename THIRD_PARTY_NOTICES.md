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
| ↳ pythonnet (Windows) | per build | MIT | https://github.com/pythonnet/pythonnet |
| PyInstaller bootloader | 6.22.3 | GPL-2.0 with the PyInstaller exception | https://github.com/pyinstaller/pyinstaller |

Not bundled, used from the operating system: WebKit (macOS), Microsoft Edge WebView2 (Windows), the
system H.264 encoders (VideoToolbox on macOS).

## Corresponding source

- Albumist: this repository, at the tag of each release.
- Third-party components: the upstream source links above, at the versions listed. The exact versions of the
  Python packages are the ones `app/requirements.txt` resolves to at build time (see each release's build log
  in GitHub Actions).
- Written offer: for at least three years after a release, anyone can ask for the complete corresponding
  source of the GPL components in that release by opening an issue in this repository.

## Why GPL

The video export uses FFmpeg built with x264/x265 (from the PyAV wheels). A build that avoids GPL code would
need FFmpeg compiled with only LGPL components and the operating system's own H.264 encoders (VideoToolbox on
macOS, Media Foundation on Windows).
