"""Where Albumist keeps its data, where exports go by default, and path containment checks.

Nothing here touches the user's photo library; these helpers only compute paths.
"""

from __future__ import annotations

import os
import re
import sys
import unicodedata

APP_NAME = "Albumist"

# Windows refuses these as file/folder names whatever the extension.
_WINDOWS_RESERVED = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}
_UNSAFE_CHARS = re.compile(r'[\x00-\x1f\x7f<>:"/\\|?*]')


def data_dir() -> str:
    """Per-OS application data directory (not created here)."""
    home = os.path.expanduser("~")
    if sys.platform == "darwin":
        return os.path.join(home, "Library", "Application Support", APP_NAME)
    if sys.platform == "win32":
        base = os.environ.get("APPDATA") or os.path.join(home, "AppData", "Roaming")
        return os.path.join(base, APP_NAME)
    base = os.environ.get("XDG_DATA_HOME") or os.path.join(home, ".local", "share")
    return os.path.join(base, APP_NAME.lower())


def web_dir() -> str:
    """The bundled UI files. Works from source and from a PyInstaller bundle that ships `albumist/web`."""
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "web")


def safe_folder_name(name: str, fallback: str = "Album") -> str:
    """A single path segment safe on macOS and Windows, derived from a user-typed album name."""
    cleaned = _UNSAFE_CHARS.sub(" ", name or "")
    cleaned = re.sub(r"\s+", " ", cleaned).strip().strip(".").strip()
    if not cleaned or cleaned.split(".")[0].upper() in _WINDOWS_RESERVED:
        cleaned = fallback
    return cleaned[:80].rstrip(". ") or fallback


def _norm(path: str) -> str:
    """Resolved, case-folded where the file system usually ignores case (macOS, Windows), and in one Unicode form on
    macOS, whose file systems treat "ț" typed (NFC) and "ț" from Finder (NFD) as the same name."""
    resolved = os.path.normcase(os.path.realpath(os.path.abspath(path)))
    if sys.platform == "darwin":
        resolved = unicodedata.normalize("NFC", resolved)
    if sys.platform in ("darwin", "win32"):
        resolved = resolved.casefold()
    return resolved


def _same_folder_above(path: str, root: str) -> bool:
    """True when `root` is `path` or one of its existing parent folders, compared by file identity (device + inode,
    or volume + file id on Windows). That catches every other spelling of the same folder that string rules miss:
    case or Unicode form on a file system that ignores them, 8.3 short names, a mount reached by another path."""
    try:
        target = os.stat(root)
    except OSError:
        return False
    if not target.st_ino:  # a file system without stable file ids: identity says nothing
        return False
    current = os.path.realpath(os.path.abspath(path))
    while True:
        try:
            st = os.stat(current)
            if (st.st_dev, st.st_ino) == (target.st_dev, target.st_ino):
                return True
        except OSError:
            pass  # not created yet: look at its parent
        parent = os.path.dirname(current)
        if parent == current:
            return False
        current = parent


def is_within(path: str, root: str) -> bool:
    """True when `path` is `root` itself or anywhere below it, however either is spelled (symlinks resolved; case and,
    on macOS, Unicode form ignored; the same folder recognised by its file identity).

    Errs on the side of "inside": callers use it to refuse writes, so a false positive only refuses more.
    """
    p, r = _norm(path), _norm(root)
    try:
        if os.path.commonpath([p, r]) == r:
            return True
    except ValueError:  # different drives on Windows
        pass
    return _same_folder_above(path, root)


def folder_paths(libraries) -> list[str]:
    """The photo folder paths of `libraries`: one path, a list of paths, or an album's `libraries` entries."""
    if libraries is None:
        return []
    if isinstance(libraries, str):
        return [libraries]
    out = []
    for lib in libraries:
        path = lib.get("path") if isinstance(lib, dict) else lib
        if isinstance(path, str) and path:
            out.append(path)
    return out


def within_any(path: str, libraries) -> bool:
    """True when `path` is inside (or is) any of the photo folders in `libraries` (see `folder_paths`)."""
    return any(is_within(path, root) for root in folder_paths(libraries))


def default_export_dir(album_name: str, library=None) -> str | None:
    """`~/Pictures/Albumist/<album>`; when that would land inside a photo folder, the first candidate that does not.
    `library` is one folder or the album's folders (see `folder_paths`).

    Returns None when every candidate is inside a photo folder (e.g. one of them is the home folder).
    """
    home = os.path.expanduser("~")
    folder = safe_folder_name(album_name)
    candidates = [
        os.path.join(home, "Pictures", APP_NAME, folder),
        os.path.join(home, "Documents", APP_NAME, folder),
        os.path.join(home, "Desktop", APP_NAME, folder),
    ]
    for candidate in candidates:
        if not within_any(candidate, library):
            return candidate
    return None


_NUMBERED_STEM = re.compile(r"^(.*\S) \((\d{1,6})\)$")


def file_key(path: str) -> str:
    """One spelling per file, for comparing paths that may not exist yet (see `_norm`)."""
    return _norm(path)


def unique_file(path: str, taken=frozenset()) -> str:
    """`path` when nothing is there yet, else the first free `<stem> (N)<ext>` beside it (N from 2; a stem that
    already ends in " (N)" counts on from N, so "Album (2).mp4" is followed by "Album (3).mp4"). `taken` holds
    `file_key`s of names that count as used although nothing is on disk yet (a video still being encoded)."""
    def free(candidate: str) -> bool:
        return not os.path.lexists(candidate) and (not taken or file_key(candidate) not in taken)

    if free(path):
        return path
    folder, name = os.path.split(path)
    stem, ext = os.path.splitext(name)
    base, n = stem, 2
    m = _NUMBERED_STEM.match(stem)
    if m:
        base, n = m.group(1), int(m.group(2)) + 1
    while True:
        candidate = os.path.join(folder, f"{base} ({n}){ext}")
        if free(candidate):
            return candidate
        n += 1
