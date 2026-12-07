#!/usr/bin/env bash
# Factory gate for this project, run by the factory plugin's Stop hook.
#
# Arguments: the files edited in this Claude session, relative to the repo root
# (they exist on disk). Exit non-zero to keep Claude working until it is fixed;
# print what failed. Keep it under about 2 minutes: it runs at the end of every
# turn that edited files. Full suites belong in /ship's M and L steps or in CI.
#
# /factory-init fills the sections below for the project's stack and deletes
# the ones that do not apply.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)" || exit 1

files=("$@")
# shellcheck disable=SC2329 # used by the stack sections once uncommented
pick() { printf '%s\n' ${files[@]+"${files[@]}"} | grep -E "$1" || true; }
fail=0

# --- Example: TypeScript / JavaScript --------------------------------------
# ts=$(pick '\.(ts|tsx|js|jsx|vue)$')
# if [ -n "$ts" ]; then
#   npx prettier --write $ts >/dev/null
#   npx tsc --noEmit -p . || fail=1
#   npx vitest related --run $ts || fail=1
# fi

# --- Example: PHP / Laravel ------------------------------------------------
# php=$(pick '\.php$')
# if [ -n "$php" ]; then
#   vendor/bin/pint $php >/dev/null
#   vendor/bin/phpstan analyse --no-progress $php || fail=1
#   php artisan test --parallel || fail=1
# fi

# --- Example: Python -------------------------------------------------------
# py=$(pick '\.py$')
# if [ -n "$py" ]; then
#   ruff format $py && ruff check $py || fail=1
#   pytest -q || fail=1
# fi

exit $fail
