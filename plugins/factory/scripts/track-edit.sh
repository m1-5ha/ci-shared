#!/usr/bin/env bash
# PostToolUse hook: remember every file Claude (or one of its subagents) edits in
# this session, so the Stop gate checks only those files.
# Input: the hook JSON on stdin. Never fails the tool call.
set -uo pipefail

input=$(cat)
session=$(printf '%s' "$input" | jq -r '.session_id // empty' 2>/dev/null)
file=$(printf '%s' "$input" | jq -r '.tool_input.file_path // .tool_input.notebook_path // empty' 2>/dev/null)
[ -z "$session" ] || [ -z "$file" ] && exit 0

case "$file" in
  /*) ;;
  *) file="$(printf '%s' "$input" | jq -r '.cwd // empty')/$file" ;;
esac

state="${TMPDIR:-/tmp}/claude-factory/$session"
mkdir -p "$state" 2>/dev/null || exit 0
printf '%s\n' "$file" >>"$state/files"
exit 0
