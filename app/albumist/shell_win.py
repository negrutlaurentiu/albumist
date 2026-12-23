"""Windows glue for the Albumist window (pythonnet, WinForms + Edge WebView2; imported only on Windows, through
shell.create).

Written against pywebview 6.2's winforms/edgechromium backends. pywebview builds the menu strip from shell.build_menu
(converted to its Menu/MenuAction); this module adds what that API lacks: Ctrl shortcuts and check marks on the
items, relabelling when the language changes, a dark title bar in dark mode, a right-click menu only in text fields
(with the editing entries), and no page zoom of its own. Every native step is best effort and logs instead of
raising, so a change in those backends leaves pywebview's defaults rather than a broken window.
"""

from __future__ import annotations

import functools
import logging

from . import shell
from .shell import COMMANDS, Item, Separator, Submenu

log = logging.getLogger("albumist.shell")

# WebView2 context-menu entries kept in a text field (CoreWebView2ContextMenuItem.Name); elsewhere there is no menu.
EDIT_MENU_ITEMS = frozenset({"undo", "redo", "cut", "copy", "paste", "pasteAndMatchStyle", "selectAll", "emoji"})


def _invoke(form, fn) -> None:
    """Runs fn on the form's UI thread (directly when already there); errors are logged, never raised into .NET."""
    def guarded():
        try:
            fn()
        except Exception:
            log.exception("window update failed")
    from System import Action
    if form.InvokeRequired:
        form.Invoke(Action(guarded))
    else:
        guarded()


def _keys(item: Item):
    from System.Windows.Forms import Keys
    value = shell.windows_key_code(item)
    try:
        return Keys(value)
    except Exception:  # older pythonnet: no enum constructor from int
        import clr
        from System import Enum
        return Enum.ToObject(clr.GetClrType(Keys), value)


def _menu_strip(form):
    for control in form.Controls:
        if control.GetType().Name == "MenuStrip":
            return control
    return None


def _decorate(collection, entries, lang: str) -> bool:
    """Walks pywebview's ToolStrip items alongside the model they were built from (same order) and adds the
    shortcut keys and check marks. Stops at the first item whose text does not match: then the backend built the
    strip differently, and a shortcut on the wrong item would be worse than none."""
    natives = list(collection)
    if len(natives) != len(entries):
        log.warning("menu strip has %d items where %d were expected; no shortcuts", len(natives), len(entries))
        return False
    for native, entry in zip(natives, entries):
        if isinstance(entry, Separator):
            continue
        if str(native.Text) != entry.label:
            log.warning("menu item %r where %r was expected; no shortcuts", str(native.Text), entry.label)
            return False
        if isinstance(entry, Submenu):
            if not _decorate(native.DropDownItems, entry.items, lang):
                return False
            continue
        if entry.key:
            native.ShortcutKeys = _keys(entry)
            native.ShortcutKeyDisplayString = shell.shortcut_text(entry, lang)
        if entry.checked:
            native.Checked = True
    return True


def _dark_title_bar(form) -> None:
    import ctypes
    hwnd = ctypes.c_void_p(form.Handle.ToInt64())
    on = ctypes.c_int(1)
    for attribute in (20, 19):  # DWMWA_USE_IMMERSIVE_DARK_MODE: 20 since Windows 10 20H1, 19 before
        if ctypes.windll.dwmapi.DwmSetWindowAttribute(hwnd, attribute, ctypes.byref(on), ctypes.sizeof(on)) == 0:
            return


class WinShell(shell.Shell):
    platform = "win32"

    def __init__(self, data_dir, store, debug=False):
        super().__init__(data_dir, store, debug)
        self._webview_tuned = False

    def screens(self) -> list[tuple]:
        import webview
        return [(s.x, s.y, s.width, s.height) for s in webview.screens]

    def prefers_dark(self) -> bool:
        import winreg
        path = r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, path) as key:
                value, _ = winreg.QueryValueEx(key, "AppsUseLightTheme")
        except OSError:
            return False
        return value == 0

    def window_options(self, geometry: dict) -> dict:
        options = super().window_options(geometry)
        options["menu"] = self.pywebview_menu(self.menu())
        return options

    def pywebview_menu(self, model) -> list:
        from webview.menu import Menu, MenuAction, MenuSeparator

        def convert(entries):
            out = []
            for entry in entries:
                if isinstance(entry, Separator):
                    out.append(MenuSeparator())
                elif isinstance(entry, Submenu):
                    out.append(Menu(entry.label, convert(entry.items)))
                else:
                    out.append(MenuAction(entry.label, functools.partial(self._menu_action, entry)))
            return out
        return convert(model)

    def _menu_action(self, item: Item) -> None:  # pywebview runs it on a new thread
        if item.command in COMMANDS:
            self.run_command(item.command)
        elif item.role == "quit":
            self.quit()

    def attach(self, window, geometry: dict) -> None:
        super().attach(window, geometry)
        window.events.before_show += self._before_show
        if not self.debug:
            window.events.loaded += self._loaded

    def _before_show(self, window):
        """UI thread: the form and pywebview's menu strip exist, the window is not shown yet."""
        form = window.native
        try:
            strip = _menu_strip(form)
            if strip is not None:
                _decorate(strip.Items, self.menu(), self.get_lang())
        except Exception:
            log.exception("menu shortcuts could not be set")
        if self.dark:
            try:
                _dark_title_bar(form)
            except Exception:
                log.exception("dark title bar failed")

    def started(self) -> None:
        if not self.window.events.shown.wait(30):
            return
        self.language_watcher().run(self._stop, self._relabel)

    def _relabel(self, lang: str) -> None:
        form = self.window.native
        model = self.menu()
        menus = self.pywebview_menu(model)

        def swap():
            old = _menu_strip(form)
            form.set_window_menu(menus)  # pywebview's own builder (adds a new strip)
            if old is not None:
                form.Controls.Remove(old)
                old.Dispose()
            strip = _menu_strip(form)
            if strip is not None:
                _decorate(strip.Items, model, lang)
        _invoke(form, swap)

    def _loaded(self) -> None:
        if self._webview_tuned:
            return
        self._webview_tuned = True
        form = self.window.native

        def tune():
            core = form.browser.webview.CoreWebView2
            settings = core.Settings
            settings.IsZoomControlEnabled = False  # Ctrl+wheel / Ctrl+Plus would zoom the page like a browser
            try:
                settings.IsPinchZoomEnabled = False
            except Exception:
                pass  # older WebView2 runtime
            settings.IsBuiltInErrorPageEnabled = False  # never a browser error page naming 127.0.0.1
            core.ContextMenuRequested += self._context_menu
            settings.AreDefaultContextMenusEnabled = True  # only after the filter above is in place
        _invoke(form, tune)

    def _context_menu(self, sender, args) -> None:
        try:
            if not args.ContextMenuTarget.IsEditable:
                args.Handled = True  # no menu outside text fields
                return
            items = args.MenuItems
            for i in reversed(range(items.Count)):
                entry = items[i]
                if str(entry.Kind) != "Separator" and str(entry.Name) not in EDIT_MENU_ITEMS:
                    items.RemoveAt(i)
            previous_separator = True
            for i in reversed(range(items.Count)):  # trailing, then doubled separators
                is_sep = str(items[i].Kind) == "Separator"
                if is_sep and (previous_separator or i == 0):
                    items.RemoveAt(i)
                previous_separator = is_sep
            if items.Count == 0:
                args.Handled = True
        except Exception:
            log.exception("right-click menu filter failed")
            args.Handled = True

    def alert(self, title: str, message: str) -> None:
        import ctypes
        ctypes.windll.user32.MessageBoxW(None, message, title, 0x10 | 0x10000)  # MB_ICONERROR | MB_SETFOREGROUND

