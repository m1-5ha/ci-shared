---
name: debug-code-bugs
description: Multi-agent deep code review — loads this repo's audit profile, resolves scope (diff scope widened to callers via the local codegraph index), runs the debug-code-bughunt workflow (full-read specialists + one independent validator per finding) and presents the confirmed defects
argument-hint: "[diff | <scanner-key or area> | empty for full scan]"
allowed-tools: Workflow, Agent, Bash, Read, Write, Glob, Grep
---

# Multi-Agent Deep Code Review

You run a precision bug hunt for this repo: load the repo profile, resolve scope, run
the `debug-code-bughunt` engine (parallel specialists that read their files in full,
then one independent Opus validator per finding), record the result in the ledger,
and present what was confirmed.

The goal is every real, reachable defect in scope, each traced and independently
confirmed, worst first (headline capped at 10). Present the engine's verdicts
faithfully and do not add to them.

Three layers stay separate. The engine (this command, the workflow, the local driver)
is stack-agnostic. Everything about the codebase comes from `.claude/audit/profile.md`.
Past verdicts come from `.claude/audit/ledger.json`. Both live in the audited repo.

Tools live in `${CLAUDE_PLUGIN_ROOT}/scripts/` (below: `<tools>`).

---

## PHASE 0: Load the repo profile

```bash
node "<tools>/profile.mjs" index --json
```

Keep the JSON as `<PROFILE>`.

| Exit | Meaning | Do |
|---|---|---|
| 0 | Loaded | State the stack and scanner keys in one line, continue. |
| 2 | No profile | Stop. The engine cannot invent subsystems. Tell the user to run `/code-maintenance:debug-code-profile` once, and offer to run it now. |
| 1 / warnings | Malformed | Show stderr. If scanners still parsed, offer to continue degraded; otherwise route to `/code-maintenance:debug-code-profile`. |

Also read the repo's `CLAUDE.md` and `.claude/CLAUDE.md` if present; Phase 2 needs
them to recognise documented intentional behaviour.

## PHASE 0.5: Scope

Scanner keys come from `<PROFILE>.scanners[].key` / `.label` / `.paths`. Never assume a fixed set.

| `$ARGUMENTS` | Scope |
|---|---|
| *(empty)* | Full scan. Omit `scanners`. |
| `diff` | Run `node "<tools>/diff-impact.mjs" --json` (uncommitted changes vs HEAD; `--base=<ref>` for a branch). It maps each hunk to its enclosing function through the local codegraph index (`.codegraph/codegraph.db` at the repo root) and walks callers 2 hops, skipping generated files. Map `changedFiles` plus the first 15 non-test `callerFiles` to scanners by their `paths` globs, plus the seams/boundaries scanner if the profile has one. `scopeNote`: "Focus on these changed symbols: \<file:line symbol, from changedSymbols\>. Their callers, where a change most often breaks an assumption: \<file: symbols, depth-1 caller files first\>. Read the changed functions and these callers in full." Exit 2 (no index): fall back to `git diff --name-only HEAD` + `git status --porcelain` and the old note "Focus on these changed files and trace their call chains in both directions: \<list\>." |
| a scanner key | That key, plus seams if present. |
| an area name | Case-insensitive match on scanner `label`s and `paths`, plus seams. No match: list the labels instead of guessing. |

A changed file that matches no scanner still gets one: assign the closest scanner by
directory and name the file in `scopeNote` ("Also audit \<file\>; it matches no scanner
lane, trace it from its entry points"). When unsure, include the extra scanner.

**Code the profile does not cover.** Scanners only read what their `paths:` match, so a new
folder stays unread until the profile names it. On a full scan run
`node "<tools>/coverage.mjs" gaps`. When `withoutScanner.lines` is above 0, add to `scopeNote`,
"Scanners: keep to your section. Discovery passes: no scanner covers these files, read them first: \<largest\>", and
report the number under Profile gaps with `/code-maintenance:debug-code-profile refresh` as the fix.

State the scope in one line, e.g. `Scope: diff, scanners 2A 2H (4 changed files) · stack: <stack>`.

## PHASE 0.6: Prior dismissals

```bash
node "<tools>/ledger.mjs" land          # promote fixes that reached main
node "<tools>/ledger.mjs" suppressions --format=prompt
```

Keep stdout verbatim as `<SUPPRESSION_PROMPT>` (empty on a first run). It saves scanner
tokens on findings a human already rejected; the ledger filters them again at record
time, so it is an optimisation, not the enforcement point.

---

## PHASE 1: Run the engine

Engine args:

```
{
  "profile": <PROFILE>,                          // required, verbatim
  "scopeLabel": "full" | "diff" | "<area>",
  "scanners": [<keys>],                          // omit for a full scan
  "scopeNote": "...",                            // diff/area only
  "discoveryRuns": 2,                            // omit: 2 on a full scan, 0 on diff/area; max 4
  "suppressionPrompt": "<SUPPRESSION_PROMPT>"    // omit when empty
}
```

Pass `<PROFILE>` through unchanged. It is a compact index; each agent reads its own
section of `profile.md` from disk, so the brief stays byte-identical to what the human wrote.

What the engine does: scanners and discovery passes (opus, medium) in one parallel
barrier. Each reads its primary files in full and returns up to 12 findings at
confidence >= 0.6 (bug, security or perf), up to 5 untraced `leads`, plus `coverage`,
`regressions[]` and `profile_gaps[]`. Dedupe by file + nearby line or same symbol.
Then ONE validator per finding (opus, medium) re-derives it from the code and answers
`confirmed` / `refuted` / `uncertain` with its own severity, which wins. `shipped` =
confirmed CRITICAL/HIGH/MEDIUM ranked, cap 10; `alsoNoted` = confirmed overflow, LOW and
uncertain (each carries `_verdict`); `refuted` and `leads` come back for the record.

Why this shape: a panel of refuters told to "refute when uncertain" throws away real
bugs. Full-read reviewers plus one validator per finding keep them.

Use **1A** if the Workflow tool is available in this session, otherwise **1B**. Both
run the same engine file and return the same object. Say which one you are using.

### 1A: Workflow tool

Call **Workflow** with
`scriptPath: "${CLAUDE_PLUGIN_ROOT}/workflows/debug-code-bughunt.js"` and the args above. It runs in the
background and returns the result object. In an IDE the `/workflows` progress tree is
not shown; follow along with `node "<tools>/progress.mjs" --watch`. If the launching
process exits, relaunch with `Workflow({scriptPath, resumeFromRunId})`; finished
agents replay from cache.

### 1B: Local driver (no Workflow tool)

`<tools>/bughunt-local.mjs` runs the workflow file in Node with `agent()` backed by a
run directory. You spawn the agents it asks for; it does everything else.

1. Write the args JSON to your scratchpad (or `/tmp`), then:
   ```bash
   node "<tools>/bughunt-local.mjs" init --args <args.json> --root <scratchpad dir>
   ```
   It prints `{"dir": ...}`. Omit `--root` if no scratchpad is listed (defaults to `/tmp`).
2. Loop:
   ```bash
   node "<tools>/bughunt-local.mjs" step --dir <dir>
   ```
   - `"status": "pending"`: launch every job in `jobs` in a single message, one
     **Agent** call each: `subagent_type: "general-purpose"`, `model: job.model`,
     `description`: the job label shortened to a few words, `prompt`:
     `Read your brief at <job.brief> and carry it out. It ends with an Output section that says where to write your JSON result.`
     Wait until all of them have finished, then run `step` again. Do not read the
     briefs or results yourself; the driver validates each result against the schema
     and re-issues a job (with the errors) when one is invalid or missing.
   - `"status": "done"`: the engine's return object is at `result`. Continue to Phase 2.

   Expect 2 rounds: scan + discovery, then one validator per finding (plus one more
   if a result was rejected). Before round 1, state the scale in one line: number of
   opus agents now, then one opus validator per finding.
3. `engine.log` in the run dir has the same progress lines the workflow would log.

Do not re-run verification yourself in either path.

---

## PHASE 2: Sanity check

For each **shipped** finding only, open the cited file at the cited line and confirm
the top evidence quote is there. If it is not, demote the finding to "Also noted" with
a note that its evidence did not verify.

Drop a shipped finding that contradicts the repo's `CLAUDE.md` or the profile's
`# Never flag`, and say why. Add no new findings, re-verify no discarded ones.

Surface every `coverage[].not_reached` and every `profileGaps` entry.

Do not promote an `uncertain` finding or a `lead` yourself. They go under their own
headings so the user can send them to `/code-maintenance:debug-code-fix`, which validates again.

## PHASE 2.5: Record into the ledger

Put the engine's return object, unmodified, at `.claude/audit/last-run.json`. For 1B,
`cp <dir>/result.json .claude/audit/last-run.json`. For 1A, write it with the Write
tool; if Write is refused under `.claude/`, write it to the scratchpad and `cp` it in.
Then:

```bash
node "<tools>/ledger.mjs" record .claude/audit/last-run.json --source=debug-code-bugs --scope=<scopeLabel>
```

It prints these buckets. Present findings by these, not by the raw `shipped` list:

| Bucket | Meaning | Presentation |
|---|---|---|
| `regression` | Was `fixed`, the same code is back | First. A fix came undone. |
| `new` | Never seen | Main section. `previouslyFixed` set: another problem in a symbol fixed before, say so. |
| `repeat` | Already open | "Still open", one line each. |
| `pending` | Fixed on a branch, not on main | One line each, with the branch or worktree. |
| `partial` | Fixed except for sites left alone on purpose | One line each, with `remaining`. |
| `suppressed` | Matched a dismissal | Count only. |

Use the first 8 characters of each `fingerprint` as the finding ID, so the user can
act on it with `ledger.mjs set` or `/code-maintenance:debug-code-fix`. List `suppressed` entries whose
`matchStrength` is `near` or `symbol` under "Suppressed by fuzzy match" with their
`matchReason`, so the user can overrule them.

---

## PHASE 3: Presentation

```
# Deep Code Review Results

**Scan date**: [today]  ·  **Scope**: [full | diff | <area>]  ·  **Engine**: [Workflow | local driver]
**Stack**: [profile.stack]  ·  **Targets**: [profile.targets]
```

Emoji, as literal Unicode (never `:shortcodes:`):
🔴 CRITICAL · 🟠 HIGH · 🟡 MEDIUM · 💥 crash · 💾 memory · ⚡ race · 🔄 state · 🔒 security · 🐌 perf

### Regressions (only if any, and first)
```
## ⛔ Regressions — previously fixed, now back

| ID | Sev | File:Line | Issue | Matched |
|----|-----|-----------|-------|---------|
| a1b2c3d4 | 🔴 | path/to/file.ext:455 | one line | symbol |
```

### Summary table
```
## 📊 Top findings

| ID | Sev | Impact | File:Line | Issue | Found by | Seen |
|----|-----|--------|-----------|-------|----------|------|
| a1b2c3d4 | 🔴 | 💥 | path/to/file.ext:1820 | one line | 2A+DISC | new |
```
Sev is the validator's (`severity`); mention `finderSeverity` only when it differs.
Found by = `reportedBy`. Seen = `new` or `repeat ×N` from `seenCount`.

### Detailed findings (all shipped: `new` and `regression` first, then `repeat`)
```
## 🔴 a1b2c3d4: Title

**File**: path/to/file.ext:LINE  ·  **Symbol**: `enclosingFunction`
**Code path**: A.method() → B.method() → breaking_call()
**Class**: bug  ·  **Category**: race-condition  ·  **Validator**: one line from `_validator.reason`

**Problem**: concrete description with real code quotes (from `problem` + `evidence`).
**Reproduction**: 1. … 2. … 3. …
**Suggested fix**: before → after.

---
```

### Also noted (only if `alsoNoted` has `_verdict: confirmed` entries)
- `a1b2c3d4` `file.ext:LINE` [LOW] — one clause.

### ❔ Uncertain (only if `alsoNoted` has `_verdict: uncertain` entries)
The validator could not settle these from the code; its note says what would.
- `a1b2c3d4` `file.ext:LINE` — title. Settles it: <from `_validator.reason`>.

### 🔍 Leads (only if `leads` is non-empty, max 10)
Untraced suspicions from the scanners. Not in the ledger.
- `file.ext:LINE` — note (agent).

### Still open (only if `repeat` is non-empty)
- `a1b2c3d4` `file.ext:LINE` — title (seen ×N)

### 🌱 Novel bug types (only if `novelCandidates` is non-empty)
Discovery found bug types no profile invariant covers. Promoting one into the profile
turns a one-off catch into a check that runs every time:
- `<novel_category>` — `file.ext:LINE` ([shipped | also-noted]) — one clause. → "Add INV-X to scanner `<key>` in `.claude/audit/profile.md`."

### 🔧 Profile gaps (only if `profileGaps` is non-empty)
- `<scanner>` — <gap>. → `/code-maintenance:debug-code-profile refresh`.

### Coverage gaps (only if any `not_reached`)
- `<key>` did not reach: journey 3 (reason).

### Footer
```
## 📈 Run stats
- Scope: [scopeLabel]  ·  Scanners: [scannersRun]  ·  Discovery passes: [discoveryRuns]
- Raw: [stats.rawCandidates] ([stats.fromDiscovery] from discovery) → unique: [stats.uniqueAfterDedup] → confirmed: [stats.confirmed] · uncertain: [stats.uncertain] · refuted: [stats.refuted]  ·  Agents that returned nothing: [stats.failedAgents]
- Ledger: [n] new · [n] regression · [n] still open · [n] suppressed
- Regression checks: <key> → clean | suspicious at <ref>
```

### Next (always end with this)
```
## ▶︎ Next

Validate + auto-fix, worst first:
  /code-maintenance:debug-code-fix new --severity=CRITICAL,HIGH --source=debug-code-bugs

Pick from what is pending:
  /code-maintenance:debug-code-fix

Dismiss one for good:
  node "<tools>/ledger.mjs" set <id> --state=dismissed --note="why"
```
(Print the real tools path so it is copy-pasteable.)

---

## Rules
1. No profile, no hunt: route to `/code-maintenance:debug-code-profile`.
2. Scope comes from the profile's scanner keys, never a hardcoded list.
3. Run the engine once (1A or 1B). In 1A, do not spawn agents yourself; in 1B, spawn
   exactly the jobs the driver lists and nothing else.
4. Only spot-check shipped evidence. Demote what does not verify or contradicts a
   documented design.
5. Always record into the ledger. Never present a `suppressed` finding as live, never hide a `regression`.
6. Headline at most 10, surface coverage gaps honestly, literal Unicode emoji only.

Begin with Phase 0.
