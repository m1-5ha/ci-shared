---
name: check
description: Review the uncommitted changes (staged, unstaged, new files) for regressions, broken implementation and code smells. Use before a commit, or when the user asks to check or review their current changes. One agent, no fixes. For a whole branch or a repo use audit:bugs.
allowed-tools: Bash, Read, Grep, Glob
---

Review **only the uncommitted changes** in this repository (staged + unstaged + untracked) for regressions, broken implementation, and code smells introduced by these specific changes. This is a pre-commit gate, not a whole-codebase audit. **Specificity over sensitivity**: report only what you are certain about.

## Phase 0: Learn the Project's Rules

Before judging anything, load the conventions this repo actually holds itself to:

1. Read `CLAUDE.md` / `AGENTS.md` (root and nested) if present: language and platform floors, architectural invariants, generated files that must never be hand-edited, forbidden patterns.
2. Note the stack from the changed files themselves (language, framework, test runner, lint config).
3. If `.claude/audit/profile.md` exists, read its `# Constraints` and `# Never flag`: what is listed there as intended is not a finding.
4. A "violation" is only a violation against **this** project's stated rules or its surrounding code, never against your own stylistic preferences.

## Phase 1: Gather the Changes

1. Run `git status -uall` to see what changed (modified, staged, untracked, every file of a new folder).
2. Run `git diff --cached` (staged) and `git diff` (unstaged) to see the actual edits. A file in both has two versions: the commit takes the staged one (`git show :<path>`). Judge that one, and report a problem that only the unstaged edit repairs.
3. For untracked files, read them in full.
4. Run `git log --oneline -5` for recent context on the work in progress.

Build a mental map: which files changed, and what is the apparent intent of the change?

## Phase 2: Read Changes in Context

A diff alone hides regressions. For each meaningful change:

1. **Open the full file**, not just the diff hunk. Understand the function/class/module the edit lives in.
2. **Trace callers**: who calls the changed function? Did the change break their assumptions (signature, nullability, return value, thrown errors, side effects, ordering)?
3. **Trace callees**: do the functions this code now calls behave as assumed?
4. **Check what was removed**: deleted lines are the most common source of regressions. Did the change drop a guard, an await, a cleanup/teardown call, a null check, a lock, or an early return that was load-bearing?

## Phase 3: Regression & Smell Hunting

Focus the search on the changed lines and their immediate blast radius.

### Regressions (HIGH priority)
| Pattern | What to check | Risk |
|---------|---------------|------|
| Unawaited async | async call turned into fire-and-forget, promise/future dropped | ⚡ Race condition |
| Removed cleanup | dispose/close/cancel/unsubscribe/free deleted or moved | 💾 Resource leak |
| Changed signature | callers, overrides, or implementers not updated to match | 💥 Crash / wrong behavior |
| Nullability change | now returns/accepts null-ish where the caller assumes present | 💥 Null crash |
| Reordered logic | state mutation moved before/after a dependent read | 🔄 State inconsistency |
| Removed guard | early return, validity check, or `if` condition deleted | 🐛 User-visible bug |
| Broadened scope | unbounded collection/buffer/retry growth introduced | 💾 Resource exhaustion |
| Inverted condition | `!`, `&&`/`\|\|`, `>`/`<` flipped by the edit | 🐛 Logic error |
| Error path widened | new failure mode reaching a caller that cannot handle it | 💥 Crash |
| Behaviour change without a test | a fix or feature changes production code and no test changes with it. If the repo has a rule about tests for fixes (for example a "Pinned by" / "Not pinned" line), check the diff against it | 🐛 Unpinned regression |

### Bad implementation (HIGH/MEDIUM)
- Error paths left unhandled in the new code
- Mutations that can interleave with concurrent/async work without protection
- Violations of an invariant the project's own docs or surrounding code establish
- APIs or dependencies newer than the project's declared platform/runtime floor
- Hand-edits to generated or derived files instead of their source of truth
- Secrets, tokens, or absolute local paths introduced into tracked files
- New public surface (exported API, config key, schema field) added without its consumers updated

### Code smells (MEDIUM, report briefly)
- Duplicated logic that already exists elsewhere in the repo
- Dead code left behind by the change (now-unused variables, imports, functions)
- Magic numbers/strings that should be named constants
- Overly broad catch/except swallowing errors silently
- Leftover debug output, commented-out code, or TODOs added by the change

## What to Report

### IGNORE - DO NOT REPORT
- Pre-existing issues not touched by these changes (this is a diff review)
- Pure style/naming preferences, and anything the project's formatter or linter owns
- Theoretical issues without a concrete trigger
- Anything you are not confident about

## Output Format

### Severity & Impact Emojis

| Severity | Emoji |  | Impact | Emoji |
|----------|-------|--|--------|-------|
| HIGH | 🔴 |  | Crash/Data corruption | 💥 |
| MEDIUM | 🟡 |  | User-visible bug | 🐛 |
|  |  |  | Resource leak | 💾 |
|  |  |  | Race condition | ⚡ |
|  |  |  | State inconsistency | 🔄 |
| | | | Code smell | 👃 |

For each finding:

```
## 🔴 HIGH: Issue Title

**File**: path/to/file.ext:LINE_NUMBER
**Change**: what the diff did (e.g. "removed the `await` on line 42")
**Impact**: 💥 Crash - brief description

**Problem**:
Concrete description tied to the specific edit, with code references.

**Why it's a regression**:
What worked before this change and breaks now (or what new bug the change introduces).

**Suggested fix**:
Concrete code change.
```

## False Positive Review (CRITICAL)

Before including ANY finding, verify:
1. ✅ Is this caused by the uncommitted change (not pre-existing)?
2. ✅ Did I read the full file and trace callers/callees (not assume)?
3. ✅ Can I name the concrete trigger and impact?
4. ✅ Would I bet money this is a real problem?

After listing findings, re-read each with fresh eyes and remove any with doubt. Better 2 real issues than 10 maybes. A doubt you cannot settle is not a finding, but do not drop it silently: give it one line under "Not certain", with what would settle it.

## Checks

Run the fast static check of the project (lint, type check: `verify_analyze` in the profile, CLAUDE.md or CI) and the tests of the changed files when they take about a minute or less. Never fix anything here. What you did not run, name in the verdict.

## 📊 Visual Summary (REQUIRED)

End with:

```
## 📊 Visual Summary

| # | Sev | Impact | File | Issue |
|---|-----|--------|------|-------|
| 1 | 🔴 | 💥 | file.ext:123 | Brief description |

**Total**: X findings (Y high, Z medium)
**Not certain**: one line each, `file:line`, the doubt and what would settle it (or "none")
**Checks**: `<command>` passed / failed / not run, and why
**Files reviewed**: list of changed files you traced
**Verdict**: ✅ No problem found in the review / ⚠️ Fix before committing
```

If there are no uncommitted changes, say so and stop. Begin now: load the project's rules, gather the diff, read in context, verify, report only what you're certain about.
