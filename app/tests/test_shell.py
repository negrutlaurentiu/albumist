"""albumist.shell (menu model, window state, frozen-build rules) and the parts of shell_mac that run without a window."""

import contextlib
import json
import os
import shutil
import stat
import sys
import tempfile
import threading
import unittest
from unittest import mock

from albumist import __main__ as entry
from albumist import shell
from albumist.shell import Item, Separator, Submenu

try:
    import AppKit  # noqa: F401  (pyobjc, macOS only)
    HAVE_APPKIT = sys.platform == "darwin"
except ImportError:
    HAVE_APPKIT = False

PRIMARY = (0, 25, 1440, 875)  # a laptop screen below a 25 px menu bar, Dock hidden
RIGHT = (1440, 0, 1920, 1080)  # an external monitor to its right
LEFT_ABOVE = (-1280, -1024, 1280, 1024)


class FakeStore:
    def __init__(self, folder, lang="ro"):
        self.path = os.path.join(folder, "settings.json")
        self.set(lang)

    def set(self, lang):
        with open(self.path, "w", encoding="utf-8") as fh:
            json.dump({"lang": lang}, fh)

    def get_settings(self):
        with open(self.path, encoding="utf-8") as fh:
            return {"lang": json.load(fh)["lang"]}

    def settings_path(self):
        return self.path


class TempDirTest(unittest.TestCase):
    def setUp(self):
        self.data = tempfile.mkdtemp(prefix="albumist-shell-")
        self.addCleanup(shutil.rmtree, self.data, True)


class MenuModelTest(unittest.TestCase):
    def test_every_command_is_reachable_on_both_platforms(self):
        for platform in ("darwin", "win32"):
            for lang in ("ro", "en"):
                with self.subTest(platform=platform, lang=lang):
                    items = shell.iter_items(shell.build_menu(lang, platform))
                    commands = {i.command for i in items if i.command}
                    self.assertEqual(commands, set(shell.COMMANDS))
                    for item in items:
                        self.assertTrue((item.command is None) != (item.role is None), item)
                        self.assertTrue(item.role is None or item.role in shell.ROLES, item)
                        self.assertTrue(set(item.mods) <= shell.MODIFIERS, item)

    def test_labels_follow_the_language(self):
        ro, en = shell.build_menu("ro", "darwin"), shell.build_menu("en", "darwin")
        self.assertEqual([m.label for m in ro], ["Albumist", "Fișier", "Editare", "Afișare", "Fereastră", "Ajutor"])
        self.assertEqual([m.label for m in en], ["Albumist", "File", "Edit", "View", "Window", "Help"])
        undo = {lang: next(i for i in shell.iter_items(m) if i.command == "undo") for lang, m in (("ro", ro), ("en", en))}
        self.assertEqual((undo["ro"].label, undo["en"].label), ("Anulează", "Undo"))
        # an unknown stored language falls back to the app default, Romanian
        self.assertEqual(shell.build_menu("de", "win32")[0].label, "&Fișier")
        self.assertEqual(set(shell.LABELS["ro"]), set(shell.LABELS["en"]))

    def test_language_entry_is_checked(self):
        for lang in ("ro", "en"):
            checked = [i.command for i in shell.iter_items(shell.build_menu(lang, "darwin")) if i.checked]
            self.assertEqual(checked, [f"lang-{lang}"])

    def test_mac_layout(self):
        menu = shell.build_menu("en", "darwin")
        self.assertEqual([m.role for m in menu], ["app", None, None, None, "window", "help"])
        by_label = {i.label: i for i in shell.iter_items(menu)}
        self.assertEqual((by_label["Redo"].key, by_label["Redo"].mods), ("z", ("shift",)))
        self.assertEqual((by_label["Video"].key, by_label["Video"].mods), ("v", ("shift",)))
        self.assertEqual((by_label["Zoom In"].key, by_label["Zoom In"].alias), ("+", "="))
        self.assertEqual(by_label["Quit Albumist"].role, "quit")
        self.assertEqual(by_label["Close Window"].key, "w")
        # WKWebView text fields need the clipboard entries for Cmd+C / Cmd+V to work at all
        self.assertEqual({by_label[x].role for x in ("Cut", "Copy", "Paste", "Select All")},
                         {"cut", "copy", "paste", "select-all"})
        services = menu[0].items[2]
        self.assertEqual((services.role, services.items), ("services", ()))

    def test_windows_layout(self):
        menu = shell.build_menu("en", "win32")
        self.assertEqual([m.label for m in menu], ["&File", "&Edit", "&View", "&Help"])
        items = shell.iter_items(menu)
        roles = {i.role for i in items if i.role}
        self.assertEqual(roles, {"quit"})  # no clipboard entries: they would take Ctrl+C/V from text fields
        redo = next(i for i in items if i.command == "redo")
        self.assertEqual((redo.key, redo.mods), ("y", ()))
        self.assertIn("about", [i.command for i in menu[-1].items if isinstance(i, Item)])

    def test_no_shortcut_is_used_twice(self):
        for platform in ("darwin", "win32"):
            seen = {}
            for item in shell.iter_items(shell.build_menu("en", platform)):
                for key in filter(None, (item.key, item.alias)):
                    combo = (key, tuple(sorted(item.mods)))
                    self.assertNotIn(combo, seen, f"{platform}: {item.label} and {seen.get(combo)}")
                    seen[combo] = item.label

    def test_shortcut_text_and_windows_key_codes(self):
        cases = [
            (Item("x", command="new-album", key="n"), "Ctrl+N", 0x20000 | ord("N")),
            (Item("x", command="video", key="v", mods=("shift",)), "Ctrl+Shift+V", 0x30000 | ord("V")),
            (Item("x", command="zoom-in", key="+"), "Ctrl+Plus", 0x20000 | 0xBB),
            (Item("x", command="zoom-out", key="-"), "Ctrl+Minus", 0x20000 | 0xBD),
            (Item("x", command="zoom-reset", key="0"), "Ctrl+0", 0x20000 | 0x30),
            (Item("x", command="home"), "", 0),
        ]
        for item, text, code in cases:
            with self.subTest(key=item.key):
                self.assertEqual(shell.shortcut_text(item), text)
                self.assertEqual(shell.windows_key_code(item), code)
        with self.assertRaises(ValueError):
            shell.windows_key_code(Item("x", command="home", key="f", mods=("ctrl",)))  # macOS-only modifier
        for item in shell.iter_items(shell.build_menu("ro", "win32")):
            shell.windows_key_code(item)  # every Windows shortcut maps to a key

    def test_command_script(self):
        script = shell.command_script("undo")
        self.assertEqual(script, 'window.albumistCommand && window.albumistCommand("undo")')
        for bad in ("Undo", "undo'); alert(1); ('", "", "reload"):
            with self.assertRaises(ValueError):
                shell.command_script(bad)


class ContextMenuTest(unittest.TestCase):
    class FakeItem:
        def __init__(self, identifier=None, separator=False):
            self._id, self._sep = identifier, separator

        def identifier(self):
            return self._id

        def isSeparatorItem(self):
            return self._sep

    class FakeMenu:
        def __init__(self, items):
            self.items = list(items)

        def itemArray(self):
            return list(self.items)

        def removeItem_(self, item):
            self.items.remove(item)

    def ids(self, menu):
        return ["-" if i.isSeparatorItem() else i.identifier() for i in menu.items]

    def test_text_field_menu_keeps_editing_entries(self):
        F = self.FakeItem
        menu = self.FakeMenu([F("WKMenuItemIdentifierLookUp"), F(separator=True), F("WKMenuItemIdentifierCut"),
                              F("WKMenuItemIdentifierCopy"), F("WKMenuItemIdentifierPaste"), F(separator=True),
                              F("WKMenuItemIdentifierSpellingMenu"), F(separator=True),
                              F("WKMenuItemIdentifierInspectElement")])
        shell.prune_context_menu(menu)
        self.assertEqual(self.ids(menu), ["WKMenuItemIdentifierLookUp", "-", "WKMenuItemIdentifierCut",
                                          "WKMenuItemIdentifierCopy", "WKMenuItemIdentifierPaste", "-",
                                          "WKMenuItemIdentifierSpellingMenu"])

    def test_page_menu_becomes_empty(self):
        F = self.FakeItem
        menu = self.FakeMenu([F("WKMenuItemIdentifierGoBack"), F("WKMenuItemIdentifierReload"), F(separator=True),
                              F("WKMenuItemIdentifierInspectElement")])
        shell.prune_context_menu(menu)
        self.assertEqual(menu.items, [])
        image = self.FakeMenu([F("WKMenuItemIdentifierOpenImageInNewWindow"),
                               F("WKMenuItemIdentifierDownloadImage"), F("WKMenuItemIdentifierCopyImage"),
                               F(separator=True), F("WKMenuItemIdentifierShareMenu")])
        shell.prune_context_menu(image)
        self.assertEqual(image.items, [])

    def test_unknown_and_native_entries_stay(self):
        self.assertFalse(shell.browser_menu_entry(None))
        self.assertFalse(shell.browser_menu_entry("_NSWritingToolsItem"))
        self.assertFalse(shell.browser_menu_entry("WKMenuItemIdentifierTranslate"))
        self.assertTrue(shell.browser_menu_entry("WKMenuItemIdentifierOpenLinkInNewWindow"))


class WindowStateTest(TempDirTest):
    def test_round_trip_and_permissions(self):
        state = {"x": -1200, "y": 40, "width": 1100, "height": 700, "maximized": True}
        self.assertTrue(shell.save_window_state(self.data, state))
        self.assertEqual(shell.load_window_state(self.data), state)
        if os.name == "posix":
            mode = stat.S_IMODE(os.stat(os.path.join(self.data, shell.WINDOW_STATE_FILE)).st_mode)
            self.assertEqual(mode, 0o600)

    def test_missing_or_broken_file(self):
        self.assertIsNone(shell.load_window_state(self.data))
        path = os.path.join(self.data, shell.WINDOW_STATE_FILE)
        for content in (b"{not json", b"[1, 2]", b'{"x": 1}', b'{"x": 0, "y": 0, "width": -5, "height": 600}',
                        b'{"x": "1", "y": 0, "width": 800, "height": 600}',
                        b'{"x": true, "y": 0, "width": 800, "height": 600}',
                        b'{"x": 1e300, "y": 0, "width": 800, "height": 600}', b"\xff\xfe"):
            with self.subTest(content=content):
                with open(path, "wb") as fh:
                    fh.write(content)
                with self.assertLogs("albumist.shell", "WARNING"):
                    self.assertIsNone(shell.load_window_state(self.data))

    def test_normalise_drops_unknown_keys(self):
        state = shell.normalise_state({"x": 10.4, "y": 20.6, "width": 1000, "height": 700, "maximized": "yes",
                                       "evil": "<script>"})
        self.assertEqual(state, {"x": 10, "y": 21, "width": 1000, "height": 700, "maximized": False})
        self.assertFalse(shell.save_window_state(self.data, {"x": 0}))
        self.assertFalse(os.path.exists(os.path.join(self.data, shell.WINDOW_STATE_FILE)))


class ClampTest(unittest.TestCase):
    def clamp(self, saved, screens=(PRIMARY, RIGHT)):
        return shell.clamp_window(saved, screens)

    def test_first_run_is_centred_on_the_primary_screen_and_fits_it(self):
        self.assertEqual(self.clamp(None), {"x": 80, "y": 52, "width": 1280, "height": 820, "maximized": False})
        small = (0, 25, 1280, 775)
        self.assertEqual(shell.clamp_window(None, [small]),
                         {"x": 0, "y": 25, "width": 1280, "height": 775, "maximized": False})

    def test_saved_frame_on_a_screen_is_kept(self):
        saved = {"x": 1600, "y": 100, "width": 1200, "height": 800, "maximized": False}
        self.assertEqual(self.clamp(saved), saved)

    def test_partly_off_screen_is_moved_inside(self):
        saved = {"x": 1000, "y": -100, "width": 1200, "height": 800, "maximized": False}
        # mostly on the right monitor: moved fully onto it
        self.assertEqual(self.clamp(saved), {"x": 1440, "y": 0, "width": 1200, "height": 800, "maximized": False})
        below = {"x": 100, "y": 700, "width": 1100, "height": 700, "maximized": False}
        self.assertEqual(self.clamp(below, [PRIMARY]),
                         {"x": 100, "y": 200, "width": 1100, "height": 700, "maximized": False})

    def test_unplugged_monitor_centres_on_primary(self):
        saved = {"x": 3000, "y": 100, "width": 1200, "height": 800, "maximized": True}
        self.assertEqual(self.clamp(saved, [PRIMARY]),
                         {"x": 120, "y": 62, "width": 1200, "height": 800, "maximized": True})

    def test_size_is_clamped_between_minimum_and_screen(self):
        huge = {"x": 0, "y": 0, "width": 5000, "height": 4000, "maximized": False}
        self.assertEqual(self.clamp(huge, [PRIMARY]),
                         {"x": 0, "y": 25, "width": 1440, "height": 875, "maximized": False})
        tiny = {"x": 50, "y": 50, "width": 300, "height": 200, "maximized": False}
        self.assertEqual(self.clamp(tiny, [PRIMARY]),
                         {"x": 50, "y": 50, "width": 1000, "height": 680, "maximized": False})
        # a screen smaller than the minimum: the screen wins (the OS keeps its own minimum)
        self.assertEqual(shell.clamp_window(None, [(0, 0, 800, 600)])["width"], 800)

    def test_negative_coordinates(self):
        saved = {"x": -1100, "y": -900, "width": 1000, "height": 700, "maximized": False}
        self.assertEqual(self.clamp(saved, [PRIMARY, LEFT_ABOVE]), saved)

    def test_no_screen_known(self):
        self.assertEqual(shell.clamp_window(None, []),
                         {"x": None, "y": None, "width": 1280, "height": 820, "maximized": False})
        self.assertEqual(shell.clamp_window({"x": 1, "y": 1, "width": 10, "height": 10}, [])["width"], 1000)
        self.assertEqual(shell.clamp_window("garbage", [(0, 0, 0, 0), ("bad",)])["x"], None)

    def test_flip_y_round_trip(self):
        cocoa = (100.0, 200.0, 1200.0, 800.0)
        top_left = shell.flip_y(cocoa, 900)
        self.assertEqual(top_left, (100, -100, 1200, 800))
        self.assertEqual(shell.flip_y(top_left, 900), (100, 200, 1200, 800))


class KeeperTest(TempDirTest):
    def test_saves_once_after_changes_and_skips_unchanged(self):
        frames = [{"x": 10, "y": 20, "width": 1100, "height": 700, "maximized": False}]
        keeper = shell.WindowKeeper(self.data, lambda: frames[-1], delay=60)
        for _ in range(5):
            keeper.changed()
        self.assertTrue(keeper.flush())  # flush cancels the pending timer
        self.assertIsNone(keeper._timer)
        self.assertEqual(shell.load_window_state(self.data), frames[-1])
        self.assertFalse(keeper.flush())  # nothing new
        frames.append(None)  # full screen / minimised: keep the last frame
        self.assertFalse(keeper.flush())
        self.assertEqual(shell.load_window_state(self.data), frames[0])

    def test_debounce_timer_saves(self):
        saved = threading.Event()
        frame = {"x": 1, "y": 2, "width": 1000, "height": 700, "maximized": False}

        def read():
            saved.set()
            return frame
        keeper = shell.WindowKeeper(self.data, read, delay=0.01)
        keeper.changed()
        self.assertTrue(saved.wait(2))
        for _ in range(200):
            if shell.load_window_state(self.data) == frame:
                break
            threading.Event().wait(0.01)
        self.assertEqual(shell.load_window_state(self.data), frame)

    def test_read_failure_keeps_the_file(self):
        shell.save_window_state(self.data, {"x": 1, "y": 2, "width": 1000, "height": 700})

        def broken():
            raise RuntimeError("window gone")
        keeper = shell.WindowKeeper(self.data, broken, delay=60)
        with self.assertLogs("albumist.shell", "ERROR"):
            self.assertFalse(keeper.flush())
        self.assertEqual(shell.load_window_state(self.data)["x"], 1)


class TrackedFrameTest(unittest.TestCase):
    START = {"x": 100, "y": 100, "width": 1200, "height": 800, "maximized": False}

    def test_moves_and_resizes(self):
        frame = shell.TrackedFrame(self.START)
        frame.moved(150, 90)
        frame.resized(1300, 850)
        self.assertEqual(frame.state(), {"x": 150, "y": 90, "width": 1300, "height": 850, "maximized": False})

    def test_maximise_keeps_the_normal_frame_whatever_the_event_order(self):
        for order in ("resize-first", "flag-first"):
            with self.subTest(order=order):
                frame = shell.TrackedFrame(self.START)
                if order == "flag-first":
                    frame.maximized()
                frame.moved(-8, -8)
                frame.resized(1936, 1056)
                if order == "resize-first":
                    frame.maximized()
                self.assertEqual(frame.state(), {**self.START, "maximized": True})
                frame.restored()
                frame.moved(100, 100)
                frame.resized(1200, 800)
                self.assertEqual(frame.state(), self.START)

    def test_minimised_remembers_whether_it_was_maximised(self):
        frame = shell.TrackedFrame({**self.START, "maximized": True})
        frame.minimized()
        frame.moved(-32000, -32000)
        frame.minimized()  # a second event while minimised does not forget
        self.assertEqual(frame.state(), {**self.START, "maximized": True})
        plain = shell.TrackedFrame(self.START)
        plain.minimized()
        self.assertFalse(plain.state()["maximized"])

    def test_no_position_yet(self):
        frame = shell.TrackedFrame({"x": None, "y": None, "width": 1280, "height": 820, "maximized": False})
        self.assertIsNone(frame.state())
        frame.moved(10, 20)
        self.assertEqual(frame.state()["x"], 10)


class LanguageWatcherTest(TempDirTest):
    def test_poll_reports_changes_once(self):
        store = FakeStore(self.data, "ro")
        watcher = shell.LanguageWatcher(store.settings_path(), lambda: store.get_settings()["lang"])
        self.assertIsNone(watcher.poll())
        store.set("en")
        os.utime(store.path, ns=(1, 10**18))  # a new mtime even on coarse file-system clocks
        self.assertEqual(watcher.poll(), "en")
        self.assertIsNone(watcher.poll())
        store.set("en")  # rewritten, same language
        os.utime(store.path, ns=(1, 2 * 10**18))
        self.assertIsNone(watcher.poll())
        os.unlink(store.path)
        with self.assertRaises(OSError):
            watcher.poll()  # FakeStore raises; the run loop logs it

    def test_run_stops(self):
        store = FakeStore(self.data, "ro")
        watcher = shell.LanguageWatcher(store.settings_path(), lambda: store.get_settings()["lang"], interval=0.01)
        stop, seen = threading.Event(), []
        thread = threading.Thread(target=watcher.run, args=(stop, seen.append))
        thread.start()
        store.set("en")
        os.utime(store.path, ns=(1, 10**18))
        for _ in range(300):
            if seen:
                break
            threading.Event().wait(0.01)
        stop.set()
        thread.join(2)
        self.assertEqual(seen, ["en"])
        self.assertFalse(thread.is_alive())


class GenericShellTest(TempDirTest):
    def test_run_command_and_quit(self):
        store = FakeStore(self.data, "en")
        desktop = shell.Shell(self.data, store)
        self.assertEqual(desktop.get_lang(), "en")

        class FakeEvent:
            def __init__(self):
                self.handlers = []

            def __iadd__(self, fn):
                self.handlers.append(fn)
                return self

        class FakeWindow:
            def __init__(self):
                self.events = type("E", (), {})()
                for name in ("moved", "resized", "maximized", "minimized", "restored", "closing", "closed"):
                    setattr(self.events, name, FakeEvent())
                self.scripts, self.destroyed = [], False

            def run_js(self, script):
                self.scripts.append(script)

            def destroy(self):
                self.destroyed = True

        window = FakeWindow()
        geometry = desktop.geometry()
        self.assertEqual(geometry["x"], None)  # the generic shell knows no screens
        desktop.attach(window, geometry)
        desktop.run_command("export")
        self.assertEqual(window.scripts, [shell.command_script("export")])
        for handler in window.events.moved.handlers:
            handler(5, 6)
        desktop.quit()
        self.assertTrue(window.destroyed)
        self.assertEqual(shell.load_window_state(self.data)["x"], 5)  # quit saves the frame first

    def test_background_follows_the_colour_scheme(self):
        desktop = shell.Shell(self.data, FakeStore(self.data))
        self.assertEqual(desktop.background(), shell.BACKGROUND["light"])
        desktop.prefers_dark = lambda: True
        self.assertEqual(desktop.background(), shell.BACKGROUND["dark"])
        self.assertTrue(desktop.dark)

        def broken():
            raise OSError("no registry")
        desktop.prefers_dark = broken
        with self.assertLogs("albumist.shell", "WARNING"):
            self.assertEqual(desktop.background(), shell.BACKGROUND["light"])

    def test_unknown_platform_gets_the_generic_shell(self):
        self.assertIs(type(shell.create(self.data, FakeStore(self.data), platform="linux")), shell.Shell)
        with mock.patch.dict(sys.modules, {"albumist.shell_win": None}), \
                self.assertLogs("albumist.shell", "ERROR"):
            self.assertIs(type(shell.create(self.data, FakeStore(self.data), platform="win32")), shell.Shell)

    def test_bad_store_falls_back_to_romanian(self):
        class Broken:
            def get_settings(self):
                raise OSError("unreadable")
        with self.assertLogs("albumist.shell", "WARNING"):
            self.assertEqual(shell.Shell(self.data, Broken()).get_lang(), "ro")


class FrozenRulesTest(TempDirTest):
    def test_browser_flag_is_ignored_when_frozen(self):
        args = entry.parse_args(["--browser", "-psn_0_12345", "--data", self.data], frozen=True)
        self.assertFalse(args.browser)
        self.assertEqual(args.data, self.data)
        self.assertEqual(sorted(args.ignored), ["--browser", "-psn_0_12345"])
        with self.assertRaises(SystemExit), open(os.devnull, "w") as null, contextlib.redirect_stderr(null):
            entry.parse_args(["--port", "70000"], frozen=True)

    def test_from_source_keeps_the_browser_and_rejects_unknown_args(self):
        args = entry.parse_args(["--browser"], frozen=False)
        self.assertTrue(args.browser)
        self.assertEqual(args.ignored, [])
        with self.assertRaises(SystemExit), open(os.devnull, "w") as null, contextlib.redirect_stderr(null):
            entry.parse_args(["-psn_0_1"], frozen=False)

    def test_frozen_hand_off_never_opens_a_browser(self):
        # a running instance that does not answer (nothing listens on the port it wrote)
        entry.write_instance(self.data, 9, "0" * 64)
        alerts = []
        with mock.patch.object(entry.webbrowser, "open") as browser, \
                mock.patch.object(shell.Shell, "alert", lambda self, title, text: alerts.append(title)), \
                mock.patch.object(shell, "create", lambda data_dir, store, debug=False: shell.Shell(data_dir, store)):
            self.assertEqual(entry.hand_off(self.data, frozen=True), 1)
            browser.assert_not_called()
            self.assertEqual(alerts, [shell.LABELS["ro"]["alert.running"]])
            self.assertEqual(entry.hand_off(self.data, frozen=False), 0)
            browser.assert_called_once_with("http://127.0.0.1:9/")


@unittest.skipUnless(HAVE_APPKIT, "macOS with pyobjc only")
class MacGlueTest(TempDirTest):
    def setUp(self):
        super().setUp()
        from albumist import shell_mac
        self.mac = shell_mac

    def test_native_menu_bar(self):
        import AppKit
        main, special = self.mac.build_main_menu(shell.build_menu("en", "darwin"), None)
        self.assertEqual(sorted(special), ["app", "help", "services", "window"])
        titles = [main.itemAtIndex_(i).submenu().title() for i in range(main.numberOfItems())]
        self.assertEqual(titles, ["Albumist", "File", "Edit", "View", "Window", "Help"])

        def find(menu, title):
            for item in menu.itemArray():
                if item.title() == title and not item.isHidden():
                    return item
                if item.submenu() is not None:
                    found = find(item.submenu(), title)
                    if found is not None:
                        return found
            return None
        cmd, shift = AppKit.NSEventModifierFlagCommand, AppKit.NSEventModifierFlagShift
        redo = find(main, "Redo")
        self.assertEqual((redo.keyEquivalent(), redo.keyEquivalentModifierMask()), ("z", cmd | shift))
        self.assertEqual(str(redo.action()), "albumistPerform:")
        self.assertEqual(str(redo.representedObject()), "cmd:redo")
        paste = find(main, "Paste")
        self.assertEqual((str(paste.action()), paste.target()), ("paste:", None))
        quit_ = find(main, "Quit Albumist")
        self.assertEqual(str(quit_.representedObject()), "role:quit")
        full = find(main, "Enter Full Screen")
        self.assertEqual(full.keyEquivalentModifierMask(), cmd | AppKit.NSEventModifierFlagControl)
        zoom_items = [i for i in find(main, "Zoom In").menu().itemArray() if str(i.representedObject()) == "cmd:zoom-in"]
        self.assertEqual([(i.keyEquivalent(), bool(i.isHidden())) for i in zoom_items], [("+", False), ("=", True)])
        self.assertTrue(zoom_items[1].allowsKeyEquivalentWhenHidden())
        self.assertEqual(find(main, "English").state(), AppKit.NSControlStateValueOn)
        self.assertEqual(find(main, "Română").state(), AppKit.NSControlStateValueOff)

    def test_menu_actions_route_to_commands(self):
        desktop = self.mac.MacShell(self.data, FakeStore(self.data))
        ran, quits = [], []
        desktop.run_command = ran.append
        desktop.quit = lambda: quits.append(True)
        desktop._menu_action("cmd:export")
        desktop._menu_action("role:quit")
        with self.assertLogs("albumist.shell", "WARNING") as logs:
            desktop._menu_action("cmd:rm -rf")
            desktop._menu_action("bogus")
        self.assertEqual(len(logs.records), 2)
        self.assertEqual((ran, quits), (["export"], [True]))

    def test_screens_use_top_left_coordinates(self):
        screens = self.mac.MacShell(self.data, FakeStore(self.data)).screens()
        self.assertTrue(screens)
        x, y, width, height = screens[0]
        self.assertEqual(x, 0)
        self.assertGreaterEqual(y, 0)  # below the menu bar
        self.assertGreater(width, 0)
        self.assertGreater(height, 0)

    def test_right_click_filter_replaces_pywebview_handler(self):
        import AppKit
        import WebKit
        self.mac.install_context_menu_filter()
        import webview.platforms.cocoa as cocoa
        view = cocoa.BrowserView.WebKitHost.alloc().initWithFrame_configuration_(
            AppKit.NSMakeRect(0, 0, 10, 10), WebKit.WKWebViewConfiguration.alloc().init())
        menu = AppKit.NSMenu.alloc().init()
        for identifier in ("WKMenuItemIdentifierReload", None, "WKMenuItemIdentifierPaste"):
            item = AppKit.NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(identifier or "-", None, "")
            if identifier:
                item.setIdentifier_(identifier)
            menu.addItem_(item if identifier else AppKit.NSMenuItem.separatorItem())
        view.willOpenMenu_withEvent_(menu, None)
        self.assertEqual([str(i.identifier()) for i in menu.itemArray()], ["WKMenuItemIdentifierPaste"])


if __name__ == "__main__":
    unittest.main()
