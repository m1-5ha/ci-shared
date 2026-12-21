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
| Stop gate | hook | The turn cannot end while the project's `gate.sh` is red on the files edited this session (up to 3 stops, then a warning). Runs only gates you trusted. |
| Prompt reminder | hook | In a factory project, reminds Claude on each prompt that code changes go through `/ship`. |
| `trust-gate.sh` | script | Records a gate's sha256 in `~/.claude/factory/trusted-gates`. A cloned or edited gate never runs unasked. |
| `spec-check.sh` | script | Fails (or warns) when behaviour files change without an OpenSpec change (`openspec/changes/` or `openspec/specs/`). |

## Pipelines

| Size | When | Steps |
|---|---|---|
| S | no new behaviour (fix, copy, style, refactor, deps) up to ~400 lines / 10 files, or a small behaviour tweak in one area up to ~150 lines / 5 files | implement, one test (regression test for a fix), code reviewer only on an M path or a big refactor, gate |
| M | new or changed behaviour in one area beyond S | short OpenSpec change (proposal, delta spec with 3 to 10 scenarios, tasks; design only for new interfaces), lead writes tests then code, one code reviewer (+ security by path, + UX for a new screen), gate + area tests, CLI archive |
| L | crosses areas, data model, money, auth, privacy, release | full spec, explore first, your approval, test writer, parallel implementers, all four reviewers, re-review, full suite, E2E when the profile asks, verify, archive |

The profile's sizing table: an L path always lifts to L. An M path lifts only behaviour changes beyond S; fixes, copy and tweaks there stay S.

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

## What is enforced, and what is not

- **Enforced:** the gate on files edited through Claude's edit tools (Stop hook), and the
  spec check in CI when the caller workflow is not in warn mode.
- **Model-followed, not enforced:** the `/ship` pipeline itself (sizing, tests first,
  reviewers). The prompt reminder and the project's CLAUDE.md push it; nothing blocks a
  change that skipped it, beyond the gate and the spec check.
- **Not seen by the gate:** files changed through Bash (`sed -i`, formatters, codegen) and
  edits outside Claude. The project gate's analyze and tests cover most of that.

## Switches

- `FACTORY_GATE=off`: disable the Stop gate for a session.
- `FACTORY_GATE_MAX_BLOCKS=3`: red attempts in a row before the turn may end anyway (with a warning).
- `Spec: none <reason>` in a commit message: tells spec-check the behaviour did not change.

## CI

`.github/workflows/spec-check.yml` in this repo is a reusable workflow running the
project's `spec-check.sh` on PRs. Caller snippet in its header.
