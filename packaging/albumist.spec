# -*- mode: python ; coding: utf-8 -*-
# PyInstaller spec for Albumist: one-folder, windowed build of app/albumist with its web UI, HEIC support and the
# native webview backend of the build platform (Cocoa/WebKit on macOS, WinForms + Edge WebView2 on Windows).
#
#   python -m PyInstaller --noconfirm --clean --distpath dist --workpath build packaging/albumist.spec
#
# Run from the repository root (the build scripts do). Output: dist/Albumist.app (macOS) or dist/Albumist/ (Windows).

import os
import re
import sys

from PyInstaller.utils.hooks import collect_delvewheel_libs_directory, collect_submodules

ROOT = os.path.dirname(SPECPATH)  # noqa: F821 - SPECPATH is defined by PyInstaller
APP = os.path.join(ROOT, "app")
ICON_DIR = os.path.join(SPECPATH, "icon")  # noqa: F821
sys.path.insert(0, APP)  # so collect_submodules / the analysis find the albumist package

with open(os.path.join(APP, "albumist", "__init__.py"), encoding="utf-8") as fh:
    VERSION = re.search(r"__version__\s*=\s*['\"]([^'\"]+)['\"]", fh.read()).group(1)

IS_MAC = sys.platform == "darwin"
IS_WIN = sys.platform == "win32"

# albumist modules are imported normally, but server/__main__ may import some lazily: collect them all.
hiddenimports = collect_submodules("albumist") + ["pillow_heif", "pillow_heif.HeifImagePlugin", "_pillow_heif"]

# pywebview picks its backend at runtime (webview/guilib.py imports it inside functions); name the one we ship and
# keep the others (and the toolkits they would drag in) out of the bundle.
if IS_MAC:
    hiddenimports += ["webview.platforms.cocoa"]
    excludes = ["webview.platforms.winforms", "webview.platforms.edgechromium", "webview.platforms.mshtml",
                "webview.platforms.win32", "clr", "clr_loader", "pythonnet"]
elif IS_WIN:
    hiddenimports += ["webview.platforms.winforms", "webview.platforms.edgechromium", "webview.platforms.win32",
                      "clr", "clr_loader"]
    excludes = ["webview.platforms.cocoa"]
else:
    excludes = []
excludes += ["webview.platforms.qt", "webview.platforms.gtk", "webview.platforms.cef", "webview.platforms.android",
             "qtpy", "PyQt5", "PyQt6", "PySide2", "PySide6", "gi", "cefpython3", "jnius", "test"]

# PyAV (the slideshow's MP4 export) bundles FFmpeg. pyinstaller-hooks-contrib's hook-av collects it: on Windows the
# DLLs in site-packages/av.libs, on macOS the dylibs in av/.dylibs, which binary analysis finds through
# av/_bundle's @loader_path links. albumist.video imports av only when a video is made, so name it here.
# av.datasets downloads test media from the internet; the app never calls it, so it stays out of the bundle.
hiddenimports += ["av"]
excludes += ["av.datasets"]

datas = [(os.path.join(APP, "albumist", "web"), os.path.join("albumist", "web"))]
binaries = []

# "Add from cloud" (SPEC §13.7). macOS Photos goes through PhotoKit (pyobjc-framework-Photos), imported lazily by
# albumist.cloud_mac, so its modules are named here. A build that ships a Google "Desktop app" OAuth client (direct
# Google Photos selection) carries app/albumist/google_client.json; without that file the feature stays off.
PHOTO_LIBRARY_USAGE = {
    "en": "Albumist reads the photos you choose in Photos and copies them into a folder for your album. "
          "Your Photos library is never changed.",
    "ro": "Albumist citește pozele pe care le alegi în Poze și le copiază într-un folder pentru album. "
          "Biblioteca Poze nu se schimbă.",
}
if IS_MAC:
    hiddenimports += ["Photos", "Foundation", "objc"]
    # The Romanian text of the Photos prompt: Contents/Resources/ro.lproj/InfoPlist.strings, written at build time.
    ro_lproj = os.path.join(workpath, "ro.lproj")  # noqa: F821 - workpath is defined by PyInstaller
    os.makedirs(ro_lproj, exist_ok=True)
    with open(os.path.join(ro_lproj, "InfoPlist.strings"), "w", encoding="utf-8") as fh:
        fh.write('"NSPhotoLibraryUsageDescription" = "%s";\n' % PHOTO_LIBRARY_USAGE["ro"].replace('"', '\\"'))
    datas.append((os.path.join(ro_lproj, "InfoPlist.strings"), "ro.lproj"))
GOOGLE_CLIENT = os.path.join(APP, "albumist", "google_client.json")
if os.path.isfile(GOOGLE_CLIENT):
    datas.append((GOOGLE_CLIENT, "albumist"))
# Windows wheels of pillow-heif are repaired with delvewheel: libheif & co. live in site-packages/pillow_heif.libs.
# (On macOS they sit in pillow_heif/.dylibs and PyInstaller follows the @loader_path links by itself.)
datas, binaries = collect_delvewheel_libs_directory("pillow_heif", datas=datas, binaries=binaries)

a = Analysis(  # noqa: F821
    [os.path.join(SPECPATH, "launch.py")],  # noqa: F821
    pathex=[APP],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    runtime_hooks=[],
    excludes=excludes,
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)  # noqa: F821


def macos_minimum(binaries, floor=(11, 0)):
    """The lowest macOS this bundle runs on: the highest deployment target among the binaries it ships (the Python
    framework, PyAV's FFmpeg, Pillow...). A Homebrew Python built for the build Mac's own macOS raises it; the
    python.org universal2 Python used in CI does not. Declared in Info.plist, so an older Mac refuses the app with a
    clear message instead of crashing at launch."""
    from PyInstaller.utils.osx import macosx_version_min
    best = floor
    for _dest, src, typecode in binaries:
        if typecode not in ("BINARY", "EXTENSION"):
            continue
        try:
            found = tuple(macosx_version_min(src)[:2])
        except Exception:  # not Mach-O, or no version command: says nothing
            continue
        best = max(best, found)
    return f"{best[0]}.{best[1]}"


MACOS_MINIMUM = macos_minimum(a.binaries) if IS_MAC else None

version_info = None
if IS_WIN:
    from PyInstaller.utils.win32.versioninfo import (FixedFileInfo, StringFileInfo, StringStruct, StringTable,
                                                     VarFileInfo, VarStruct, VSVersionInfo)

    nums = tuple(int(p) for p in (re.findall(r"\d+", VERSION) + ["0", "0", "0", "0"])[:4])
    version_info = VSVersionInfo(
        ffi=FixedFileInfo(filevers=nums, prodvers=nums),
        kids=[
            StringFileInfo([StringTable("040904B0", [
                StringStruct("CompanyName", "Albumist"),
                StringStruct("FileDescription", "Albumist"),
                StringStruct("FileVersion", VERSION),
                StringStruct("InternalName", "Albumist"),
                StringStruct("LegalCopyright", "Albumist"),
                StringStruct("OriginalFilename", "Albumist.exe"),
                StringStruct("ProductName", "Albumist"),
                StringStruct("ProductVersion", VERSION),
            ])]),
            VarFileInfo([VarStruct("Translation", [0x0409, 1200])]),
        ],
    )

exe = EXE(  # noqa: F821
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="Albumist",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon=os.path.join(ICON_DIR, "albumist.icns" if IS_MAC else "albumist.ico"),
    version=version_info,
)

coll = COLLECT(  # noqa: F821
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name="Albumist",
)

if IS_MAC:
    app = BUNDLE(  # noqa: F821
        coll,
        name="Albumist.app",
        icon=os.path.join(ICON_DIR, "albumist.icns"),
        bundle_identifier="app.albumist.desktop",
        version=VERSION,
        info_plist={
            "CFBundleName": "Albumist",
            "CFBundleDisplayName": "Albumist",
            "CFBundleShortVersionString": VERSION,
            "CFBundleVersion": VERSION,
            "LSApplicationCategoryType": "public.app-category.photography",
            "LSMinimumSystemVersion": MACOS_MINIMUM,
            "NSHighResolutionCapable": True,
            "NSRequiresAquaSystemAppearance": False,  # follow the system's dark mode
            # The interface speaks Romanian and English (web/i18n.js): declaring both lets the menu entries macOS adds
            # itself (Services, Start Dictation, Emoji & Symbols) and the text-field right-click menu follow the
            # system language instead of always showing English.
            "CFBundleDevelopmentRegion": "en",
            "CFBundleLocalizations": ["ro", "en"],
            "NSSupportsAutomaticGraphicsSwitching": True,  # the integrated GPU is enough; do not wake the discrete one
            "NSHumanReadableCopyright": "Albumist",
            # Shown by macOS when a photo or export folder sits in a protected location.
            "NSDesktopFolderUsageDescription": "Albumist reads the photos you choose and saves print files where you ask.",
            "NSDocumentsFolderUsageDescription": "Albumist reads the photos you choose and saves print files where you ask.",
            "NSDownloadsFolderUsageDescription": "Albumist reads the photos you choose and saves print files where you ask.",
            "NSRemovableVolumesUsageDescription": "Albumist reads the photos you choose from this drive.",
            "NSNetworkVolumesUsageDescription": "Albumist reads the photos you choose from this network drive.",
            # "Add from cloud": PhotoKit refuses (and macOS ends the process) without this key. The Romanian text is
            # in ro.lproj/InfoPlist.strings (above).
            "NSPhotoLibraryUsageDescription": PHOTO_LIBRARY_USAGE["en"],
        },
    )
