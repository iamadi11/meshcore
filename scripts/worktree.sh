#!/usr/bin/env bash
# Manage isolated worktrees for parallel agents. One branch per worktree, created from dev.
# Usage: worktree.sh new <branch> | list | conflicts | remove <branch>
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
root=${WORKTREE_ROOT:-../meshcore-worktrees}
case "${1:-}" in
  new)    b=${2:?branch}; [[ $b =~ ^(feature|fix|docs|security)/ ]] || { echo "branch must start with feature/ fix/ docs/ security/"; exit 2; }
          d=$root/${b//\//-}; git worktree add -b "$b" "$d" dev; echo "$d";;
  list)   git worktree list;;
  conflicts) # files changed by more than one active branch relative to dev
          for b in $(git for-each-ref --format='%(refname:short)' refs/heads/feature refs/heads/fix refs/heads/docs refs/heads/security); do
            git diff --name-only dev..."$b" | sed "s|^|$b |"; done | awk '{c[$2]=c[$2]" "$1; n[$2]++} END {for (f in n) if (n[f]>1) {print "CONFLICT " f ":" c[f]; x=1} exit x}' \
          && echo "no overlapping file ownership";;
  remove) b=${2:?branch}; git worktree remove "$root/${b//\//-}";;
  *) echo "usage: $0 new <branch>|list|conflicts|remove <branch>"; exit 2;;
esac
