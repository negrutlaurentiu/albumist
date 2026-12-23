"""Albumist desktop shell: `python -m albumist [--browser] [--port N] [--data DIR]`.

Starts the local server on 127.0.0.1 (a free port unless --port), then shows it in a pywebview window, or in the
default browser with --browser. One instance per data folder: a second start brings the first one forward (or
opens its URL) and exits.

The installed (frozen) app never opens a browser: --browser is ignored there, and when the window cannot be shown or
the running instance cannot be brought forward it says so in a native message box. The native menu bar, the
remembered window frame and the other desktop conventions live in shell.py.
"""

from __future__ import annotations

import argparse
import json
import logging
import logging.handlers
import os
import signal
import subprocess
import sys
import threading
import urllib.request
import webbrowser

from . import __version__, paths, shell

log = logging.getLogger("albumist")

WINDOW_TITLE = "Albumist"
WINDOW_SIZE = shell.DEFAULT_SIZE
WINDOW_MIN_SIZE = shell.MIN_SIZE
INSTANCE_FILE = "instance.json"
LOCK_FILE = "albumist.lock"

# Runs in a child process: Tk must own the main thread (on macOS a Tk window from a server thread aborts the
# whole process), so the dialog lives in its own interpreter and a crash there cannot take the server down.
_TK_PICKER = r"""
import json, sys
try:
    import tkinter
    from tkinter import filedialog
except Exception:
    sys.exit(3)
root = tkinter.Tk()
root.withdraw()
try:
    root.attributes("-topmost", True)
except Exception:
    pass
if sys.argv[3:4] == ["save"]:
    path = filedialog.asksaveasfilename(title=sys.argv[1], initialdir=sys.argv[2] or None, initialfile=sys.argv[4],
                                        defaultextension=".mp4", filetypes=[("MP4", "*.mp4")], parent=root)
elif sys.argv[3:4] == ["files"]:
    path = list(filedialog.askopenfilenames(title=sys.argv[1], initialdir=sys.argv[2] or None, parent=root,
                                            filetypes=[("Archive", "*.zip *.tgz *.gz")]) or [])
else:
    path = filedialog.askdirectory(title=sys.argv[1], initialdir=sys.argv[2] or None, mustexist=True, parent=root)
root.destroy()
sys.stdout.write(json.dumps({"path": path or None}))
"""
# The archives "Add from cloud" imports (Google Takeout parts, an icloud.com zip, any zip): a Takeout .tgz part shows
# through its last extension, since a file dialog matches one extension only.
ARCHIVE_FILE_TYPES = ("Archive (*.zip;*.tgz;*.gz)",)


def parse_args(argv: list[str] | None, frozen: bool | None = None) -> argparse.Namespace:
    """Command-line options. In the installed app (`frozen`), --browser is ignored and unknown arguments (macOS can
    pass a `-psn_...` process serial number) are skipped instead of ending the app before it shows anything; both
    land in `args.ignored` for the log."""
    frozen = shell.is_frozen() if frozen is None else frozen
    parser = argparse.ArgumentParser(prog="albumist", description="Albumist: turn a folder of photos into an album.")
    parser.add_argument("--browser", action="store_true",
                        help=argparse.SUPPRESS if frozen else "open in the default browser instead of a window")
    parser.add_argument("--port", type=int, default=0, help="port on 127.0.0.1 (default: a free port)")
    parser.add_argument("--data", default=None, help="app data folder (default: the per-OS application folder)")
    parser.add_argument("--debug", action="store_true", help="verbose logging")
    parser.add_argument("--version", action="version", version=f"Albumist {__version__}")
    if frozen:
        args, ignored = parser.parse_known_args(argv)
        if args.browser:
            args.browser = False
            ignored.append("--browser")
        args.ignored = ignored
    else:
        args = parser.parse_args(argv)
        args.ignored = []
    if not 0 <= args.port <= 65535:
        parser.error("--port must be between 0 and 65535")
    return args


def setup_logging(data_dir: str, debug: bool) -> None:
    root = logging.getLogger("albumist")
    root.setLevel(logging.DEBUG if debug else logging.INFO)
    fmt = logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s")
    try:
        handler = logging.handlers.RotatingFileHandler(os.path.join(data_dir, "albumist.log"),
                                                       maxBytes=1_000_000, backupCount=3, encoding="utf-8")
        handler.setFormatter(fmt)
        root.addHandler(handler)
    except OSError as exc:
        print(f"Albumist: cannot write the log file: {exc}", file=sys.stderr)
    if sys.stderr is not None:  # a windowed (PyInstaller) build has no console
        console = logging.StreamHandler()
        console.setFormatter(fmt)
        root.addHandler(console)


# ---------- single instance ----------

class InstanceLock:
    """An OS file lock held for the life of the process; released automatically if the process dies."""

    def __init__(self, path: str):
        self.path = path
        self._fh = None

    def acquire(self) -> bool:
        fh = open(self.path, "a+b")
        try:
            if sys.platform == "win32":
                import msvcrt
                fh.seek(0)
                msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            fh.close()
            return False
        self._fh = fh
        return True

    def release(self) -> None:
        if self._fh is None:
            return
        try:
            if sys.platform == "win32":
                import msvcrt
                self._fh.seek(0)
                msvcrt.locking(self._fh.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(self._fh.fileno(), fcntl.LOCK_UN)
        except OSError as exc:
            log.warning("releasing the instance lock failed: %r", exc)
        finally:
            self._fh.close()
            self._fh = None


def write_instance(data_dir: str, port: int, token: str) -> None:
    from .project import atomic_write_json  # 0600, atomic
    atomic_write_json(os.path.join(data_dir, INSTANCE_FILE), {"port": port, "token": token, "pid": os.getpid()})


def remove_instance(data_dir: str) -> None:
    try:
        os.unlink(os.path.join(data_dir, INSTANCE_FILE))
    except FileNotFoundError:
        pass
    except OSError as exc:
        log.warning("could not remove %s: %r", INSTANCE_FILE, exc)


def hand_off(data_dir: str, frozen: bool | None = None) -> int:
    """Another instance owns this data folder: ask it to come forward. When it does not answer, open its URL in the
    browser (from source) or say in a message box that Albumist is already open (installed app)."""
    frozen = shell.is_frozen() if frozen is None else frozen
    info = None
    for _ in range(20):  # the first instance may still be starting
        try:
            with open(os.path.join(data_dir, INSTANCE_FILE), encoding="utf-8") as fh:
                info = json.load(fh)
            break
        except (OSError, ValueError):
            threading.Event().wait(0.25)
    if not isinstance(info, dict) or not isinstance(info.get("port"), int):
        print("Albumist is already running.", file=sys.stderr)
        if frozen:
            _alert(data_dir, "alert.running")
        return 1
    url = f"http://127.0.0.1:{info['port']}/"
    request = urllib.request.Request(url + "api/focus", data=b"{}", method="POST", headers={
        "Content-Type": "application/json", "X-Albumist-Token": str(info.get("token", ""))})
    try:
        with urllib.request.urlopen(request, timeout=3) as resp:
            if json.load(resp).get("focused"):
                return 0
    except (OSError, ValueError) as exc:
        log.info("focusing the running instance failed (%r)", exc)
    if frozen:
        _alert(data_dir, "alert.running")
        return 1
    webbrowser.open(url)
    return 0


def _alert(data_dir: str, key: str, desktop: shell.Shell | None = None) -> None:
    """A native message box in the stored language: `key` is the title, `key + "_detail"` the text."""
    try:
        if desktop is None:
            from .project import ProjectStore
            desktop = shell.create(data_dir, ProjectStore(data_dir))
        text = shell.labels(desktop.get_lang())
        desktop.alert(text[key], text[key + "_detail"])
    except Exception:
        log.exception("could not show the %s message", key)


# ---------- folder pickers ----------

def tk_picker_available() -> bool:
    if getattr(sys, "frozen", False):  # a bundled app cannot run `python -c`
        return False
    import importlib.util
    return importlib.util.find_spec("tkinter") is not None


def tk_pick_folder(purpose: str, initial: str | None = None) -> str | None:
    """--browser mode: a Tk folder dialog in a child process. Raises PickerUnavailable when Tk cannot run."""
    return _tk_dialog([initial or ""])


def tk_save_file(suggested: str, initial: str | None = None) -> str | None:
    """--browser mode: a Tk "save as" dialog for the video file (.mp4), in a child process."""
    return _tk_dialog([initial or "", "save", suggested or "Album.mp4"])


def tk_pick_files(kind: str = "archives") -> list[str] | None:
    """--browser mode: a Tk multi-file dialog for archives, in a child process."""
    return _tk_dialog([_downloads(), "files"])


def _downloads() -> str:
    """Where a file dialog for archives opens: Downloads, where Takeout and icloud.com save them."""
    folder = os.path.join(os.path.expanduser("~"), "Downloads")
    return folder if os.path.isdir(folder) else ""


def _tk_dialog(args: list[str]):
    from .server import PickerUnavailable
    title = "Albumist"
    try:
        done = subprocess.run([sys.executable, "-I", "-c", _TK_PICKER, title, *args],
                              capture_output=True, timeout=1800, stdin=subprocess.DEVNULL,
                              env={**os.environ, "PYTHONIOENCODING": "utf-8"})
    except (OSError, subprocess.TimeoutExpired) as exc:
        log.warning("tk folder dialog failed: %r", exc)
        raise PickerUnavailable() from None
    if done.returncode != 0:
        log.warning("tk folder dialog exited with %s: %s", done.returncode, done.stderr[-500:].decode("utf-8", "replace"))
        raise PickerUnavailable()
    try:
        path = json.loads(done.stdout.decode("utf-8")).get("path")
    except (ValueError, AttributeError):
        raise PickerUnavailable() from None
    return path or None


class WebviewFolderPicker:
    """Native folder dialog through pywebview 6.

    `window.create_file_dialog` is called from the HTTP request thread, as pywebview requires (it must not run on
    the GUI thread, which would deadlock): on macOS pywebview marshals the panel onto the main thread itself; on
    Windows the call runs in a short-lived thread initialised as a COM single-threaded apartment, which the
    Windows file dialog needs.
    """

    def __init__(self, window, webview_module):
        self.window = window
        self.folder = getattr(getattr(webview_module, "FileDialog", None), "FOLDER", 20)

    def __call__(self, purpose: str, initial: str | None = None) -> str | None:
        def show():
            return self.window.create_file_dialog(self.folder, directory=initial or "")
        result = _run_sta(show) if sys.platform == "win32" else show()
        if not result:
            return None
        first = result[0] if isinstance(result, (list, tuple)) else result
        return str(first) if first else None


class WebviewSaveFilePicker:
    """Native "save as" dialog through pywebview 6 (FileDialog.SAVE), offered for .mp4 files; called from the HTTP
    request thread exactly like WebviewFolderPicker."""

    def __init__(self, window, webview_module):
        self.window = window
        self.save = getattr(getattr(webview_module, "FileDialog", None), "SAVE", 30)

    def __call__(self, suggested: str, initial: str | None = None) -> str | None:
        def show():
            return self.window.create_file_dialog(self.save, directory=initial or "", save_filename=suggested or "",
                                                  file_types=("MP4 video (*.mp4)",))
        result = _run_sta(show) if sys.platform == "win32" else show()
        if not result:
            return None
        first = result[0] if isinstance(result, (list, tuple)) else result
        return str(first) if first else None


class WebviewFilesPicker:
    """Native "open" dialog for several files through pywebview 6 (FileDialog.OPEN, allow_multiple), offered for the
    archives of "Add from cloud"; called from the HTTP request thread exactly like WebviewFolderPicker. Returns the
    picked paths, or None when nothing was picked."""

    def __init__(self, window, webview_module):
        self.window = window
        self.open = getattr(getattr(webview_module, "FileDialog", None), "OPEN", 10)

    def __call__(self, kind: str = "archives") -> list[str] | None:
        def show():
            return self.window.create_file_dialog(self.open, directory=_downloads(), allow_multiple=True,
                                                  file_types=ARCHIVE_FILE_TYPES)
        result = _run_sta(show) if sys.platform == "win32" else show()
        if not result:
            return None
        items = result if isinstance(result, (list, tuple)) else [result]
        return [str(item) for item in items if item] or None


def _run_sta(fn):
    import ctypes
    out: dict = {}

    def target():
        ole32 = ctypes.windll.ole32
        hr = ole32.CoInitializeEx(None, 0x2)  # COINIT_APARTMENTTHREADED
        try:
            out["value"] = fn()
        except BaseException as exc:  # re-raised in the caller's thread
            out["error"] = exc
        finally:
            if hr in (0, 1):  # S_OK, S_FALSE
                ole32.CoUninitialize()

    thread = threading.Thread(target=target, name="albumist-dialog", daemon=True)
    thread.start()
    thread.join()
    if "error" in out:
        raise out["error"]
    return out.get("value")


# ---------- run ----------

def run_browser(app, url: str) -> None:
    if tk_picker_available():
        app.pick_folder = tk_pick_folder
        app.pick_save_file = tk_save_file
        app.pick_files = tk_pick_files
    webbrowser.open(url)
    print(f"Albumist {__version__} is running at {url}  (Ctrl+C to stop)", flush=True)
    stop = threading.Event()
    # Explicit handlers: a process started in the background can inherit SIGINT as ignored, and SIGTERM should
    # also shut down cleanly (instance file removed, server closed).
    for name in ("SIGINT", "SIGTERM"):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), lambda *_: stop.set())
    try:
        while not stop.wait(0.5):  # a timed wait keeps Ctrl+C working on Windows
            pass
    except KeyboardInterrupt:
        pass
    print("Stopping.", flush=True)


def run_window(app, url: str, debug: bool, desktop: shell.Shell | None = None) -> bool:
    """Show the pywebview window; returns False when no GUI backend is available (the caller falls back to the
    browser from source, or reports the error in the installed app).

    `debug` turns on the web inspector and the browser's own right-click menu; main() never sets it in the
    installed app. `desktop` is the platform shell (menus, window frame); by default the one for this platform.
    """
    try:
        import webview
    except ImportError as exc:
        log.warning("pywebview is not available (%r)", exc)
        return False
    if desktop is None:
        desktop = shell.create(app.data_dir, app.store, debug)
    geometry = desktop.geometry()
    window = webview.create_window(WINDOW_TITLE, url, width=geometry["width"], height=geometry["height"],
                                   min_size=WINDOW_MIN_SIZE, background_color=desktop.background(),
                                   **desktop.window_options(geometry))
    desktop.attach(window, geometry)
    app.pick_folder = WebviewFolderPicker(window, webview)
    app.pick_save_file = WebviewSaveFilePicker(window, webview)
    app.pick_files = WebviewFilesPicker(window, webview)

    def focus():
        window.restore()
        window.show()
    app.focus = focus
    try:
        webview.start(desktop.started, debug=debug)  # blocks on the main thread until the window is closed
    except Exception:
        log.exception("the window could not be started")
        app.pick_folder = None
        app.pick_save_file = None
        app.pick_files = None
        app.focus = None
        return False
    return True


def main(argv: list[str] | None = None) -> int:
    frozen = shell.is_frozen()
    args = parse_args(argv, frozen)
    data_dir = os.path.abspath(args.data or paths.data_dir())
    os.makedirs(data_dir, mode=0o700, exist_ok=True)
    setup_logging(data_dir, args.debug)
    if args.ignored:
        log.info("ignored in the installed app: %s", " ".join(args.ignored))

    lock = InstanceLock(os.path.join(data_dir, LOCK_FILE))
    if not lock.acquire():
        return hand_off(data_dir, frozen)
    try:
        from . import server
        app = server.create_app(data_dir)
        try:
            httpd = server.make_server(app, args.port)
        except OSError as exc:
            print(f"Albumist: cannot listen on 127.0.0.1:{args.port}: {exc}", file=sys.stderr)
            return 2
        thread = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.25},
                                  name="albumist-http", daemon=True)
        thread.start()
        url = f"http://127.0.0.1:{app.port}/"
        write_instance(data_dir, app.port, app.token)
        log.info("Albumist %s serving %s (data: %s)", __version__, url, data_dir)
        try:
            if args.browser:
                run_browser(app, url)
            else:
                # the installed app never shows the web inspector, whatever --debug says (that one only logs more)
                desktop = shell.create(data_dir, app.store, debug=args.debug and not frozen)
                if not run_window(app, url, desktop.debug, desktop):
                    if frozen:
                        _alert(data_dir, "alert.no_window", desktop)
                        return 1
                    log.warning("no window could be shown; using the browser")
                    run_browser(app, url)
        finally:
            httpd.shutdown()
            httpd.server_close()
            remove_instance(data_dir)
        return 0
    finally:
        lock.release()


if __name__ == "__main__":
    sys.exit(main())
