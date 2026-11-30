#!/bin/sh
set -eu
case "$1" in
  files) exec python3 /app/files.py ;;
  forwarding) exec python3 /app/forwarding.py ;;
  *) exit 64 ;;
esac
