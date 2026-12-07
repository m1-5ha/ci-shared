#!/usr/bin/env bash
# Stop hook: the turn may not end while the project's gate is red.
#
# For every git repo that holds a file edited in this session (track-edit.sh
# records them), runs that repo's .claude/factory/gate.sh with the edited
# files as arguments (paths relative to the repo root), plus
# `openspec validate --all --strict` when a file under openspec/ changed.
#
# - Repos without .claude/factory/gate.sh are skipped: the plugin is a no-op
#   in projects that were never set up with /factory-init.
# - Red: exit 2, the gate output goes back to Claude, which must fix it.
# - Still red after MAX_BLOCKS attempts in a row: the turn may end, with a
#   warning to the user, so a broken gate can never trap a session.
# - Green: the edit list is cleared, so the next turn starts clean.
# - FACTORY_GATE=off in the environment disables it.
set -uo pipefail

MAX_BLOCKS=${FACTORY_GATE_MAX_BLOCKS:-3}

input=$(cat)
[ "${FACTORY_GATE:-on}" = "off" ] && exit 0
session=$(printf '%s' "$input" | jq -r '.session_id // empty' 2>/dev/null)
[ -z "$session" ] && exit 0
state="${TMPDIR:-/tmp}/claude-factory/$session"
[ -s "$state/files" ] || exit 0

# "root<TAB>relative path" for every edited file that still exists in a git repo.
pairs=$(
  sort -u "$state/files" | while IFS= read -r f; do
    [ -e "$f" ] || continue
    root=$(git -C "$(dirname "$f")" rev-parse --show-toplevel 2>/dev/null) || continue
    printf '%s\t%s\n' "$root" "${f#"$root"/}"
  done
)
[ -z "$pairs" ] && { rm -f "$state/files" "$state/blocks"; exit 0; }

failed=""
report=""
roots=$(printf '%s\n' "$pairs" | cut -f1 | sort -u)
while IFS= read -r root; do
  [ -z "$root" ] && continue
  files=()
  while IFS= read -r rel; do files+=("$rel"); done < <(printf '%s\n' "$pairs" | awk -F'\t' -v r="$root" '$1 == r { print $2 }')

  log="$state/gate-$(printf '%s' "$root" | cksum | cut -d' ' -f1).log"
  : >"$log"
  ok=1

  if [ -x "$root/.claude/factory/gate.sh" ]; then
    (cd "$root" && FACTORY_SESSION="$session" ./.claude/factory/gate.sh "${files[@]}") >>"$log" 2>&1 || ok=0
  elif [ -f "$root/.claude/factory/gate.sh" ]; then
    echo "factory: $root/.claude/factory/gate.sh is not executable (chmod +x it)" >>"$log"
    ok=0
  else
    continue # project not set up for the factory
  fi

  if printf '%s\n' "${files[@]}" | grep -q '^openspec/' && command -v openspec >/dev/null 2>&1; then
    echo "--- openspec validate --all --strict" >>"$log"
    (cd "$root" && OPENSPEC_TELEMETRY=0 openspec validate --all --strict --no-interactive) >>"$log" 2>&1 || ok=0
  fi

  if [ "$ok" = 0 ]; then
    failed+="$root"$'\n'
    report+="=== $root (full log: $log)"$'\n'"$(tail -n 80 "$log")"$'\n'
  fi
done <<<"$roots"

if [ -z "$failed" ]; then
  rm -f "$state/files" "$state/blocks"
  exit 0
fi

blocks=$(($(cat "$state/blocks" 2>/dev/null || echo 0) + 1))
if [ "$blocks" -ge "$MAX_BLOCKS" ]; then
  echo 0 >"$state/blocks"
  msg="Factory gate still red after $MAX_BLOCKS attempts, turn allowed to end. Repos: $(printf '%s' "$failed" | tr '\n' ' ')"
  jq -n --arg m "$msg" '{systemMessage: $m}'
  exit 0
fi
echo "$blocks" >"$state/blocks"

{
  echo "Factory gate is red (attempt $blocks of $MAX_BLOCKS). Fix the failures below before you finish."
  echo "Do not weaken or skip a test to get green; if a test is wrong, say why in your reply."
  echo
  printf '%s' "$report"
} >&2
exit 2
