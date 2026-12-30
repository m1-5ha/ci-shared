# code-maintenance (Claude Code plugin)

A subtractive audit: what can be deleted, merged or made smaller with identical behaviour.
It reports findings and records them. It never edits the code.

## What you get

| Piece | Kind | What it does |
|---|---|---|
| `/code-maintenance:debug-code-maintenance [diff \| <area> \| all]` | skill | Plans a sweep, runs the readers and validators, records and presents the findings. |
| `coverage.mjs` | script | Splits the source between readers and records which files the transcripts prove were read in full. |
| `deadcode.mjs` | script | Lists dead-code candidates in any stack, by counting words. |
| `deadcode.dart` | script | Lists dead-code candidates in a Dart package, from the resolved AST. |
| `ledger.mjs` | script | Remembers findings and verdicts, so a dismissed finding does not come back. |
| `profile.mjs` | script | Detects the stack, and reads the optional project profile. |
| `diff-impact.mjs` | script | Maps uncommitted changes to the symbols they touch and their callers. Needs `sqlite3` and a codegraph index. |
| `progress.mjs` | script | Shows the live progress of a background workflow run. |
| `bughunt-local.mjs` | script | Runs a bug-hunt workflow file in sessions without the Workflow tool. The workflow is not in this plugin: pass it with `--workflow=FILE`. |
| `templates/profile.example.md` | template | A worked project profile. |

With no argument, a run takes up to 8 readers of 9,000 lines each, plus a duplication agent,
a dead-code judge and the validators, all on `opus`. The next run goes on where it stopped.
The audit itself does not use the last three scripts: they serve bug-hunt commands that share
its profile and ledger.

## Per project

```
.claude/audit/profile.md      optional: stack, source roots, constraints, what never to flag
.claude/audit/ledger.json     findings and verdicts
.claude/audit/coverage.json   files read in full, by content hash
.claude/audit/last-run.json   the last run's raw findings
.claude/audit/runs/           archive of every run
```

`last-run.json` and `runs/` are worth a line in the project's `.gitignore`.
Print a starter profile with `node <plugin>/scripts/profile.mjs scaffold`.

To prove what was read, `coverage.mjs record` reads the session transcripts Claude Code keeps
in `~/.claude/projects` on your machine. Another folder: `--transcripts=DIR`.

## Install

```text
/plugin marketplace add m1-5ha/ci-shared
/plugin install code-maintenance@m1-5ha
```

Requires `git` and Node 18 or later. `deadcode.dart` also needs the Dart SDK and a package
that has `analyzer` in its dependencies.

## Tests

```sh
node --test plugins/code-maintenance/scripts/*.test.mjs
```
