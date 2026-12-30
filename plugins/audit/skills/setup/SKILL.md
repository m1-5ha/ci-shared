---
name: setup
description: Create, refresh or validate .claude/audit/profile.md, the file that tells the audit commands this repo's stack, subsystems, invariants and intended behaviour. Use before the first audit:bugs in a repo, after an architecture change, or when an audit reports profile gaps.
argument-hint: "[refresh | validate]   (bare = create if missing)"
allowed-tools: Bash, Read, Write, Edit, Glob, Grep, AskUserQuestion
---

# Repo Audit Profile

The `/audit:*` commands ship as a generic engine that knows nothing about any
particular repo. This command writes the one file that binds it to **this** one:

```
.claude/audit/profile.md      ← tracked in git, reviewed like code
```

Everything repo-specific lives there and nowhere else: the stack, the subsystem
map, the invariants that encode this codebase's real past bugs, the verify
commands, and the list of things that look like bugs but are intentional.

**Why it is worth writing carefully.** A generic scanner finds generic bugs. A
scanner told *"INV-A1: every retried webhook must reuse its idempotency key — this
exact bug shipped once"* re-checks a real, expensive
regression on every future run. The profile is where a one-off fix becomes a
permanent guarantee.

---

## Mode selection

| `$ARGUMENTS` | Do this |
|---|---|
| *(empty)* | If `.claude/audit/profile.md` exists → report it and offer `refresh`. If not → **create** (Phase 1→4). |
| `refresh` | Profile exists. Start from what is wrong with it: `node "${CLAUDE_PLUGIN_ROOT}/scripts/coverage.mjs" gaps`, and `profileGaps` in `.claude/audit/last-run.json` if that file has it. Then re-survey the repo and propose *additions/corrections* — never silently overwrite human-authored invariants. |
| `validate` | Run Phase 0 only, report, stop. |

---

## Phase 0: Validate what exists

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/profile.mjs" validate
```

Exit 0 = well-formed (prints scanner keys). Exit 1 = problems listed on stderr.
Exit 2 = no profile yet.

On `validate` mode, report the result verbatim and stop.

---

## Phase 1: Detect the stack

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/profile.mjs" detect
```

This reads the repo's manifest (`pubspec.yaml`, `package.json`, `go.mod`,
`Cargo.toml`, `pyproject.toml`, `Gemfile`, `pom.xml`, `build.gradle`) and infers
stack, source roots, and verify commands.

**Detection is a starting point, not the answer.** It reads manifests in the repo root only. Confirm it
against reality:

0. List every manifest (`git ls-files | grep -E '(^|/)(pubspec.yaml|package.json|composer.json|go.mod|Cargo.toml|pyproject.toml|Gemfile|pom.xml|build.gradle(.kts)?|Package.swift)$'`)
   and every top-level folder with hand-written code. `source_roots:` names them all: code outside
   it is never audited. `verify_*` must cover every stack, joined with `&&`.
1. Read the manifest yourself — the detector reports frameworks it recognises, and
   will miss anything it has no signature for.
2. Read `CLAUDE.md` and `.claude/CLAUDE.md` if they exist. **This is the highest-value
   input to the whole profile.** A well-maintained CLAUDE.md usually already states
   the runtime floors, the architectural decisions, the "do not fix this, it is
   intentional" list, and the real verify commands. Mine it hard.
3. Check for an existing test/CI config (`.github/workflows/*.yml`) to get the
   *authoritative* analyze/test/format commands — CI is what actually gates merges.

---

## Phase 2: Survey the subsystems

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/profile.mjs" scaffold
```

Prints a starter profile with one `## scanner:` section per real code directory
(vendored deps, build output, and asset trees are excluded; container dirs whose
children are already listed are collapsed).

The scaffold's *shape* is right; its *content* is placeholders. Your job is to turn
each placeholder into something a scanner can actually prove or disprove.

**Aim for 4–9 scanners.** Fewer and each one is too broad to trace anything end to
end; more and you pay for overlapping coverage. Merge sibling directories that share
a lifecycle; split any directory big enough that one agent could not read it all.

**Always include one `seams` scanner** whose subsystem is the *boundaries between*
the others — ownership handoffs, a flag written by one module and read by another,
lifecycle teardown that crosses a layer. In most codebases that is where the worst
bugs live, and no single-directory scanner is looking there.

---

## Phase 3: Write the invariants — the part that matters

For each scanner section, set `paths:` (comma-separated globs: this is what maps a changed file to
the scanner, and what `gaps` checks) and `categories:`, then fill in three things.
`${CLAUDE_PLUGIN_ROOT}/templates/profile.example.md` is a worked example: copy its structure, not its
content.

### Invariants — what MUST be true
Write the *guarantee*, not the code. Good invariants are falsifiable:

> ✅ `INV-B1 (bounded)`: every cache has a hard cap + eviction; no collection grows
> unbounded. Caps are enforced on **every** add path, not just the main one.
>
> ❌ "the cache should be efficient" — nothing to prove or disprove.

**Mine your git history for these.** The highest-value invariants are the bugs you
already shipped once:

```bash
git log --oneline -400 | grep -iE "^[0-9a-f]+ (fix|hotfix|revert)" | head -60
```

Read the 10–15 worst ones. Each becomes an invariant phrased so its *return* would be
caught: *"Historic bug: X was guarded behind a flag that a prep method cleared first,
so it never ran. Verify that pattern has not returned anywhere."*

Give any invariant that encodes a shipped bug a `regressions:` key too, so every run
returns an explicit clean/suspicious verdict on it.

### Journeys — real paths to trace
Numbered, concrete, each starting from something a user or an external system
actually does. *"Timer fires while a load is already in flight — what serializes
them?"* not *"check the timer logic"*.

### Files — where to look
`Primary:` gets read in full; `Secondary:` gets consulted. Phase 4 checks that they exist.

### Then fill the two shared sections

- `# Constraints` — injected into **every** agent. Hard runtime floors (violating one
  *is* the bug), and architectural choices that look wrong but are deliberate.
- `# Never flag` — behaviour that reads as a bug to a fresh reader but is correct by
  design. Every entry here is tokens you never spend again re-litigating a non-bug.
  If `CLAUDE.md` has an "intended behavior — not bugs" section, copy it here.

Set `severity_note:` to what makes a bug CRITICAL *in this product specifically*
(e.g. "silent data loss", "cross-tenant exposure", "OOM on low-memory devices", "money moved twice"). Generic severity produces
generic triage.

---

## Phase 4: Write and verify

1. Write `.claude/audit/profile.md`.
   - On `refresh`: **never clobber human-written invariants.** Read the existing file
     first, add new scanner sections and corrections, and show a diff summary of what
     you changed. Invariants are the expensive part — treat them as owned by the human.
2. Validate:
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/profile.mjs" validate
   node "${CLAUDE_PLUGIN_ROOT}/scripts/coverage.mjs" gaps
   ```
   `validate` must exit 0 (it refuses scaffold placeholders nobody filled in). In `gaps`:
   - `withoutScanner`: extend a scanner's `paths:` or add a scanner, until what is left is code
     you can say why nobody audits;
   - `outsideRoots`: add the folder to `source_roots`, or say why not;
   - `deadPaths`: fix the path.
   Then check that each file named under `Primary:` and `Secondary:` exists.
3. Confirm `.claude/audit/` is set up for git:
   - `profile.md`, `ledger.json` and `coverage.json` → **tracked** (invariants, verdicts and
     what was read must travel between machines and into CI)
   - `runs/`, `last-run.json`, `validated-run.json` → **gitignored**

   ```bash
   for f in runs/ last-run.json validated-run.json; do
     git check-ignore -q ".claude/audit/$f" || printf '\n.claude/audit/%s\n' "$f" >> .gitignore
   done
   ```

---

## Output

```
## Audit profile ready

**Stack**: <detected + confirmed>
**Scanners** (<n>): <key> <label> · …
**Verify**: analyze=`…`  test=`…`
**Invariants**: <n> across <n> sections  ·  **Regression keys**: <n>
**Coverage**: <n>% of source lines have a scanner  ·  left out on purpose: <what, why>
**Sources mined**: CLAUDE.md · CI config · <n> fix commits

Written to `.claude/audit/profile.md` — review it, then commit.

▶︎ Next: /audit:bugs
```

Close by naming, in one line, the biggest remaining gap — a subsystem with no
invariants yet, or a scanner whose files you could not verify. A profile is meant
to be grown, and the honest gap is what tells the user where to grow it next.
