---
name: ship
description: Build a change through the factory pipeline sized to it. Classifies the task as S, M or L from its scope and the project's risk paths, then runs the matching steps (S: no spec, one test; M: short OpenSpec spec and one reviewer; L: full spec, test writer, implementers, all reviewers, verify, archive). Use when the user says /ship, or asks to build, add, change or fix something in a project that has .claude/factory/profile.md.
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
| **S** | Either no new behaviour (a fix that restores intended behaviour, copy, style, layout, a refactor, dependency bump, config), at most about 400 changed lines and 10 files; or a small behaviour addition or tweak inside one area (an option, a field, a button, a message, a guard), at most about 150 changed lines and 5 files. |
| **M** | New or changed behaviour inside one area (one screen, one endpoint, one service) beyond the S limits. |
| **L** | Crosses areas or layers, adds a domain, changes a data model or migration, or touches money, auth, privacy, sync or release. |

Most work is S. A spec costs real time and tokens; it pays off only when the behaviour is
new enough that someone will later need to read what was decided.

1. Find the files the change will touch first (grep, LSP, the profile's paths). Size from
   the code, not only from the wording of the request.
2. Apply the profile's "Sizing" table:
   - An **L** floor always applies: a matching path makes the change at least L.
   - An **M** floor applies only to a change that adds or changes behaviour beyond the S
     limits. A fix, copy, style, layout, refactor or small tweak on an M path stays S.
   - Floors also apply over an explicit size given by the user; an explicit size can only
     raise the result.
3. When unsure between S and M, take S (the re-check below catches it). When unsure between
   M and L, take L.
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

1. Implement it yourself. No OpenSpec change, no subagents for writing.
2. A fix gets a regression test that fails without the fix (prove it as in "Re-check"), or a
   `Not pinned: <reason>` line in your report when a test is impossible. A small behaviour
   addition gets one test for its main path. Copy, style and layout need no new test.
3. A refactor over about 150 changed lines, or any S on an M path, gets one
   `factory-code-reviewer` on the change file list.
4. Run the gate yourself before finishing: `.claude/factory/gate.sh <change files>`.
5. If the area has a spec in `openspec/specs/` that lacks the scenario you just fixed, say
   so in the report. Do not open a change for it.
6. If you commit an S that touches a file in `.claude/factory/spec-paths.txt`, add a
   `Spec: none <reason>` line to the commit message so spec-check passes.

### M

M is lean: one short spec, you write the tests and the code, one reviewer.

1. **Spec, through the OpenSpec CLI** (not the `openspec-propose` skill: it is built to stop
   after planning, which this pipeline does not do):
   - `openspec new change <kebab-name>`.
   - Write `proposal` (a few lines: why, what, out of scope), the delta `specs`, and
     `tasks`, using `openspec instructions <artifact> --change <name>` for the template.
     Write `design.md` only when the change adds public names other files will call; then
     it holds just the **Interfaces** section (names and signatures).
   - The delta spec holds only the requirements this change adds or modifies, with
     GIVEN/WHEN/THEN scenarios: the main path plus the edge-case checklist items that
     really apply. Aim for 3 to 10 scenarios. Never restate unchanged requirements.
   - `openspec validate <name> --strict` must pass.
2. **Product questions only.** If a scenario depends on a product decision you cannot
   settle from the code, the profile or the docs, ask the user that one question (one
   message, concrete options) and wait. Otherwise continue.
3. **Tests first, yourself.** Write one test per scenario, run them, see them fail for the
   right reason.
4. **Implement, yourself**, ticking `tasks.md`. Use `factory-test-writer` and
   `factory-implementer` only when the change exceeds about 500 lines or `tasks.md` splits
   into groups with disjoint files that can run in parallel.
5. **Review: one `factory-code-reviewer`**, given the change folder and the change file
   list, and told to also check that every scenario has a real test. Add
   `factory-security-reviewer` only when a changed file matches the security-sensitive
   paths, and `factory-ux-reviewer` only when the change adds a new screen or flow (not
   for a tweak on an existing one). Several reviewers go in one message.
6. **Fix.** For each finding, refute it from the code (one line why) or fix it.
7. **Visual check.** Only if a UX reviewer ran and listed items it could not judge from
   source: one visual check following the user's verification rules, or say it was not done.
8. **Full check.** Run the gate on the change file list and the tests of the touched area.
   Run the profile's full-suite command only when the change touched shared code (models,
   providers, services, helpers used by other areas).
9. **Archive** with `openspec archive <name> -y` once step 8 is green. No separate verify
   step: the reviewer already checked scenarios against tests.

### L

Full pipeline: the M steps, plus all of these:

- **Spec:** all four artifacts, `design.md` with a full Interfaces section. Scenarios may
  go past 10, but still only for requirements this change adds or modifies.
- **Agents:** `factory-test-writer` writes the tests (re-run them yourself and check each
  fails for the reason it claims, and that it touched only test files), then
  `factory-implementer` implements (it may change a test only to fix a bug in it, which it
  must report; reject a test edit that weakens a scenario).
- **Full check:** always the profile's full-suite command.
- **Verify:** run the `openspec-verify-change` skill and fix what it finds before archiving.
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
