#!/usr/bin/env bash
# Trust a repo's factory gate: record the sha256 of its .claude/factory/gate.sh
# so the Stop hook may run it. Read the gate before trusting it. Any later edit
# to the gate changes the hash and needs a new trust.
#
# Usage: trust-gate.sh [repo-dir]   (default: the current repo)
set -euo pipefail

repo=$(git -C "${1:-.}" rev-parse --show-toplevel)
gate="$repo/.claude/factory/gate.sh"
[ -f "$gate" ] || { echo "no gate at $gate" >&2; exit 1; }

trust=${FACTORY_TRUST_FILE:-$HOME/.claude/factory/trusted-gates}
mkdir -p "$(dirname "$trust")"
hash=$(shasum -a 256 "$gate" | cut -d' ' -f1)
if grep -qx "$hash" "$trust" 2>/dev/null; then
  echo "already trusted: $gate ($hash)"
else
  echo "$hash" >>"$trust"
  echo "trusted: $gate ($hash)"
fi
