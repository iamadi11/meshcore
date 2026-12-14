#!/usr/bin/env bash
# PostToolUse(Edit|Write): rustfmt the edited Rust file (non-blocking; reports errors).
set -uo pipefail
path=$(python3 -c 'import json,sys; print(json.load(sys.stdin).get("tool_input",{}).get("file_path",""))' 2>/dev/null) || exit 0
case "$path" in *.rs) [ -f "$path" ] && command -v rustfmt >/dev/null && { rustfmt --edition 2021 "$path" 2>&1 | head -5 >&2 || true; } ;; esac
exit 0
