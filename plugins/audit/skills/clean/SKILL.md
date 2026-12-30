---
name: clean
description: Find code to delete, merge or simplify without changing behaviour (dead code, duplication, over-engineering), with up to about 15 Opus agents that read their files in full. Use when the user asks for a cleanup or maintenance audit, dead code or duplication across a repo, an area or a branch. Reports only, audit:fix applies. Not for bugs (audit:bugs).
argument-hint: "[diff | <area> | all | empty for the next sweep]"
allowed-tools: Agent, Bash, Read, Write, Glob, Grep
---

# Multi-Agent Code Maintenance Audit

You orchestrate a **subtractive** audit: what can be removed, merged, or made smaller
without changing behaviour. This is the sibling of `/audit:bugs`, split by one question:

> **Can you write a reproduction?** Yes → that is a bug, `/audit:bugs` owns it.
> No → it belongs here.

That test also settles what a fix is allowed to do, which is why they are separate pipelines:

| | `/audit:bugs` | `/audit:clean` |
|---|---|---|
| Finds | defects with a reproduction | over-engineering, DRY, verbosity, dead code |
| A correct fix | **changes** behaviour, on purpose | **preserves** behaviour exactly |
| Proven by | the reproduction no longer happens | the test suite still passes |

**GOLDEN RULE — every finding must save real complexity.** Lines removed, an indirection
collapsed, a concept deleted. "Could be cleaner" with no measurable reduction is noise.
Never propose a change that adds abstraction, or one that only moves code.

**Read, do not sample.** Agents sent over a whole repo by theme grep, open a small part of
the source, and call it a full audit. So files are
split between readers, each reads its share whole, and `coverage.mjs` records what the
transcripts prove was read. One run is a sweep; about three cover a 200,000-line repo.

Throughout, `<tools>` is `${CLAUDE_PLUGIN_ROOT}/scripts`, `<LEDGER>` is `node "<tools>/ledger.mjs"`
and `<work>` is a new folder in your scratchpad.

---

## PHASE 0: Load context

```bash
node "<tools>/profile.mjs" index --json            # <PROFILE>
<LEDGER> land                                      # promote fixes that reached main
<LEDGER> suppressions --format=prompt              # <SUPPRESSION_PROMPT>
```

From `<PROFILE>` take `stack`, `constraints`, `neverFlag` and `verify.test`. No profile
(exit 2): run `node "<tools>/profile.mjs" detect`, say so, and suggest `/audit:setup`. The file list
comes from git, limited to the profile's `source_roots`: a new file or folder inside a root is audited
without a profile update, a folder outside every root never is. Run
`node "<tools>/coverage.mjs" gaps` and name in the report any hand-written code under `outsideRoots`.

Read `CLAUDE.md` and `.claude/CLAUDE.md`. They record where an apparent redundancy is
load-bearing. **Anything documented as intentional is off the table.**

If `land` returns `waiting` or `lost` entries, lead your report with them: those fixes are
not on main (name the branch or worktree and the date), so this run will see the old code. A
`landed` row without a `commit` was never tied to one: open the file, and if the fix is not there
`<LEDGER> set <id> --state=new`.

## PHASE 1: Plan the sweep

| `$ARGUMENTS` | Plan |
|---|---|
| *(empty)* | `node "<tools>/coverage.mjs" plan --out=<work>/plan.json` (8 readers, 9,000 lines each) |
| `all` | same, `--all --readers=N`, N = total lines (`coverage.mjs status --json`) / 9,000, rounded up. `plannedPercent` below 100: raise N. State the scale first. |
| `diff` | same, `--all --paths=<changedFiles, comma-separated>` from `node "<tools>/diff-impact.mjs" --json`: this branch's commits, uncommitted edits and new files. `baseFallback` set: its commits are missing, ask for a `--base=<ref>`. No changed files: say so and stop |
| an area | same, `--all --paths=<folder or glob>` |

The plan takes files changed since they were last read, then files never read, then the
oldest read. It leaves out tests, generated and vendored code, and translations other than
`en`; `skippedLines` says how much.

**Dead-code candidates.** Run on everything, not only the plan. A repo with several stacks
runs one line per stack and gives the judge every file:

| Stack | Command |
|---|---|
| Any (JS/TS, Vue, Svelte, Astro, PHP, Python, Ruby, Go, Rust, Swift, Kotlin, Java, C#, shell) | `node "<tools>/deadcode.mjs" --out=<work>/candidates.json` (seconds; counts words, so it misses a dead name another symbol shares) |
| Dart, Flutter, in addition | `dart --packages=.dart_tool/package_config.json "<tools>/deadcode.dart" --out=<work>/candidates-<package>.json` from each folder with a `pubspec.yaml`, one file per package (30 s; `flutter pub get` first in a fresh worktree) |
| knip, vulture, `cargo machete`, `deadcode` (Go) | also run it when the repo already has it. Never install one |

These are candidates, not findings: frameworks call by convention (delegates, hooks, model
scopes, discovered classes) and names are built from strings. If `unresolvedFiles` is not empty, run codegen first or say the list is partial.

State in one line: stack, planned lines and percent, number of agents, dead-code candidates.

## PHASE 2: Read (one message, all agents in parallel)

`subagent_type: "general-purpose"`, `model: "opus"`, `effort: "medium"`:

- **one reader per plan group**, all categories, on its own files;
- **one cross-file DRY agent**, the only one that works by theme;
- **one dead-code judge** per 200 candidates or part of it, each with its own range `<n>`.

Write the shared brief once to `<work>/brief.md` and point every agent at it:

```
Codebase: {{STACK}}. You are read-only: edit nothing in the repo. Start no agents.
Goal: what can be deleted, merged or made smaller with IDENTICAL behaviour.
Constraints (a simplification that breaks one is not valid): {{CONSTRAINTS}}
Documented as intentional, off limits: {{NEVER_FLAG}}
{{SUPPRESSION_PROMPT}}

What counts:
- over-engineering: wrappers that only forward, delegation chains without logic, options and
  seams nobody uses, state stored that could be derived
- dry: the same CONCEPT written more than once. Things that merely look alike stay apart
- readability: repeated blocks, unreachable branches, redundant conditions, duplicate logs,
  nesting an early return removes, stale TODOs (check their age in git log)
- dead-code: no reference anywhere, including tests, native code, config and lookups by string

Never report: style, naming, "add tests", "add docs", anything needing a new abstraction,
and pure moves (extracting or relocating code deletes nothing).

Numbers are NET: lines deleted minus lines added, the shared helper, its imports and its
call sites included. Leave out anything under 3 net lines unless it removes a concept.

For a finding with several sites, check EACH one: `sites` lists every duplicate with
`same: true`, or `same: false` and the difference (an extra await, another log, a null case,
another type). Only `same: true` sites count for the fix and the line number. A common
partly wrong finding is a claim about N sites that holds for fewer.

You are sure -> `findings`. You suspect but could not prove it -> `leads`, one line each with
what would settle it. Never drop a suspicion silently, never dress one up as a finding.

Write JSON to the path you were given:
{"findings": [{file, line, symbol (enclosing declaration), category, title, problem,
  suggested_fix, why_safe, sites: [{file, line, same, difference}], lines_saved (net),
  confidence (0-1), effort: trivial|moderate|significant, severity, related_files (EVERY file
  the fix edits), evidence: [{file, line, quote (verbatim, 2-4)}]}],
 "leads": [{file, line, note, settles}]}
```

**Reader prompt**: "Read `<work>/brief.md`. Your files are group `<id>` in `<work>/plan.json`.
Read EVERY one of them completely with the **Read tool**, in several calls with
`offset`/`limit` when a file is long or a result is cut. Shell output does not count: your
transcript is checked line by line. Read first, then judge, then use LSP or grep on the rest
of the repo to prove each finding. Look for every category. Then go over each file once more
only for what readers miss most: one event logged twice (caller and
callee, or start and result); a block of 3+ lines copied inside one file; two state writes in a
row that can be one; if/else branches that differ by one value; a hand-written version of a
helper the repo already has (list its `utils/` and `core/` helpers first).
Output: `<work>/<id>.json`."

**DRY prompt**: "Read `<work>/brief.md`. Find concepts written in more than one place across
the repo, above all across folders, where no single reader sees both copies: error handling,
data access, UI structure, twins in another language (client and server, app and native), helpers that exist and are not used. Say
why the copies will not diverge. Output: `<work>/dry.json`."

**Dead-code prompt**: "Read `<work>/brief.md`. Judge each candidate in `<work>/candidates*.json`
(range <a-b>). `test-only` is a finding only when the test exists for the dead member itself;
a seam that lets a test observe live code (`debug*`, `@visibleForTesting`) stays. The same goes
for `param-never-passed`: a clock, delay or client a test could inject stays when its siblings
are injected. Check native code, string lookups, serialised names and generated code. Group
by file. Output: `<work>/judge-<n>-findings.json`, plus `<work>/judge-<n>-verdicts.json` with one line per
candidate ({file, line, name, verdict: dead|keep, reason}): a candidate you skip silently is lost."

## PHASE 3: Consolidate and validate

0. **Nothing missing**: run `coverage.mjs record` (Phase 4) first. If more than a few files were not
   read in full, send them to one more reader now, so its findings go through this phase too. An
   agent that wrote no output is sent again once, then named in the report. Every candidate of
   `candidates*.json` has a verdict in `judge-*-verdicts.json`, matched on file, line and name. Judge
   the missing ones yourself.
1. **Merge** findings on the same site. Keep the fuller one.
2. **Check the quotes** of every finding against the file with a small script, whitespace
   ignored. A quote that is not there moves the finding to the leads.
3. **Drop** what contradicts documented intent, only moves code, or saves nothing net. Write
   each drop and its reason to `<work>/dropped.json`.
4. **Validate independently** every finding that is `dry`, `moderate` or `significant`,
   touches concurrency, persistence, auth or money, or has confidence under 0.8. One
   `opus` agent (`effort: "medium"`) per group of up to 5 findings in neighbouring files, all in
   one message. Give it the findings, never your opinion:

   ```
   Read <work>/brief.md. Check these findings from another agent against the code. Read each
   named file in full, then every site. Try to break the claim: an await that moves, a log a
   test asserts, a null case, a subclass, a platform guard, a test seam. Edit nothing.
   Return JSON per finding: {id, verdict: confirmed|partial|refuted|uncertain, reason with
   file:line, sites_that_hold, sites_that_do_not (and why), net_lines}.
   ```

   `confirmed`: keep. `partial`: narrow the finding to the sites that hold, with the new net
   number. `refuted`: to dropped. `uncertain`: to leads. Trivial single-file findings skip
   this: `/audit:fix` validates each finding again.
5. **Score**: `(net lines × confidence) / effort weight` (trivial 1, moderate 3,
   significant 8). Sort descending.

## PHASE 4: Record

```bash
node "<tools>/coverage.mjs" record --plan=<work>/plan.json --source=debug-code-maintenance
```

It reads the agents' transcripts and prints `notReadInFull` and `scope`. Run it before Phase 3, and
again after an extra reader. Then write `{"findings": [...], "leads": [...], "dropped": [...]}` to
`.claude/audit/last-run.json` (write it in `<work>` and `cp` it) and:

```bash
<LEDGER> record .claude/audit/last-run.json --source=debug-code-maintenance --scope=<scope printed above>
```

Never record `full` unless the coverage tool printed it. Leads and drops stay in the archived run.

## PHASE 5: Present

```
# Code Maintenance Audit
**Date** · **Scope**: [scope] · **Stack**
**Read in full this run**: N files, N lines (N%) · **Current overall**: N% (after.currentPercent)
**Net lines saveable**: ~N
```

Present by ledger bucket, using the first 8 characters of `fingerprint` as the ID:

1. **Not on main yet**: `land` output and the `pending` bucket, with branch or worktree and date.
2. `regression`, then `new`. An entry with `previouslyFixed` is a new problem in a symbol fixed
   before, and one with `previouslyDismissed` quotes other code than the dismissed one: say so,
   with the old note.
3. `repeat`: "Still open", one line each. `partial`: one line each with `remaining`.
4. `suppressed`: a count, plus one line for each whose `matchStrength` is not `exact`.

Summary table: ID · category glyph · file:line · what · net lines · effort · score · validated
(yes / trivial). Glyphs: 🧱 over-engineering · ♻️ DRY · 📖 readability · 🏗 architecture · 🗑 dead code.

Then the top 10 in detail (problem with quotes, before → after, sites left out and why, why
behaviour is preserved), the `trivial` ones as a checklist, up to 10 **leads**, and the totals:
findings by category, net lines by effort, validator verdicts (confirmed / partial / refuted /
uncertain), dropped with reasons, files not read in full.

End with:
```
Apply the quick wins (validated again first):
  /audit:fix new --effort=trivial --source=debug-code-maintenance

Next sweep (goes on where this one stopped):
  /audit:clean

Dismiss one so it never comes back:
  <LEDGER> set <id> --state=dismissed --note="why"
```

**Never apply fixes in this command.** Begin with Phase 0.
