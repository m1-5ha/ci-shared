# audit (Claude Code plugin)

Code audits for any stack that remember what you already decided. Two audits, one fixer, one
shared memory per project.

## What you get

| Piece | Kind | What it does |
|---|---|---|
| `/audit:setup` | skill | Writes the project profile: stack, subsystems, invariants. Run it once first. |
| `/audit:bugs [diff \| <area>]` | skill | Finds defects with a reproduction. Needs the profile. |
| `/audit:clean [diff \| <area> \| all]` | skill | Finds what can be deleted, merged or made smaller with identical behaviour. |
| `/audit:fix [new \| latest \| <id>]` | skill | Validates each finding again, fixes the confirmed ones, records every verdict. |
| `/audit:check` | skill | Reviews the uncommitted changes before a commit. |
| `bughunt.js` | workflow | The bug hunt's agents. Started by `/audit:bugs`. |
| `coverage.mjs` | script | Splits the source between readers and records which files the transcripts prove were read in full. |
| `deadcode.mjs` | script | Lists dead-code candidates in any stack, by counting words. |
| `deadcode.dart` | script | Lists dead-code candidates in a Dart package, from the resolved AST. |
| `ledger.mjs` | script | Remembers findings and verdicts, so a dismissed finding does not come back. |
| `profile.mjs` | script | Detects the stack, and reads the project profile. |
| `diff-impact.mjs` | script | Lists what is not on the main branch yet, and with `sqlite3` and a codegraph index, the symbols it touches and their callers. |
| `progress.mjs` | script | Shows the live progress of a background workflow run. |
| `bughunt-local.mjs` | script | Runs the same bug hunt in sessions without the Workflow tool. |
| `templates/profile.example.md` | template | A worked project profile. |

Only `/audit:fix` edits code. Agents run on `opus`: a maintenance sweep takes up to 8 readers
of 9,000 lines each plus validators, and goes on where the last one stopped. A bug hunt takes one
agent per scanner of the profile, 2 discovery agents and one validator per finding.

## Per project

```
.claude/audit/profile.md      stack, subsystems and invariants, source roots, constraints, what never to flag
.claude/audit/ledger.json     findings and verdicts
.claude/audit/coverage.json   files read in full, by content hash
.claude/audit/last-run.json   the last run's raw findings
.claude/audit/runs/           archive of every run
```

`last-run.json`, `validated-run.json` and `runs/` are worth a line in the project's `.gitignore`.

To prove what was read, `coverage.mjs record` reads the session transcripts Claude Code keeps
in `~/.claude/projects` on your machine. Another folder: `--transcripts=DIR`.

## Install

```text
/plugin marketplace add m1-5ha/ci-shared
/plugin install audit@m1-5ha
```

Requires `git` and Node 18 or later. `deadcode.dart` also needs the Dart SDK and a package
that has `analyzer` in its dependencies.

## Changed in 2.1.0

- A dismissal hides the same code only. Another problem of the same kind in the same function comes
  back as `new`, marked `previouslyDismissed`.
- The ledger keeps full paths. Versions before cut `core/src/lib.rs` to `src/lib.rs`, so packages
  could share a verdict. The next `land` or `record` restores the paths; finding IDs stay.
- `diff` covers the whole branch, not only uncommitted edits, and an empty diff stops the run.
- `/audit:fix` proves a bug fix with a test, undoes a fix that breaks something, and no longer
  dismisses a finding it could not locate.

## Renamed in 2.0.0

This plugin was `code-maintenance`. Installs move to `audit` through the marketplace's `renames`
map. Project data is unchanged: ledgers keep their source labels (`debug-code-bugs`,
`debug-code-maintenance`, `debug-code-fix`), so past verdicts still apply.

| Before | Now |
|---|---|
| `/code-maintenance:debug-code-bugs` | `/audit:bugs` |
| `/code-maintenance:debug-code-maintenance` | `/audit:clean` |
| `/code-maintenance:debug-code-fix` | `/audit:fix` |
| `/code-maintenance:debug-code-profile` | `/audit:setup` |
| `/code-maintenance:debug-commit` | `/audit:check` |

## Tests

```sh
node --test plugins/audit/scripts/*.test.mjs
```
