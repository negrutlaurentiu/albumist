"""PyInstaller entry point: the frozen app starts here and hands over to `albumist.__main__.main`."""

import multiprocessing

from albumist.__main__ import main

if __name__ == "__main__":
    multiprocessing.freeze_support()  # no-op unless a worker process is ever spawned from the frozen exe
    raise SystemExit(main())
