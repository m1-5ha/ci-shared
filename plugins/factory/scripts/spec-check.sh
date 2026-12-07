#!/usr/bin/env bash
# factory spec-check v2
# A change to behaviour-bearing code must come with an OpenSpec change.
#
# Usage: spec-check.sh [--warn] <base-ref> [<head-ref>]
#
# Compares head with its merge base against base (so commits that landed on
# the base branch after the fork are not counted). Reads the glob patterns in
# .claude/factory/spec-paths.txt (one per line, `#` comments, shell `case`
# syntax where `*` also matches `/`); with SPEC_PATHS_REF set, reads that file
# as it is at that ref instead (CI passes the base, so a PR cannot loosen its
# own check). If a changed file matches and nothing under openspec/changes/ or
# openspec/specs/ changed, the check fails, unless a commit message in the
# range has a `Spec: none <reason>` line with a reason.
#
# --warn prints the same message but exits 0 (pre-push while the habit forms).
# Needs only git and bash 3.2.
set -uo pipefail

warn=0
[ "${1:-}" = "--warn" ] && { warn=1; shift; }
base=${1:?usage: spec-check.sh [--warn] <base-ref> [<head-ref>]}
head=${2:-HEAD}

cd "$(git rev-parse --show-toplevel)" || exit 1
paths_file=.claude/factory/spec-paths.txt
if [ -n "${SPEC_PATHS_REF:-}" ]; then
  raw=$(git show "$SPEC_PATHS_REF:$paths_file" 2>/dev/null) || exit 0
else
  [ -f "$paths_file" ] || exit 0
  raw=$(cat "$paths_file")
fi
patterns=$(sed -e 's/#.*//' -e 's/[[:space:]]*$//' <<<"$raw" | sed '/^$/d')
[ -z "$patterns" ] && exit 0

mb=$(git merge-base "$base" "$head" 2>&1) || { echo "spec-check: no merge base for $base and $head: $mb"; exit 1; }
changed=$(git diff --name-only --no-renames --diff-filter=ACMRD "$mb" "$head" 2>&1) || { echo "spec-check: git diff failed: $changed"; exit 1; }

grep -qE '^openspec/(changes|specs)/' <<<"$changed" && exit 0
grep -qiE '^spec: *none +[^ ]' <<<"$(git log --format=%B "$mb..$head")" && exit 0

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
printf '%s' "$hits" | sed -n '1,20p'
echo "  Add or update a change under openspec/changes/ (/ship or /openspec-propose), or, when"
echo "  behaviour did not change (refactor, deps, a fix that restores specified behaviour), add a"
echo "  'Spec: none <reason>' line to a commit message."
[ "$warn" = 1 ] && exit 0
exit 1
