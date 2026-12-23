"""Native desktop conventions for the Albumist window, so the installed app behaves like a Mac or Windows app.

What a desktop app has and a web page does not: a menu bar with the usual shortcuts, a window that comes back where
it was left, no white flash before the interface paints, no browser fallback in the installed app, no "Reload" or
"Inspect Element" in a right-click menu.

The parts that need no GUI live here and are unit-tested: the menu model with its labels in both languages, the
window-state clamp/load/save, the frozen-build flag. The platform glue lives in shell_mac.py (PyObjC) and
shell_win.py (pythonnet, WinForms + WebView2), each imported only on its own platform; `create()` picks one and
falls back to the generic `Shell` (pywebview defaults, no native menu) anywhere else or when the glue cannot load.
"""

from __future__ import annotations

import json
import logging
import math
import os
import sys
import threading
from dataclasses import dataclass
from typing import Callable

log = logging.getLogger("albumist.shell")

WINDOW_STATE_FILE = "window.json"
DEFAULT_SIZE = (1280, 820)
MIN_SIZE = (1000, 680)
# --bg of web/styles.css in each colour scheme: the window shows it until the interface paints, so nothing flashes.
BACKGROUND = {"light": "#F6F2EB", "dark": "#1C1A17"}

# The names window.albumistCommand(name) understands (web/app.js, SHELL_COMMANDS).
COMMANDS = frozenset({
    "new-album", "album-settings", "undo", "redo", "export", "video", "add-photos",
    "zoom-in", "zoom-out", "zoom-reset", "lang-ro", "lang-en", "home", "about",
})
# Native actions: the platform glue maps each one to the system's own action (a Cocoa selector, a window call).
ROLES = frozenset({
    "cut", "copy", "paste", "select-all", "quit", "close", "hide", "hide-others", "show-all",
    "minimize", "zoom", "front", "fullscreen",
})
MODIFIERS = frozenset({"shift", "alt", "ctrl"})


def is_frozen() -> bool:
    """True in the installed (PyInstaller) app, False when running from source."""
    return bool(getattr(sys, "frozen", False))


# ---------- menu model ----------

@dataclass(frozen=True)
class Item:
    """One menu entry. It runs a window.albumistCommand `command` or a native `role`.

    `key` is the shortcut with the platform's primary modifier (Cmd on macOS, Ctrl on Windows) implied; `mods` adds
    "shift", "alt" (Option) or "ctrl" (Control, macOS only). `alias` is a second key for the same entry, active but
    not shown (Cmd+= next to Cmd++ for Zoom in, the key most people press).
    """
    label: str
    command: str | None = None
    role: str | None = None
    key: str = ""
    mods: tuple[str, ...] = ()
    alias: str = ""
    checked: bool = False


@dataclass(frozen=True)
class Separator:
    pass


@dataclass(frozen=True)
class Submenu:
    """A menu or submenu. `role` marks the ones the system treats specially: "app" (the macOS application menu),
    "services", "window" (the system lists the open windows there) and "help" (macOS adds its search field)."""
    label: str
    items: tuple
    role: str | None = None


SEP = Separator()

LABELS = {
    "ro": {
        "menu.file": "Fișier", "menu.edit": "Editare", "menu.view": "Afișare", "menu.window": "Fereastră",
        "menu.help": "Ajutor", "menu.language": "Limbă",
        "win.file": "&Fișier", "win.edit": "&Editare", "win.view": "&Vizualizare", "win.help": "A&jutor",
        "app.about": "Despre Albumist", "app.services": "Servicii", "app.hide": "Ascunde Albumist",
        "app.hide_others": "Ascunde celelalte", "app.show_all": "Arată toate", "app.quit": "Ieși din Albumist",
        "file.new": "Album nou", "file.add_photos": "Adaugă poze", "file.settings": "Setările albumului…",
        "file.export": "Exportă…", "file.video": "Video", "file.close": "Închide fereastra", "file.exit": "Ieșire",
        "edit.undo": "Anulează", "edit.redo": "Refă", "edit.cut": "Taie", "edit.copy": "Copiază",
        "edit.paste": "Lipește", "edit.select_all": "Selectează tot",
        "view.zoom_in": "Mărește", "view.zoom_out": "Micșorează", "view.zoom_reset": "Mărime reală",
        "view.fullscreen": "Ecran complet",
        "window.minimize": "Minimizează", "window.zoom": "Redimensionează", "window.front": "Adu toate în față",
        "help.how": "Cum funcționează Albumist",
        "lang.ro": "Română", "lang.en": "English",
        "key.ctrl": "Ctrl", "key.shift": "Shift", "key.alt": "Alt", "key.plus": "Plus", "key.minus": "Minus",
        "alert.no_window": "Albumist nu și-a putut deschide fereastra.",
        "alert.no_window_detail": "Detaliile sunt în fișierul albumist.log din folderul de date al aplicației.",
        "alert.running": "Albumist este deja deschis.",
        "alert.running_detail": "Caută fereastra lui în bara de aplicații. Dacă nu o găsești, închide Albumist "
                                "și deschide-l din nou.",
    },
    "en": {
        "menu.file": "File", "menu.edit": "Edit", "menu.view": "View", "menu.window": "Window",
        "menu.help": "Help", "menu.language": "Language",
        "win.file": "&File", "win.edit": "&Edit", "win.view": "&View", "win.help": "&Help",
        "app.about": "About Albumist", "app.services": "Services", "app.hide": "Hide Albumist",
        "app.hide_others": "Hide Others", "app.show_all": "Show All", "app.quit": "Quit Albumist",
        "file.new": "New Album", "file.add_photos": "Add Photos", "file.settings": "Album Settings…",
        "file.export": "Export…", "file.video": "Video", "file.close": "Close Window", "file.exit": "Exit",
        "edit.undo": "Undo", "edit.redo": "Redo", "edit.cut": "Cut", "edit.copy": "Copy",
        "edit.paste": "Paste", "edit.select_all": "Select All",
        "view.zoom_in": "Zoom In", "view.zoom_out": "Zoom Out", "view.zoom_reset": "Actual Size",
        "view.fullscreen": "Enter Full Screen",
        "window.minimize": "Minimize", "window.zoom": "Zoom", "window.front": "Bring All to Front",
        "help.how": "How Albumist Works",
        "lang.ro": "Română", "lang.en": "English",
        "key.ctrl": "Ctrl", "key.shift": "Shift", "key.alt": "Alt", "key.plus": "Plus", "key.minus": "Minus",
        "alert.no_window": "Albumist could not open its window.",
        "alert.no_window_detail": "The details are in albumist.log, in the app's data folder.",
        "alert.running": "Albumist is already open.",
        "alert.running_detail": "Look for its window in the taskbar or the Dock. If you cannot find it, quit "
                                "Albumist and open it again.",
    },
}


def labels(lang: str) -> dict:
    return LABELS["en" if lang == "en" else "ro"]  # Romanian is the app's default language


def build_menu(lang: str, platform: str = sys.platform) -> tuple[Submenu, ...]:
    """The menu bar for `platform` ("darwin" gets the macOS layout, anything else the Windows one), labelled in
    `lang`. macOS: Albumist / File / Edit / View / Window / Help with Cmd shortcuts and the standard clipboard
    entries, which WKWebView needs for Cmd+C/V to reach a text field. Windows: File / Edit / View / Help with Ctrl
    shortcuts; text fields handle Ctrl+C/V themselves there, so the menu does not take those keys."""
    L = labels(lang)
    mac = platform == "darwin"
    language = Submenu(L["menu.language"], (
        Item(L["lang.ro"], command="lang-ro", checked=lang != "en"),
        Item(L["lang.en"], command="lang-en", checked=lang == "en"),
    ))
    zoom = (
        Item(L["view.zoom_in"], command="zoom-in", key="+", alias="="),
        Item(L["view.zoom_out"], command="zoom-out", key="-"),
        Item(L["view.zoom_reset"], command="zoom-reset", key="0"),
    )
    album = (
        Item(L["file.new"], command="new-album", key="n"),
        SEP,
        Item(L["file.add_photos"], command="add-photos"),
        Item(L["file.settings"], command="album-settings"),
        SEP,
        Item(L["file.export"], command="export", key="e"),
        Item(L["file.video"], command="video", key="v", mods=("shift",)),
    )
    if mac:
        return (
            Submenu("Albumist", (
                Item(L["app.about"], command="about"),
                SEP,
                Submenu(L["app.services"], (), role="services"),
                SEP,
                Item(L["app.hide"], role="hide", key="h"),
                Item(L["app.hide_others"], role="hide-others", key="h", mods=("alt",)),
                Item(L["app.show_all"], role="show-all"),
                SEP,
                Item(L["app.quit"], role="quit", key="q"),
            ), role="app"),
            Submenu(L["menu.file"], album + (SEP, Item(L["file.close"], role="close", key="w"))),
            Submenu(L["menu.edit"], (
                Item(L["edit.undo"], command="undo", key="z"),
                Item(L["edit.redo"], command="redo", key="z", mods=("shift",)),
                SEP,
                Item(L["edit.cut"], role="cut", key="x"),
                Item(L["edit.copy"], role="copy", key="c"),
                Item(L["edit.paste"], role="paste", key="v"),
                Item(L["edit.select_all"], role="select-all", key="a"),
            )),
            Submenu(L["menu.view"], zoom + (
                SEP, language, SEP,
                Item(L["view.fullscreen"], role="fullscreen", key="f", mods=("ctrl",)),
            )),
            Submenu(L["menu.window"], (
                Item(L["window.minimize"], role="minimize", key="m"),
                Item(L["window.zoom"], role="zoom"),
                SEP,
                Item(L["window.front"], role="front"),
            ), role="window"),
            Submenu(L["menu.help"], (Item(L["help.how"], command="home"),), role="help"),
        )
    return (
        Submenu(L["win.file"], album + (SEP, Item(L["file.exit"], role="quit"))),
        Submenu(L["win.edit"], (
            Item(L["edit.undo"], command="undo", key="z"),
            Item(L["edit.redo"], command="redo", key="y"),
        )),
        Submenu(L["win.view"], zoom + (SEP, language)),
        Submenu(L["win.help"], (
            Item(L["help.how"], command="home"),
            SEP,
            Item(L["app.about"], command="about"),
        ), role="help"),
    )


def iter_items(menu) -> list[Item]:
    """Every Item of a menu model (a tuple of Submenus, or one Submenu), depth first."""
    out: list[Item] = []
    for entry in (menu.items if isinstance(menu, Submenu) else menu):
        if isinstance(entry, Submenu):
            out.extend(iter_items(entry))
        elif isinstance(entry, Item):
            out.append(entry)
    return out


def shortcut_text(item: Item, lang: str = "en") -> str:
    """The Windows way of writing an item's shortcut: "Ctrl+Shift+V", "Ctrl+Plus". Empty when it has none."""
    if not item.key:
        return ""
    L = labels(lang)
    parts = [L["key.ctrl"]]
    if "shift" in item.mods:
        parts.append(L["key.shift"])
    if "alt" in item.mods:
        parts.append(L["key.alt"])
    parts.append({"+": L["key.plus"], "-": L["key.minus"]}.get(item.key, item.key.upper()))
    return "+".join(parts)


# System.Windows.Forms.Keys values for the Windows menu shortcuts (Ctrl is always part of them).
WIN_CTRL = 0x20000
_WIN_MODS = {"shift": 0x10000, "alt": 0x40000}
_WIN_KEYS = {"+": 0xBB, "=": 0xBB, "-": 0xBD}  # Oemplus (the "=/+" key), OemMinus


def windows_key_code(item: Item) -> int:
    """The System.Windows.Forms.Keys value of an item's shortcut, 0 when it has none."""
    key = item.key
    if not key:
        return 0
    if len(key) == 1 and key.isascii() and key.isalpha():
        code = ord(key.upper())
    elif len(key) == 1 and key.isascii() and key.isdigit():
        code = 0x30 + int(key)  # Keys.D0 .. Keys.D9
    elif key in _WIN_KEYS:
        code = _WIN_KEYS[key]
    else:
        raise ValueError(f"no Windows key for {key!r}")
    value = WIN_CTRL | code
    for mod in item.mods:
        if mod not in _WIN_MODS:
            raise ValueError(f"no Windows modifier {mod!r}")
        value |= _WIN_MODS[mod]
    return value


def command_script(name: str) -> str:
    """The JavaScript that runs one shell command in the page, defensively (the page may still be loading)."""
    if name not in COMMANDS:
        raise ValueError(f"unknown shell command {name!r}")
    return f"window.albumistCommand && window.albumistCommand({json.dumps(name)})"


# ---------- right-click menu ----------

# WebKit context-menu entries that only make sense in a browser (WKMenuItemIdentifier<...>): reload, navigation,
# opening or saving what is under the pointer, inspecting the page, media and full-screen controls. Text-field
# entries (Cut, Copy, Paste, spelling, Look Up, Translate, Writing Tools, Speech) stay.
BROWSER_MENU_IDS = (
    "Reload", "InspectElement", "GoBack", "GoForward", "OpenLink", "OpenImage", "OpenFrame", "OpenMedia",
    "Download", "CopyLink", "CopyImage", "CopyMedia", "CopySubject", "RevealImage", "ShareMenu", "ShowHideMedia",
    "ToggleFullScreen", "ToggleEnhancedFullScreen", "PlayAllAnimations", "PauseAllAnimations", "AddHighlight",
    "LookUpImage", "ToggleVideo", "MediaPlay", "MediaMute", "Loop",
)


def browser_menu_entry(identifier: str | None) -> bool:
    if not identifier or not identifier.startswith("WKMenuItemIdentifier"):
        return False
    name = identifier[len("WKMenuItemIdentifier"):]
    return any(name.startswith(prefix) for prefix in BROWSER_MENU_IDS)


def prune_context_menu(menu) -> None:
    """Drop the browser-only entries from a right-click menu (an NSMenu, or anything with the same few methods),
    then the separators that no longer separate anything. An empty menu is not shown at all."""
    for item in list(menu.itemArray()):
        if not item.isSeparatorItem() and browser_menu_entry(item.identifier()):
            menu.removeItem_(item)
    previous_separator = True  # a separator at the top goes too
    for item in list(menu.itemArray()):
        if item.isSeparatorItem():
            if previous_separator:
                menu.removeItem_(item)
            previous_separator = True
        else:
            previous_separator = False
    items = list(menu.itemArray())
    while items and items[-1].isSeparatorItem():
        menu.removeItem_(items.pop())


# ---------- window state ----------

def flip_y(rect: tuple, primary_height: float) -> tuple[int, int, int, int]:
    """Converts between Cocoa's bottom-left screen coordinates and the top-left ones the window state uses (both
    measured from the primary screen); the same formula goes both ways."""
    x, y, width, height = rect
    return int(round(x)), int(round(primary_height - y - height)), int(round(width)), int(round(height))


def normalise_state(raw) -> dict | None:
    """A saved window state with sane types, or None. Positions may be negative (a screen left of or above the
    primary one); sizes must be positive."""
    if not isinstance(raw, dict):
        return None
    out = {}
    for key in ("x", "y", "width", "height"):
        value = raw.get(key)
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) \
                or abs(value) > 100_000:
            return None
        out[key] = int(round(value))
    if out["width"] <= 0 or out["height"] <= 0:
        return None
    out["maximized"] = raw.get("maximized") is True
    return out


def load_window_state(data_dir: str) -> dict | None:
    path = os.path.join(data_dir, WINDOW_STATE_FILE)
    try:
        with open(path, "rb") as fh:
            raw = json.loads(fh.read().decode("utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as exc:
        log.warning("%s unreadable, using the default window size: %r", WINDOW_STATE_FILE, exc)
        return None
    state = normalise_state(raw)
    if state is None:
        log.warning("%s has an unexpected shape; using the default window size", WINDOW_STATE_FILE)
    return state


def save_window_state(data_dir: str, state) -> bool:
    clean = normalise_state(state)
    if clean is None:
        return False
    from .project import atomic_write_json  # 0600, atomic
    try:
        atomic_write_json(os.path.join(data_dir, WINDOW_STATE_FILE), clean)
    except OSError as exc:
        log.warning("could not save the window position: %r", exc)
        return False
    return True


def _overlap(a: tuple, b: tuple) -> int:
    w = min(a[0] + a[2], b[0] + b[2]) - max(a[0], b[0])
    h = min(a[1] + a[3], b[1] + b[3]) - max(a[1], b[1])
    return w * h if w > 0 and h > 0 else 0


def _fit(value: int, low: int, high: int) -> int:
    return max(min(value, high), min(low, high))


def clamp_window(saved, screens, default_size=DEFAULT_SIZE, min_size=MIN_SIZE) -> dict:
    """Where the window opens: the saved frame moved and shrunk so it lies entirely on the screen it mostly was on,
    or, when it is on no screen any more (a monitor was unplugged) or nothing was saved, centred on the primary
    screen at the saved or default size. Never smaller than `min_size` unless the screen itself is.

    `screens` holds each screen's usable area (without menu bar, Dock or taskbar) as (x, y, width, height), top-left
    origin, the primary screen first. With no screen known, x and y are None and the platform centres the window.
    """
    areas = [tuple(int(v) for v in s[:4]) for s in screens or () if len(s) >= 4 and s[2] > 0 and s[3] > 0]
    state = normalise_state(saved)
    width, height = (state["width"], state["height"]) if state else default_size
    maximized = bool(state and state["maximized"])
    if not areas:
        return {"x": None, "y": None, "width": max(width, min_size[0]), "height": max(height, min_size[1]),
                "maximized": maximized}
    centre = state is None
    area = areas[0]
    if state:
        rect = (state["x"], state["y"], state["width"], state["height"])
        best = max(areas, key=lambda a: _overlap(rect, a))
        if _overlap(rect, best):
            area = best
        else:
            centre = True
    ax, ay, aw, ah = area
    width, height = _fit(width, min_size[0], aw), _fit(height, min_size[1], ah)
    if centre:
        x, y = ax + (aw - width) // 2, ay + (ah - height) // 2
    else:
        x = min(max(state["x"], ax), ax + aw - width)
        y = min(max(state["y"], ay), ay + ah - height)
    return {"x": x, "y": y, "width": width, "height": height, "maximized": maximized}


class WindowKeeper:
    """Saves the window frame to <data>/window.json a moment after it stops moving or resizing, and once more when
    the window closes, so a quit from the Dock (which ends the process without closing the window) loses nothing.

    `read()` returns the frame to keep, or None when the window is in a state not worth keeping (full screen,
    minimised); it is never called while the lock is held, so a read that hops to the GUI thread cannot deadlock
    against a flush running there.
    """

    def __init__(self, data_dir: str, read: Callable[[], dict | None], delay: float = 0.6):
        self.data_dir = data_dir
        self._read = read
        self.delay = delay
        self._lock = threading.Lock()
        self._timer: threading.Timer | None = None
        self._last = load_window_state(data_dir)

    def changed(self, *_args) -> None:
        with self._lock:
            if self._timer is not None:
                self._timer.cancel()
            self._timer = threading.Timer(self.delay, self.flush)
            self._timer.daemon = True
            self._timer.start()

    def cancel(self) -> None:
        with self._lock:
            if self._timer is not None:
                self._timer.cancel()
                self._timer = None

    def flush(self) -> bool:
        self.cancel()
        try:
            state = normalise_state(self._read())
        except Exception:  # a window torn down mid-read: keep the last saved frame
            log.exception("reading the window frame failed")
            return False
        if state is None or state == self._last:
            return False
        if save_window_state(self.data_dir, state):
            self._last = state
            return True
        return False


class TrackedFrame:
    """The window's normal (neither maximised nor minimised) frame, followed through pywebview's window events, for
    platforms where the events report the frame in the same coordinates the window is created with (Windows).

    Each event runs on its own thread, so a `resized` carrying the maximised size can arrive just before the
    `maximized` that explains it. Moves and sizes are therefore kept as pending and taken as the normal frame only
    when `state()` is read (after WindowKeeper's delay, when the events have settled) while the window is normal.
    """

    def __init__(self, geometry: dict):
        self._lock = threading.Lock()
        self.mode = "maximized" if geometry.get("maximized") else "normal"
        self._was_maximized = False
        self.frame = [geometry.get("x"), geometry.get("y"), geometry["width"], geometry["height"]]
        self._pending = list(self.frame)

    def moved(self, x, y) -> None:
        with self._lock:
            self._pending[0:2] = [x, y]

    def resized(self, width, height) -> None:
        with self._lock:
            self._pending[2:4] = [width, height]

    def maximized(self) -> None:
        with self._lock:
            self.mode = "maximized"

    def minimized(self) -> None:
        with self._lock:
            if self.mode != "minimized":
                self._was_maximized = self.mode == "maximized"
            self.mode = "minimized"

    def restored(self) -> None:
        with self._lock:
            self.mode = "normal"

    def state(self) -> dict | None:
        with self._lock:
            if self.mode == "normal" and None not in self._pending:
                self.frame = list(self._pending)
            if None in self.frame:
                return None
            x, y, width, height = self.frame
            return {"x": x, "y": y, "width": width, "height": height,
                    "maximized": self.mode == "maximized" or (self.mode == "minimized" and self._was_maximized)}


class LanguageWatcher:
    """Notices when the stored language changes (the in-app switch or the View > Language menu writes
    settings.json), so the menu bar can be relabelled. Polls the file's mtime: cheap, and no coupling to the
    server's request handling."""

    def __init__(self, path: str, get_lang: Callable[[], str], interval: float = 1.0):
        self.path = path
        self.get_lang = get_lang
        self.interval = interval
        self.lang = get_lang()
        self._stamp = self._stat()

    def _stat(self):
        try:
            st = os.stat(self.path)
            return st.st_mtime_ns, st.st_size
        except OSError:
            return None

    def poll(self) -> str | None:
        """The new language when it changed since the last poll, else None."""
        stamp = self._stat()
        if stamp == self._stamp:
            return None
        self._stamp = stamp
        lang = self.get_lang()
        if lang == self.lang:
            return None
        self.lang = lang
        return lang

    def run(self, stop: threading.Event, on_change: Callable[[str], None]) -> None:
        while not stop.wait(self.interval):
            try:
                lang = self.poll()
                if lang:
                    on_change(lang)
            except Exception:
                log.exception("relabelling the menu failed")


# ---------- the shell ----------

class Shell:
    """The generic shell: pywebview's own window with the remembered frame and no native menu (Linux from source,
    or a platform whose glue failed to load). shell_mac.MacShell and shell_win.WinShell add the native parts."""

    platform = "generic"

    def __init__(self, data_dir: str, store, debug: bool = False):
        """`store` is the app's ProjectStore (or anything with get_settings() and settings_path())."""
        self.data_dir = data_dir
        self.store = store
        self.debug = debug
        self.window = None
        self.keeper: WindowKeeper | None = None
        self.dark = False
        self._stop = threading.Event()

    def get_lang(self) -> str:
        try:
            return self.store.get_settings()["lang"]
        except Exception as exc:
            log.warning("could not read the stored language: %r", exc)
            return "ro"

    def language_watcher(self) -> LanguageWatcher:
        return LanguageWatcher(self.store.settings_path(), self.get_lang)

    # -- before the window exists
    def screens(self) -> list[tuple]:
        return []

    def prefers_dark(self) -> bool:
        return False

    def background(self) -> str:
        try:
            dark = self.prefers_dark()
        except Exception as exc:
            log.warning("could not read the system colour scheme: %r", exc)
            dark = False
        self.dark = bool(dark)
        return BACKGROUND["dark" if dark else "light"]

    def geometry(self) -> dict:
        try:
            screens = self.screens()
        except Exception as exc:
            log.warning("could not list the screens: %r", exc)
            screens = []
        return clamp_window(load_window_state(self.data_dir), screens)

    def window_options(self, geometry: dict) -> dict:
        """Extra webview.create_window arguments: where the window goes, the menu it carries."""
        return {"x": geometry["x"], "y": geometry["y"], "maximized": geometry["maximized"]}

    # -- once the window object exists (still before webview.start)
    def attach(self, window, geometry: dict) -> None:
        self.window = window
        frame = TrackedFrame(geometry)
        self.keeper = WindowKeeper(self.data_dir, frame.state)
        events = window.events
        events.moved += lambda x, y: (frame.moved(x, y), self.keeper.changed())
        events.resized += lambda w, h: (frame.resized(w, h), self.keeper.changed())
        events.maximized += lambda: (frame.maximized(), self.keeper.changed())
        events.minimized += lambda: (frame.minimized(), self.keeper.changed())
        events.restored += lambda: (frame.restored(), self.keeper.changed())
        events.closing += self._closing
        events.closed += self._stop.set

    def _closing(self):
        if self.keeper is not None:
            self.keeper.flush()

    def started(self) -> None:
        """Runs on its own thread once the GUI loop starts (webview.start's `func`)."""

    # -- menu actions
    def menu(self) -> tuple[Submenu, ...]:
        return build_menu(self.get_lang(), sys.platform)

    def run_command(self, name: str) -> None:
        """Runs a page command; call it off the GUI thread (pywebview waits for the page's answer)."""
        window = self.window
        if window is None:
            return
        try:
            window.run_js(command_script(name))
        except Exception as exc:  # the window is closing, or the page is not there yet
            log.info("menu command %s not delivered: %r", name, exc)

    def quit(self) -> None:
        """Quit from the menu: close the window, so the server, the instance file and the window frame are put away
        the same way as when the window's close button is used."""
        if self.keeper is not None:
            self.keeper.flush()
        if self.window is not None:
            self.window.destroy()

    def alert(self, title: str, message: str) -> None:
        """A native message box, for errors in the installed app (which has no console)."""
        print(f"{title}\n{message}", file=sys.stderr)


def create(data_dir: str, store, debug: bool = False, platform: str = sys.platform) -> Shell:
    """The shell for this platform; the generic one when the native glue cannot be loaded."""
    try:
        if platform == "darwin":
            from .shell_mac import MacShell
            return MacShell(data_dir, store, debug)
        if platform == "win32":
            from .shell_win import WinShell
            return WinShell(data_dir, store, debug)
    except Exception:
        log.exception("the native shell could not be loaded; the window keeps pywebview's defaults")
    return Shell(data_dir, store, debug)
