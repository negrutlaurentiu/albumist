"""macOS glue for the Albumist window (PyObjC; imported only on macOS, through shell.create).

- The menu bar is built natively (pywebview's MenuAction has no shortcuts): Cmd shortcuts, the standard Cut / Copy /
  Paste / Select All that WKWebView needs for text fields, the system's Services, Window and Help menus. It is
  installed once the window is shown and rebuilt when the stored language changes. The window is created with
  menu=[], so pywebview never rebuilds the menu bar over it.
- The saved frame is applied natively before the window first shows, in Cocoa coordinates: pywebview's own move()
  measures from whichever screen is "main" at launch.
- The web view draws no background of its own, so the window colour shows until the interface paints.
- The right-click menu keeps the text-field entries and drops the browser ones (Reload, Inspect Element, ...).
"""

from __future__ import annotations

import logging
import threading

import AppKit
import objc
from PyObjCTools import AppHelper

from . import shell
from .shell import COMMANDS, Item, Separator, Submenu

log = logging.getLogger("albumist.shell")

_FULL_SCREEN = 1 << 14  # NSWindowStyleMaskFullScreen
_MODIFIERS = {
    "shift": AppKit.NSEventModifierFlagShift,
    "alt": AppKit.NSEventModifierFlagOption,
    "ctrl": AppKit.NSEventModifierFlagControl,
}
# Roles the system handles itself, sent to the first responder (the web view for the clipboard, the window, the app).
SELECTORS = {
    "cut": "cut:", "copy": "copy:", "paste": "paste:", "select-all": "selectAll:",
    "hide": "hide:", "hide-others": "hideOtherApplications:", "show-all": "unhideAllApplications:",
    "minimize": "performMiniaturize:", "zoom": "performZoom:", "front": "arrangeInFront:",
    "fullscreen": "toggleFullScreen:", "close": "performClose:",
}
ACTION = "albumistPerform:"


class AlbumistMenuTarget(AppKit.NSObject):
    """Target of the menu items that run Python. Each click goes to a worker thread: running a page command waits
    for the web view's answer, which needs the main thread the click arrives on."""

    def initWithHandler_(self, handler):
        self = objc.super(AlbumistMenuTarget, self).init()
        if self is None:
            return None
        self.handler = handler
        return self

    def albumistPerform_(self, sender):
        payload = str(sender.representedObject() or "")
        threading.Thread(target=self.handler, args=(payload,), name="albumist-menu", daemon=True).start()


def _menu_item(item: Item, target, key: str | None = None, hidden: bool = False):
    key = item.key if key is None else key
    if item.role in SELECTORS:
        action, payload = SELECTORS[item.role], None
    else:
        action, payload = ACTION, (f"cmd:{item.command}" if item.command else f"role:{item.role}")
    entry = AppKit.NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(item.label, action, key)
    if key:
        mask = AppKit.NSEventModifierFlagCommand
        for mod in item.mods:
            mask |= _MODIFIERS[mod]
        entry.setKeyEquivalentModifierMask_(mask)
    if payload is not None:
        entry.setTarget_(target)
        entry.setRepresentedObject_(payload)
    if item.checked:
        entry.setState_(AppKit.NSControlStateValueOn)
    if hidden:
        entry.setHidden_(True)
        entry.setAllowsKeyEquivalentWhenHidden_(True)
    return entry


def _fill(menu, entries, target, special: dict) -> None:
    for entry in entries:
        if isinstance(entry, Separator):
            menu.addItem_(AppKit.NSMenuItem.separatorItem())
        elif isinstance(entry, Submenu):
            parent = AppKit.NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(entry.label, None, "")
            parent.setSubmenu_(_submenu(entry, target, special))
            menu.addItem_(parent)
        else:
            menu.addItem_(_menu_item(entry, target))
            if entry.alias:
                menu.addItem_(_menu_item(entry, target, key=entry.alias, hidden=True))


def _submenu(sub: Submenu, target, special: dict):
    menu = AppKit.NSMenu.alloc().initWithTitle_(sub.label)
    if sub.role:
        special[sub.role] = menu
    _fill(menu, sub.items, target, special)
    return menu


def build_main_menu(model, target):
    """The NSMenu for a menu model, plus the submenus the system treats specially, by role."""
    special: dict = {}
    main = AppKit.NSMenu.alloc().initWithTitle_("MainMenu")
    _fill(main, model, target, special)
    return main, special


def _rect(r) -> tuple:
    return r.origin.x, r.origin.y, r.size.width, r.size.height


def _primary_height() -> float:
    screens = AppKit.NSScreen.screens()
    return screens[0].frame().size.height if screens else 0.0


def frame_state(nswindow) -> dict | None:
    """The window frame worth saving (top-left coordinates), or None in full screen or in the Dock."""
    if nswindow.styleMask() & _FULL_SCREEN or nswindow.isMiniaturized():
        return None
    x, y, width, height = shell.flip_y(_rect(nswindow.frame()), _primary_height())
    return {"x": x, "y": y, "width": width, "height": height, "maximized": bool(nswindow.isZoomed())}


def _will_open_menu(self, menu, event):
    try:
        shell.prune_context_menu(menu)
    except Exception:
        log.exception("filtering the right-click menu failed")
        menu.removeAllItems()  # pywebview's own behaviour: no menu at all


_menu_filter_installed = False


def install_context_menu_filter() -> None:
    """Replaces pywebview's right-click handling (which empties the menu unless debugging, text fields included)."""
    global _menu_filter_installed
    if _menu_filter_installed:
        return
    import webview.platforms.cocoa as cocoa
    objc.classAddMethods(cocoa.BrowserView.WebKitHost, [
        objc.selector(_will_open_menu, selector=b"willOpenMenu:withEvent:", signature=b"v@:@@"),
    ])
    _menu_filter_installed = True


def _web_view(window):
    import webview.platforms.cocoa as cocoa
    instance = cocoa.BrowserView.instances.get(window.uid)
    return getattr(instance, "webview", None)


class MacShell(shell.Shell):
    platform = "darwin"

    def __init__(self, data_dir, store, debug=False):
        super().__init__(data_dir, store, debug)
        self._target = AlbumistMenuTarget.alloc().initWithHandler_(self._menu_action)  # menu items do not retain it
        self._main_menu = None
        self._geometry: dict | None = None

    def screens(self) -> list[tuple]:
        AppKit.NSApplication.sharedApplication()  # the window-server connection NSScreen needs
        found = list(AppKit.NSScreen.screens() or [])
        if not found:
            return []
        primary = found[0].frame().size.height
        return [shell.flip_y(_rect(s.visibleFrame()), primary) for s in found]

    def prefers_dark(self) -> bool:
        style = AppKit.NSUserDefaults.standardUserDefaults().stringForKey_("AppleInterfaceStyle")
        return str(style or "").lower() == "dark"

    def window_options(self, geometry: dict) -> dict:
        return {"menu": []}

    def attach(self, window, geometry: dict) -> None:
        self.window = window
        self._geometry = geometry
        self.keeper = shell.WindowKeeper(self.data_dir, self._read_frame)
        AppKit.NSWindow.setAllowsAutomaticWindowTabbing_(False)  # one window: no "Show Tab Bar" in View
        events = window.events
        events.before_show += self._before_show
        events.moved += self.keeper.changed
        events.resized += self.keeper.changed
        events.maximized += self.keeper.changed
        events.restored += self.keeper.changed
        events.closing += self._closing
        events.closed += self._stop.set
        if not self.debug:
            try:
                install_context_menu_filter()
            except Exception:
                log.exception("the right-click menu filter could not be installed")

    def _before_show(self, window):
        """Main thread, the window built and not yet on screen."""
        try:
            geometry = self._geometry or {}
            if geometry.get("x") is not None:
                x, y, width, height = shell.flip_y(
                    (geometry["x"], geometry["y"], geometry["width"], geometry["height"]), _primary_height())
                window.native.setFrame_display_(AppKit.NSMakeRect(x, y, width, height), False)
                log.debug("window frame restored: %s", geometry)
        except Exception:
            log.exception("restoring the window frame failed")
        try:
            view = _web_view(window)
            if view is not None:
                view.setValue_forKey_(False, "drawsBackground")
        except Exception:
            log.exception("could not make the web view background transparent")

    def started(self) -> None:
        if not self.window.events.shown.wait(30):
            log.warning("the window was not shown; the menu bar keeps pywebview's default")
            return
        AppHelper.callAfter(self._install_menu)  # runs after pywebview has set its own default menu bar
        watcher = self.language_watcher()
        watcher.run(self._stop, lambda _lang: AppHelper.callAfter(self._install_menu))

    def _install_menu(self) -> None:
        try:
            main, special = build_main_menu(self.menu(), self._target)
            app = AppKit.NSApplication.sharedApplication()
            app.setMainMenu_(main)
            if "services" in special:
                app.setServicesMenu_(special["services"])
            if "window" in special:
                app.setWindowsMenu_(special["window"])
            if "help" in special:
                app.setHelpMenu_(special["help"])
            self._main_menu = main
            if log.isEnabledFor(logging.DEBUG):
                AppHelper.callLater(1.0, self._log_menu)  # after AppKit has added its own entries
        except Exception:
            log.exception("the menu bar could not be built")

    def _log_menu(self) -> None:
        def describe(item):
            if item.isSeparatorItem():
                return "-"
            key = str(item.keyEquivalent() or "")
            return f"{item.title()}{' [' + key + ']' if key else ''}{' (hidden)' if item.isHidden() else ''}"
        main = AppKit.NSApplication.sharedApplication().mainMenu()
        for top in main.itemArray() if main is not None else ():
            sub = top.submenu()
            if sub is not None:
                log.debug("menu %s: %s", sub.title(), ", ".join(describe(i) for i in sub.itemArray()))

    def _menu_action(self, payload: str) -> None:
        kind, _, name = payload.partition(":")
        if kind == "cmd" and name in COMMANDS:
            self.run_command(name)
        elif payload == "role:quit":
            self.quit()
        else:
            log.warning("unknown menu action %r", payload)

    def _read_frame(self) -> dict | None:
        nswindow = getattr(self.window, "native", None)
        if nswindow is None:
            return None
        if threading.current_thread() is threading.main_thread():
            return frame_state(nswindow)
        out: dict = {}
        done = threading.Event()

        def read():
            try:
                out["state"] = frame_state(nswindow)
            finally:
                done.set()
        AppHelper.callAfter(read)
        return out.get("state") if done.wait(2) else None

    def alert(self, title: str, message: str) -> None:
        app = AppKit.NSApplication.sharedApplication()
        app.setActivationPolicy_(AppKit.NSApplicationActivationPolicyRegular)
        app.activateIgnoringOtherApps_(True)
        box = AppKit.NSAlert.alloc().init()
        box.setMessageText_(title)
        box.setInformativeText_(message)
        box.runModal()
