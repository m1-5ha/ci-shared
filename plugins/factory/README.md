# factory (Claude Code plugin)

A software factory for Claude Code: every change gets a pipeline sized to it, the project's
own checks decide when it is done, and the specs of what the app does stay current.

## What you get

| Piece | Kind | What it does |
|---|---|---|
| `/ship [S\|M\|L] <task>` | skill | Sizes the change, then runs its pipeline (below) and reports. |
| `/factory-init [refresh]` | skill | Sets a project up: profile, gate, spec paths, OpenSpec, hooks. |
| `/spec-drift [domain]` | skill | One read-only agent per spec domain checks the specs still match the code. |
| `factory-test-writer` | agent | Writes failing tests from the spec scenarios, before the code. |
| `factory-implementer` | agent | Makes the tests pass, ticks `tasks.md`, may not weaken tests. |
| `factory-spec-reviewer` | agent | Every scenario implemented and proven by a test; edge-case checklist covered. |
| `factory-code-reviewer` | agent | Correctness bugs in the diff and its callers. |
| `factory-ux-reviewer` | agent | States, flows, copy, accessibility, consistency (when UI files change). |
| `factory-security-reviewer` | agent | Secrets, auth, input, money, privacy (risk paths, every L). |
| Stop gate | hook | The turn cannot end while the project's `gate.sh` is red on the files edited this session. |
| `spec-check.sh` | script | Fails (or warns) when behaviour files change without an OpenSpec change. |

## Pipelines

| Size | When | Steps |
|---|---|---|
| S | no new behaviour (fix, copy, refactor, deps) | implement, regression test for a fix, gate |
| M | new or changed behaviour in one area | OpenSpec propose (scenarios + edge cases), test writer, implementer, spec + code reviewers (+ UX, + security by path), fix, full suite, verify, archive |
| L | crosses areas, data model, money, auth, privacy, release | M, plus explore first, your approval of the proposal, one implementer per disjoint task group in worktrees, all four reviewers, E2E when the profile asks |

The profile's sizing table lifts a change to at least M or L when it touches a risk path.

## Per project

```
.claude/factory/profile.md      commands, sizing paths, UI and security paths, edge cases, rules
.claude/factory/gate.sh         fast checks on the edited files (Stop hook), under ~2 min
.claude/factory/spec-paths.txt  globs whose behaviour lives in openspec/specs/
.claude/factory/spec-check.sh   copy of scripts/spec-check.sh for git hooks and CI
openspec/                       specs (source of truth), changes, config.yaml
```

A project without `.claude/factory/gate.sh` is untouched: the hooks do nothing there.

## Install

```text
/plugin marketplace add m1-5ha/ci-shared
/plugin install factory@m1-5ha
npm install -g @fission-ai/openspec@latest
```

Then, in a project: `/factory-init`.

Requires `jq` and `git`. Bash 3.2 (macOS) is enough.

## Switches

- `FACTORY_GATE=off`: disable the Stop gate for a session.
- `FACTORY_GATE_MAX_BLOCKS=3`: red attempts in a row before the turn may end anyway (with a warning).
- `Spec: none <reason>` in a commit message: tells spec-check the behaviour did not change.

## CI

`.github/workflows/spec-check.yml` in this repo is a reusable workflow running the
project's `spec-check.sh` on PRs. Caller snippet in its header.
