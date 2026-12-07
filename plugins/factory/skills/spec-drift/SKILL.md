---
name: spec-drift
description: Audit whether openspec/specs/ still matches the code. One read-only agent per spec domain checks every scenario against the current implementation and tests, and reports mismatches. Use when the user says /spec-drift, asks if the specs are up to date, or as a weekly scheduled task.
argument-hint: "[domain ...]"
---

# /spec-drift: are the specs still true?

Specs only change through archived OpenSpec changes. Anything edited outside that flow
makes them drift. This audit finds the drift; it never edits specs or code.

## Steps

1. List the domains: `openspec list --specs --json` (or the folders in `openspec/specs/`).
   Limit to the domains given as arguments, if any.
2. Find what changed since the last audit: read `.claude/factory/drift-last` (a commit SHA) if it
   exists, and list the commits since then that touched files matching
   `.claude/factory/spec-paths.txt` without touching `openspec/`. Those are the prime
   suspects; pass them to the agents.
3. Start one agent per domain, in parallel, `model: "sonnet"`, read-only tools
   (`Read, Grep, Glob, Bash` with read-only commands). Cap at 6 per message. Brief each
   with: the spec file path, the suspect commits for its area, and this task:
   > For each requirement and scenario in the spec, find the code that implements it and
   > the test that proves it. Classify each scenario: `holds` (code and test agree with the
   > spec), `untested` (code agrees, no test), `drifted` (code now behaves differently:
   > quote the code and say how), `gone` (feature removed). Also list behaviour you saw in
   > the area that no scenario describes. Report a table, no prose.
4. Merge the reports into one table per domain, `drifted` and `gone` first.
5. For each drifted scenario, say which side is probably right (spec or code), based on
   the commit message and the product docs. Do not decide for the user when it is a
   product question.
6. Write the current HEAD SHA to `.claude/factory/drift-last` (outside `openspec/`, so it
   never counts as a spec change).

## Report

Counts per domain (holds / untested / drifted / gone / undocumented behaviour), then the
drifted list with file:line and a suggested action: an OpenSpec change to update the spec,
or a fix to restore the code. Do not open changes or edit code unless the user asks.

## As a schedule

Suggest a weekly scheduled task that runs `/spec-drift` in the project and only reports
when something drifted.
