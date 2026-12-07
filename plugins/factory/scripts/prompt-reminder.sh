#!/usr/bin/env bash
# UserPromptSubmit hook: in a project set up for the factory, remind Claude on
# every prompt that code changes go through /ship. Prints nothing elsewhere.
set -uo pipefail

command -v jq >/dev/null 2>&1 || exit 0
input=$(cat)
cwd=$(jq -r '.cwd // empty' <<<"$input" 2>/dev/null)
root=$(git -C "${cwd:-.}" rev-parse --show-toplevel 2>/dev/null) || exit 0
[ -f "$root/.claude/factory/profile.md" ] || exit 0

echo "This project uses the factory (.claude/factory/profile.md). If this prompt asks for a code change (build, add, change, fix, refactor), run it through the ship skill (factory:ship). Questions, research and docs-only edits do not need it."
exit 0
