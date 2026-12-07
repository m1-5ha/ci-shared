#!/usr/bin/env bash
# Stop hook: the turn may not end while the project's gate is red.
#
# For every git repo that holds a file edited in this session (track-edit.sh
# records them, deleted files included), runs that repo's
# .claude/factory/gate.sh with the edited paths as arguments (relative to the
# repo root), plus `openspec validate --all --strict` when a file under
# openspec/ changed.
#
# - A repo without .claude/factory/gate.sh is skipped: the plugin is a no-op in
#   projects that were never set up with /factory-init.
# - Trust: a repo's gate runs only if its sha256 is listed in
#   ~/.claude/factory/trusted-gates (written by trust-gate.sh, which
#   /factory-init runs). A cloned repo or a changed gate is never run unasked.
# - Red: exit 2, the gate output goes back to Claude, which must fix it.
#   After MAX_BLOCKS red stops in a row the turn may end, with a warning, so a
#   broken gate can never trap a session.
# - Green: the edit list is cleared, so the next turn starts clean.
# - FACTORY_GATE=off in the environment disables it.
set -uo pipefail

MAX_BLOCKS=${FACTORY_GATE_MAX_BLOCKS:-3}
TRUST_FILE=${FACTORY_TRUST_FILE:-$HOME/.claude/factory/trusted-gates}
SELF_DIR=$(cd "$(dirname "$0")" && pwd)

warn() { printf '{"systemMessage": %s}\n' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g; s/^/"/; s/$/"/')"; }

input=$(cat)
[ "${FACTORY_GATE:-on}" = "off" ] && exit 0
if ! command -v jq >/dev/null 2>&1; then
  warn "Factory gate cannot run: jq is not installed (brew install jq)."
  exit 0
fi
session=$(jq -r '.session_id // empty' <<<"$input" 2>/dev/null)
[ -z "$session" ] && exit 0
state="${TMPDIR:-/tmp}/claude-factory/$session"
[ -s "$state/files" ] || exit 0

sha() { shasum -a 256 "$1" 2>/dev/null | cut -d' ' -f1; }

# "root<TAB>relative path" for every edited path inside a git repo. A deleted
# file is kept (its importers may now be broken); its nearest existing parent
# directory locates the repo. Paths are resolved physically (/tmp vs
# /private/tmp) so they match `git rev-parse --show-toplevel`.
pairs=$(
  sort -u "$state/files" | while IFS= read -r f; do
    d=$(dirname "$f")
    while [ ! -d "$d" ] && [ "$d" != "/" ]; do d=$(dirname "$d"); done
    phys=$(cd "$d" 2>/dev/null && pwd -P) || continue
    root=$(git -C "$phys" rev-parse --show-toplevel 2>/dev/null) || continue
    abs="$phys${f#"$d"}" # $d is an ancestor of $f, so this is "/rest/of/path"
    case "$abs" in "$root"/*) printf '%s\t%s\n' "$root" "${abs#"$root"/}" ;; esac
  done
)
[ -z "$pairs" ] && { rm -f "$state/files" "$state/blocks"; exit 0; }

failed=""
report=""
notes=""
roots=$(cut -f1 <<<"$pairs" | sort -u)
while IFS= read -r root; do
  [ -z "$root" ] && continue
  gate="$root/.claude/factory/gate.sh"
  [ -f "$gate" ] || continue # project not set up for the factory

  hash=$(sha "$gate")
  if ! grep -qx "$hash" "$TRUST_FILE" 2>/dev/null; then
    marker="$state/untrusted-$hash"
    if [ ! -f "$marker" ]; then
      : >"$marker"
      notes+="Factory gate in $root is not trusted yet (new repo or the gate changed). Read it, then run: $SELF_DIR/trust-gate.sh $root  (or /factory-init). "
    fi
    continue
  fi

  files=()
  while IFS= read -r rel; do files+=("$rel"); done < <(awk -F'\t' -v r="$root" '$1 == r { print $2 }' <<<"$pairs")

  log="$state/gate-$(printf '%s' "$root" | cksum | cut -d' ' -f1).log"
  : >"$log"
  ok=1
  if [ ! -x "$gate" ]; then
    echo "factory: $gate is not executable (chmod +x it)" >>"$log"
    ok=0
  else
    (cd "$root" && FACTORY_SESSION="$session" FACTORY_STATE="$state" ./.claude/factory/gate.sh "${files[@]}") </dev/null >>"$log" 2>&1 || ok=0
  fi

  if grep -q '^openspec/' <<<"$(printf '%s\n' "${files[@]}")" && command -v openspec >/dev/null 2>&1; then
    echo "--- openspec validate --all --strict" >>"$log"
    (cd "$root" && OPENSPEC_TELEMETRY=0 openspec validate --all --strict --no-interactive) </dev/null >>"$log" 2>&1 || ok=0
  fi

  if [ "$ok" = 0 ]; then
    failed+="$root"$'\n'
    report+="=== $root (full log: $log)"$'\n'"$(tail -n 80 "$log")"$'\n'
  fi
done <<<"$roots"

if [ -z "$failed" ]; then
  # Keep the edit list while a gate is untrusted, so the edits are checked once
  # the user trusts it.
  if [ -n "$notes" ]; then warn "$notes"; else rm -f "$state/files" "$state/blocks"; fi
  exit 0
fi

blocks=$(($(cat "$state/blocks" 2>/dev/null || echo 0) + 1))
if [ "$blocks" -gt "$MAX_BLOCKS" ]; then
  echo 0 >"$state/blocks"
  warn "Factory gate still red after $MAX_BLOCKS fix attempts; turn allowed to end. Repos: $(tr '\n' ' ' <<<"$failed") $notes"
  exit 0
fi
echo "$blocks" >"$state/blocks"

{
  echo "Factory gate is red (stop $blocks of $MAX_BLOCKS). Fix the failures below before you finish."
  echo "Do not weaken or skip a test to get green; if a test is wrong, say why in your reply."
  [ -n "$notes" ] && echo "$notes"
  echo
  printf '%s' "$report"
} >&2
exit 2
