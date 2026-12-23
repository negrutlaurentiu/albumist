#!/bin/sh
# Serve the Albumist site locally at http://127.0.0.1:8090 (localhost only).
exec python3 -m http.server 8090 --bind 127.0.0.1 -d "$(dirname "$0")"
