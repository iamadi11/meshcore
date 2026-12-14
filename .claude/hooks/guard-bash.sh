#!/usr/bin/env bash
# PreToolUse(Bash): deterministically block dangerous git/filesystem/secret operations.
# Exit 2 = block (stderr is shown to the agent). Reads hook JSON on stdin.
set -uo pipefail
cmd=$(python3 -c 'import json,sys; print(json.load(sys.stdin).get("tool_input",{}).get("command",""))' 2>/dev/null) || exit 0
c=$(printf '%s' "$cmd" | tr '\n' ' ')
check() { # pattern, reason
  if printf '%s' "$c" | grep -qE -- "$1"; then echo "BLOCKED by .claude/hooks/guard-bash.sh: $2" >&2; exit 2; fi
}
check 'git\s+push.*(--force|\s-f(\s|$)|--force-with-lease|--mirror|\s\+[A-Za-z])' "force-push / history rewrite is forbidden (AGENTS.md rule 8)."
check 'git\s+push[^|;&]*[ :](main|refs/heads/main)(\s|$)' "pushing to main requires human release authorisation."
check 'git\s+(commit|push|merge)[^|;&]*--no-verify' "--no-verify bypasses checks."
check 'git\s+(filter-branch|filter-repo|replace)(\s|$)' "history rewriting is forbidden."
check 'git\s+branch\s+-D\s+(main|dev)(\s|$)' "deleting protected branches is forbidden."
check 'git\s+(checkout|switch)\s+main\s*(&&|;).*git\s+merge' "merging into main requires human release authorisation."
check 'rm\s+-[a-zA-Z]*r[a-zA-Z]*\s+(/|~|\$HOME|\.\.|\.git)(\s|/|$)' "recursive delete of a protected path."
check '(cat|less|head|tail|cp|scp)\s.*(\.env(\s|$)|id_rsa|id_ed25519|identity\.key|\.pem(\s|$))' "reading/copying secret material is forbidden."
check '(^|[;&|]\s*)(printenv|env)\s*($|\|)' "dumping the environment may expose secrets; query a specific non-secret variable."
exit 0
