#!/usr/bin/env bash
# PreToolUse(Edit|Write): block writing secret material or secret files into the repository.
set -uo pipefail
read -r path content < <(python3 -c '
import json,sys
d=json.load(sys.stdin).get("tool_input",{})
c=(d.get("content") or "")+(d.get("new_string") or "")
print(d.get("file_path",""), c.replace("\n"," "))' 2>/dev/null) || exit 0
block() { echo "BLOCKED by .claude/hooks/guard-write.sh: $1" >&2; exit 2; }
case "$path" in *.env|*/.env.*|*.pem|*identity.key|*id_rsa*|*id_ed25519*) block "writing secret files ($path) is forbidden";; esac
case "$path" in */.claude/hooks/*|*/scripts/agent-check.sh) exit 0;; esac
printf '%s' "$content" | grep -qE -- '-----BEGIN [A-Z ]*PRIVATE KEY-----|ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,}|sk-ant-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16}' && block "content looks like a secret/token; use environment variables or a secret store"
exit 0
