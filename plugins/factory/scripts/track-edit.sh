#!/usr/bin/env bash
# PostToolUse hook: remember every file Claude edits in this session (subagent
# edits arrive with the parent's session id), so the Stop gate checks only
# those files. Edits made through Bash (sed -i, formatters, codegen) are not
# seen here; the project gate covers them through analyze and the tests.
# Input: the hook JSON on stdin. Never fails the tool call.
set -uo pipefail

command -v jq >/dev/null 2>&1 || exit 0 # gate.sh reports the missing jq
input=$(cat)
session=$(jq -r '.session_id // empty' <<<"$input" 2>/dev/null)
file=$(jq -r '.tool_input.file_path // .tool_input.notebook_path // empty' <<<"$input" 2>/dev/null)
[ -z "$session" ] || [ -z "$file" ] && exit 0

case "$file" in
  /*) ;;
  *) file="$(jq -r '.cwd // empty' <<<"$input")/$file" ;;
esac

state="${TMPDIR:-/tmp}/claude-factory/$session"
mkdir -p "$state" 2>/dev/null || exit 0
printf '%s\n' "$file" >>"$state/files"
exit 0
