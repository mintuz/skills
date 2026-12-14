#!/usr/bin/env bash
# Entry point for the host-lock FIFO wrapper and status inspector.
set -euo pipefail

script_dir="$(cd "$(dirname "$0")" && pwd -P)"
command -v python3 >/dev/null 2>&1 || { echo "host-lock: python3 is required" >&2; exit 1; }
exec python3 -I "$script_dir/host-lock.py" "$@"
