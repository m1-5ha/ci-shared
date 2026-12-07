---
name: ship
description: Build a change through the factory pipeline sized to it. Classifies the task as S, M or L from its scope and the project's risk paths, then runs the matching steps (OpenSpec spec with edge cases, test writer, implementer, specialist reviewers, verify, archive). Use when the user says /ship, or asks to build, add, change or fix something in a project that has .claude/factory/profile.md.
argument-hint: "[S|M|L] <what to build or fix>"
---

# /ship: one change through the factory

You are the lead. You size the change, run the steps for that size, and report. Subagents
write tests, implement and review; you keep the spec, the decisions and the final word.

A `/ship` request authorizes the whole pipeline for its size, from spec to archive. It is
not a planning-only request. The only planned stops are the L approval and a real product
question (step 2.M.2).

## 0. Load the project and set the baseline

1. Read `.claude/factory/profile.md`. If it is missing, say so in one line, suggest
   `/factory-init`, and use the project's `CLAUDE.md` / `AGENTS.md` for commands instead.
2. Read the project's `CLAUDE.md` / `AGENTS.md` sections for the area you will touch.
3. **Baseline.** Record `git rev-parse HEAD` and `git status --porcelain`. Files already
   dirty now belong to someone else (another session, the user): never stage, revert or
   review them unless you edit them too. Through the pipeline, keep the **change file list**:
   every file you or a subagent creates, edits or deletes. Reviewers get that list, not a
   bare `git diff`.
4. OpenSpec is available when `openspec/` exists and `openspec --version` runs. Without it,
   M and L write the same artifacts by hand under `specs/changes/<yyyy-mm-dd>-<slug>/`
   (`proposal.md`, `specs/<domain>/spec.md`, `design.md`, `tasks.md`) and skip validate,
   verify and archive (say so in the report).

## 1. Size it

| Size | What it is |
|---|---|
| **S** | No new behaviour: a fix that restores intended behaviour, copy, style, a small refactor, dependency bump, config. At most about 150 changed lines and 5 files. |
| **M** | New or changed behaviour inside one area (one screen, one endpoint, one service), or an S that exceeds the S limits. |
| **L** | Crosses areas or layers, adds a domain, changes a data model or migration, or touches money, auth, privacy, sync or release. |

1. Find the files the change will touch first (grep, LSP, the profile's paths). Size from
   the code, not only from the wording of the request.
2. Apply the profile's "Sizing" table: a matching path lifts the size to at least its
   minimum. This lift also applies over an explicit size given by the user; an explicit
   size can only raise the result.
3. When unsure between two sizes, take the bigger one.
4. Say it in one line with the reason, e.g. `Size: L (touches lib/src/purchases/, a risk
   path)`. Do not ask the user to confirm it.

**Re-check after implementing.** Compare the change file list and `git diff --stat` on those
files against the sizing rules. If the size went up, say `Size raised: S -> M (reason)` and
run the missing steps before you finish. Tests written after the code must be proven: revert
the fix hunk (`git stash push -- <file>` or an edit), run the test, see it fail, restore. Never
lower a size after the fact.

## 2. Pipelines

Agents ship with this plugin. Installed as a plugin they are listed as
`factory:factory-test-writer` and so on; use the name the Agent tool lists. Every subagent
gets an explicit `model`: `sonnet` for test writer, implementer and reviewers, `haiku` for
pure fact-finding, never `fable`. Brief every subagent with: the change folder path, the
change file list so far, the profile path, and the exact test command for the files.

### S

1. Implement it yourself.
2. A fix gets a regression test that fails without the fix (prove it as in "Re-check"), or a
   `Not pinned: <reason>` line in your report when a test is impossible.
3. A refactor over about 50 changed lines gets `factory-code-reviewer` on the change file list.
4. Run the gate yourself before finishing: `.claude/factory/gate.sh <change files>`.
5. If the area has a spec in `openspec/specs/` that lacks the scenario you just fixed, say
   so in the report. Do not open a change for it.

### M

1. **Spec, through the OpenSpec CLI** (not the `openspec-propose` skill: it is built to stop
   after planning, which this pipeline does not do):
   - `openspec new change <kebab-name>`.
   - For each artifact in order (`proposal`, `specs`, `design`, `tasks`): run
     `openspec instructions <artifact> --change <name>`, follow its template, rules and
     project context, and write the file it names.
   - The delta spec lists every requirement with GIVEN/WHEN/THEN scenarios. Walk the
     profile's edge-case checklist: each item gets a scenario or is dropped because it does
     not apply.
   - `design.md` has an **Interfaces** section: the public names and signatures (classes,
     providers, functions, endpoints, widget keys) the tests will call. Tests and
     implementation both bind to it.
   - `openspec validate <name> --strict` must pass.
2. **Product questions only.** If a scenario depends on a product decision you cannot
   settle from the code, the profile or the docs, ask the user that one question (one
   message, concrete options) and wait. Otherwise continue.
3. **Tests first.** Start `factory-test-writer`. Then re-run the new tests yourself and
   check each fails for the reason the agent claims. Check it touched only test files.
4. **Implement.** Start `factory-implementer` with the change folder, the test files and
   the test command. It ticks `tasks.md` and may change a test only to fix a bug in the
   test, which it must report. Read those reports; reject a test edit that weakens a scenario.
5. **Review, in parallel** (one message, several Agent calls), each given the change
   folder and the change file list:
   - `factory-spec-reviewer`: always.
   - `factory-code-reviewer`: always.
   - `factory-ux-reviewer`: when a changed file matches the profile's UI paths.
   - `factory-security-reviewer`: when a changed file matches the security-sensitive paths.
6. **Fix.** For each finding, refute it from the code (one line why) or fix it, yourself or
   by resuming the implementer.
7. **Visual check.** If the UX reviewer lists items it could not judge from source, do one
   visual check (a golden or widget screenshot test, a simulator run, or one browser pass,
   following the user's verification rules), or say plainly that it was not done.
8. **Full check.** Run the gate on the change file list and the profile's full-suite
   command. Both must be green.
9. **Verify and archive.** Run the `openspec-verify-change` skill, fix what it finds, then
   the `openspec-archive-change` skill. Archive only after step 8 is green.

### L

Same as M, with these changes:

- **Before the spec:** map the affected code and the options yourself (the
  `openspec-explore` skill is fine for reading, but it does not write code either). Settle
  open product questions with the user first (the `grilling` skill fits a fuzzy request).
- **Approval:** after the artifacts validate, stop and show the user the proposal summary,
  the scenario list, the Interfaces section and the design choices. Continue only after they
  approve or adjust. This is the one planned stop.
- **Implementers:** all in the same working tree. When `tasks.md` has groups that touch
  disjoint files (e.g. data layer and UI), start one `factory-implementer` per group in the
  same message, each told exactly which files it owns. Groups that share a file run one
  after the other. No worktrees: they would not see the uncommitted tests and spec.
- **Reviewers:** all four, whatever the paths. After the fixes, one more
  `factory-code-reviewer` pass on the files the fixes touched.
- **Full check:** also run the profile's E2E / smoke command when the profile says the
  touched paths need it. If it cannot run here (no device, no simulator), say so.

## 3. Report

Short, plain, with numbers:

- Size and why (and any raise).
- Spec: change name, requirements added / modified / removed, scenario count, archived or not.
- Tests: files and test count added, red before (proven how), green after.
- Reviews: findings per reviewer, fixed / refuted / left (with the reason for anything left).
- Checks run and their result. Name every check that did not run (visual, device, smoke, E2E).

## Rules

- The gate and the tests decide "done", not your reading of the code.
- Never weaken, skip or delete a test to get green. A wrong test is fixed and reported.
- Do not commit or push unless the user asked for it. When asked, stage only the change
  file list, never the baseline's dirty files.
