#!/usr/bin/env bash
# Spec check: a change to behaviour-bearing code must come with an OpenSpec change.
#
# Usage: spec-check.sh [--warn] <base-ref> [<head-ref>]
#
# Reads the glob patterns in .claude/factory/spec-paths.txt (one per line, `#`
# comments, shell `case` syntax where `*` also matches `/`). If a file changed
# between base and head matches one of them and nothing under openspec/
# changed, the check fails, unless a commit message in the range carries a
# `Spec: none <reason>` line (refactor, pure fix of specified behaviour, deps).
#
# --warn prints the same message but exits 0 (for a pre-push hook while the
# habit forms). Runs in a git hook, in CI (reusable workflow spec-check.yml) or
# by hand. Needs only git and bash 3.2.
set -uo pipefail

warn=0
[ "${1:-}" = "--warn" ] && { warn=1; shift; }
base=${1:?usage: spec-check.sh [--warn] <base-ref> [<head-ref>]}
head=${2:-HEAD}

cd "$(git rev-parse --show-toplevel)" || exit 1
paths_file=.claude/factory/spec-paths.txt
[ -f "$paths_file" ] || exit 0

patterns=$(sed -e 's/#.*//' -e 's/[[:space:]]*$//' "$paths_file" | sed '/^$/d')
[ -z "$patterns" ] && exit 0

changed=$(git diff --name-only --diff-filter=ACMRD "$base" "$head") || exit 1
printf '%s\n' "$changed" | grep -q '^openspec/' && exit 0
git log --format=%B "$base..$head" | grep -qiE '^spec: *none' && exit 0

hits=""
while IFS= read -r f; do
  [ -z "$f" ] && continue
  while IFS= read -r p; do
    # shellcheck disable=SC2254 # the pattern is meant to glob
    case "$f" in $p) hits+="  $f"$'\n'; break ;; esac
  done <<<"$patterns"
done <<<"$changed"

[ -z "$hits" ] && exit 0

echo "spec-check: these files carry specified behaviour, but no OpenSpec change came with them:"
printf '%s' "$hits" | head -20
echo "  Add or update a change under openspec/changes/ (/openspec-propose), or, when behaviour"
echo "  did not change (refactor, deps, a fix that restores specified behaviour), add a"
echo "  'Spec: none <reason>' line to a commit message."
[ "$warn" = 1 ] && exit 0
exit 1
