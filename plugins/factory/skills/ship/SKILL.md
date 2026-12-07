---
name: ship
description: Build a change through the factory pipeline sized to it. Classifies the task as S, M or L from its scope and the project's risk paths, then runs the matching steps (OpenSpec spec with edge cases, test writer, implementer, specialist reviewers, verify, archive). Use when the user says /ship, or asks to build, add, change or fix something in a project that has .claude/factory/profile.md.
argument-hint: "[S|M|L] <what to build or fix>"
---

# /ship: one change through the factory

You are the lead. You size the change, run the steps for that size, and report. Subagents do
the test writing, implementing and reviewing; you keep the spec, the decisions and the
final word.

## 0. Load the project

1. Read `.claude/factory/profile.md`. If it is missing, say so in one line, suggest
   `/factory-init`, and continue with the defaults in this file.
2. Note whether `openspec/` exists and whether `openspec` is on the PATH. Without both, M
   and L write the spec to `specs/<yyyy-mm-dd>-<slug>.md` instead (same content:
   requirements, GIVEN/WHEN/THEN scenarios, tasks).
3. Read the project's `CLAUDE.md` / `AGENTS.md` sections for the area you will touch.

## 1. Size it

An explicit `S`, `M` or `L` as the first argument wins. Otherwise:

| Size | What it is |
|---|---|
| **S** | No new behaviour: a fix that restores intended behaviour, copy, style, refactor, dependency bump, config. |
| **M** | New or changed behaviour inside one area (one screen, one endpoint, one service). |
| **L** | Crosses areas or layers, adds a domain, changes a data model or migration, or touches money, auth, privacy, sync or release. |

Then apply the profile's "Sizing" table: a path listed there lifts the size to at least its
minimum. When unsure between two sizes, take the bigger one.

Say the size in one line with the reason, e.g. `Size: L (touches lib/src/purchases/, a
risk path)`. Do not ask the user to confirm the size.

Size from the code, not only the request: before deciding, find the files the change will
touch (grep, LSP, the profile's paths). A request that sounds small can land on a risk path.

**Re-check after implementing.** Look at the actual diff (`git diff --stat` plus the paths).
If it touches a path that lifts the size, or adds behaviour an S was not supposed to add,
say `Size raised: S -> M (reason)` and run the missing steps of the bigger pipeline before
you finish (spec, tests from scenarios, reviewers). Never lower a size after the fact.

## 2. Run the pipeline

Agents: the factory agents come with this plugin. Installed as a plugin they are listed as
`factory:factory-test-writer` and so on; use whichever name the Agent tool lists.

Models: every subagent you start gets an explicit `model`: `sonnet` for the test writer,
implementer and reviewers, `haiku` for pure fact-finding. Never `fable`.

### S

1. Implement it yourself.
2. A fix gets a regression test that fails without the fix (or a `Not pinned: <reason>`
   line in your report when a test is impossible).
3. The Stop gate runs the project checks on the edited files when you finish. Run them
   yourself first so the gate is a formality.
4. If the area has a spec in `openspec/specs/` and it lacks the scenario you just fixed,
   say so in the report. Do not open a change for it.

### M

1. **Spec.** Run the `openspec-propose` skill (or write the fallback spec). The delta spec
   must list every requirement with GIVEN/WHEN/THEN scenarios, and run through the
   profile's edge-case checklist: each item either gets a scenario or is dropped because
   it does not apply. Keep `design.md` short.
2. **Open questions.** If a scenario depends on a product decision you cannot settle from
   the code, the profile or the docs, ask the user that one question (one message,
   concrete options). Otherwise continue without waiting.
3. **Tests first.** Start the `factory-test-writer` agent with the change folder path. It
   writes one or more tests per scenario and confirms they fail for the right reason.
4. **Implement.** Start the `factory-implementer` agent with the change folder path and
   the list of test files. It makes them pass, ticks `tasks.md`, and may not change a test
   except to fix a bug in the test, which it must report.
5. **Review, in parallel** (one message, several Agent calls), each given the change
   folder and the diff range:
   - `factory-spec-reviewer`: always.
   - `factory-code-reviewer`: always.
   - `factory-ux-reviewer`: when a changed file matches the profile's UI paths.
   - `factory-security-reviewer`: when a changed file matches the profile's
     security-sensitive paths.
6. **Fix.** Read each finding, discard the ones you can refute from the code (say why in
   one line), and fix the rest yourself, or resume the implementer for larger ones.
7. **Full check.** Run the profile's full-suite command. Run `openspec-verify-change`.
8. **Archive.** Run `openspec-archive-change` (CLI: `openspec archive <name> --yes`).

### L

Same as M, with these changes:

- **Before the spec:** run the `openspec-explore` skill to map the affected code and the
  options. Settle open product questions with the user before proposing (the `grilling`
  skill, if installed, is the right tool for a fuzzy request).
- **Approval:** after `openspec-propose`, stop and show the user the proposal summary,
  the scenario list and the design choices. Continue only after they approve or adjust.
- **Parallel implementation:** when `tasks.md` has groups that touch disjoint paths (for
  example backend and app, or data layer and UI), start one `factory-implementer` per
  group in the same message, each with `isolation: "worktree"`, then merge the worktrees
  into the main branch of work yourself. Never put two implementers on the same files.
- **Reviewers:** all four, whatever the paths.
- **Full check:** also run the profile's E2E / smoke command when the profile says the
  touched paths need it. If it cannot run here (no device, no simulator), say so.

## 3. Report

Short, plain, with numbers:

- Size and why.
- Spec: change name, requirements added / modified / removed, scenario count. Archived or not.
- Tests: files and test count added, red before, green after.
- Reviews: findings per reviewer, fixed / refuted / left (with the reason for anything left).
- Checks run and their result. Name every check that did not run (device, smoke, E2E).

## Rules

- The gate and the tests decide "done", not your reading of the code.
- Never weaken, skip or delete a test to get green. A wrong test is fixed and reported.
- Do not commit or push unless the user asked for it.
- When the user's request is bigger than they think (an "S" that changes behaviour, an
  "M" that touches a risk path), size it honestly and say why in the size line.
