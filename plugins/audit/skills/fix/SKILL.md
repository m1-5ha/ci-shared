---
name: fix
description: Validate findings of audit:bugs or audit:clean with independent agents, fix only the confirmed ones, and record every verdict. Use for findings in the audit ledger (new, latest, confirmed, an id) or a pasted list of findings. Not for an ordinary request to fix one bug.
argument-hint: "[new | latest | confirmed | <id>[,<id>] | pasted findings]   (+ --effort=trivial --severity=HIGH --source=NAME)"
allowed-tools: Agent, SendMessage, Bash, Read, Write, Edit, Glob, Grep, AskUserQuestion
---

# Validate and Fix Findings

You orchestrate a parallel validate-and-fix pipeline. For each finding supplied, an
**independent agent** works that single finding through the Step A-F methodology below
and, **only if it positively confirms the finding**, applies its own self-derived fix.

**Golden rule**: confidence over speed. An agent must NEVER modify code for a finding it
could not positively confirm. A wrong fix is far worse than an unfixed false positive.

**Doubt rule**: doubt goes to a senior reviewer, not to a guess. When an agent is unsure
during validation or fixing, it stops on that finding and reports `UNSURE` with a precise
question. The orchestrator escalates (Phase 3b): first an `opus` second opinion, and only
if that is still unsure on a high-stakes finding, a `fable` review. Fable is expensive,
so it is a last resort: **at most 2 Fable calls per run**, never for
routine validation, never for MEDIUM/LOW or maintenance findings.

**Second rule**: every verdict is written back to the ledger. That write-back is what
stops a rejected finding from being re-reported, re-read, and re-rejected on every
future run. A validation whose result is not recorded has done half the work.

**Third rule**: `fixed` means **on main**. A fix in a worktree, on a branch or uncommitted is
`fixed-pending`. Marked `fixed` too early, it makes the next audit trust the ledger while the
old code is still there.

Throughout, `<LEDGER>` means:
```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/ledger.mjs"
```

---

## PHASE 0a: Load the repo profile

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/profile.mjs" index --json
```

Capture as `<PROFILE>`. You need four things from it, and you must not invent them:

- `stack` → tells each validator agent what codebase it is in
- `constraints` + `neverFlag` → the rules a fix must respect, and the "intentional, do
  not "fix" this" list
- `verify.analyze` / `verify.test` → the real commands for Phase 5
- `generatedGlobs` → files an agent must never hand-edit

If there is **no profile** (exit 2), you can still run: validation works from the
finding text alone. But say so explicitly in your opening line, and note that fixes
will be checked against generic conventions only. Suggest `/audit:setup`.
If `verify.analyze` / `verify.test` are unknown, discover them from the repo
(`package.json` scripts, `Makefile`, `.github/workflows/*.yml`) before Phase 5 — do not
skip verification silently.

---

## PHASE 0a-2: Land old fixes, look for other sessions, pick the checkout

```bash
<LEDGER> land          # promotes fixed-pending entries whose change reached main
git status --short
git worktree list
```

- `waiting`: older fixes that never reached main. Name them (branch or worktree, date) before
  you start. If this run edits the same files, land those first or say why not.
- `lost`: the edit is gone and main has no commit for it. Set the entry back to `new`.
- `landed` without a `commit`: a later commit touched the file, which does not prove the fix is in
  it. Open the code; if the fix is not there, set the entry back to `new`.
- **Other sessions.** Uncommitted files you did not touch belong to someone. Check for
  transcripts written in the last 15 minutes other than your own:
  `find ~/.claude/projects/<this repo's folder> -maxdepth 1 -name '*.jsonl' -mmin -15`.

**Work in the main checkout only when `git status` is clean (`.claude/audit/` aside: the audits write
there) and no other session is active.** Otherwise make a worktree next to the repo (never under `/tmp`, a reboot wipes it) on a branch
from main, run the project's setup there, and give every agent that absolute path as its root.
Findings on files another session has uncommitted wait: list them, do not fix them.

**Check that the verify command tests the worktree.** A command that runs in a container or a
service (`docker compose exec`, `spin exec`, a dev server) sees the folder that was mounted,
usually the main checkout, and passes on the old code. Then start the project's own stack for
the worktree, or run the tools on the host. If neither works, say the fixes are unverified.

"Main" means the branch the project integrates on (`origin/HEAD`: main, master, dev). The
ledger works that out by itself.

Keep the ledger in the main checkout: run `<LEDGER>` with `--repo-root=<main checkout>` and
`--worktree=<path>`.

---

## PHASE 0b: No arguments? Ask, using the ledger's real contents

If `$ARGUMENTS` is empty, do NOT silently default to everything. Find out what is
actually pending and offer that:

```bash
<LEDGER> stats --state=new,confirmed
```

If `total` is 0, skip to the paste fallback in Phase 1. Otherwise build an
**AskUserQuestion** whose options come from the counts you just read.

Rules for building the menu:

- **Only offer buckets that exist.** If `byEffort` has no `significant`, there is no
  "Significant" option. An option resolving to zero findings is a dead end and erodes
  trust in the menu.
- **Put counts in every label**: "Quick wins — trivial effort (13)". The count is what
  makes the choice informed.
- **Lead with the recommended option**, marked `(Recommended)`. Recommend the
  smallest-risk actionable bucket: quick wins if any exist, else the highest-severity one.
- **Offer at most 4**; the user can always type their own.
- If `bySource` has more than one entry with pending findings, ask a **second question**
  for which audit's findings to work on. Mixing a bug batch with a maintenance batch in
  one run is rarely wanted — they get opposite safety gates (see Phase 5).
- If `byEffort` is dominated by `unrecorded`, say so and mention `<LEDGER> backfill` —
  the tiers are recoverable from archived runs without a rescan.

A typical menu after a maintenance audit:

| Option | Resolves to |
|---|---|
| Quick wins — trivial effort (13) *(Recommended)* | `--state=new --effort=trivial` |
| Moderate refactors (4) | `--state=new --effort=moderate` |
| Everything new (18) | `--state=new` |

and after a bug hunt:

| Option | Resolves to |
|---|---|
| Critical + High (5) *(Recommended)* | `--state=new --severity=CRITICAL,HIGH` |
| Regressions only (2) | the `regression` bucket of `latest` |
| Everything new (11) | `--state=new` |

State the resolved selector and the number of findings in one line before dispatching,
so the user can stop you if the menu resolved to more than they meant.

If the user answers free-form ("just the two in auth.ts"), resolve it
yourself against `<LEDGER> list --state=new --format=table` and pick the matching ids
rather than asking again.

---

## PHASE 1: Resolve the findings

`$ARGUMENTS` selects what to validate. Check for a **ledger selector** first:

| `$ARGUMENTS` | Command |
|---|---|
| `new` | `<LEDGER> list --state=new --format=json` |
| `latest` | `<LEDGER> latest --format=json` (add `--source=NAME` when two audits ran close together) → the ids of `outcome.new` + `outcome.regression`, kept only if `<LEDGER> list --state=new` with the user's other flags still has them. `latest` is a snapshot and ignores `--severity` and `--effort` |
| `confirmed` | `<LEDGER> list --state=confirmed --format=json` |
| hex ids (`a1b2c3d4` or `a1b2c3d4,ff00aa11`) | `<LEDGER> show <id>` for each |
| anything else | Treat as **pasted findings** and parse as free text (below) |

Any of `--severity=CRITICAL,HIGH`, `--effort=trivial,moderate,significant` and
`--source=NAME` may accompany a selector; pass them straight through to `list`.

**More than 20 findings**: do the 20 worst (or cheapest, for a cleanup) and say how many wait. Each
one costs an Opus agent, and a diff nobody can review is not a result.

`--effort` is how you work a maintenance audit tier by tier. `--source` matters once you
have run more than one audit: without it, `new` mixes bug findings and maintenance
findings into a single batch. When the user names an audit, add the matching `--source`.

An entry recorded before the ledger persisted `effort` has none, and `--effort` excludes
it rather than guessing. If a selector returns fewer entries than expected, run
`<LEDGER> backfill` to recover the field from archived runs, then retry.

Each ledger entry carries `fingerprint`, `file`, `line`, `symbol`, `category`, `title`,
`severity` and `state`. The ledger stores a finding's *identity*, not its full prose. For
the full problem/reproduction/evidence text, read the archive of the last run in the entry's `runs`
(`.claude/audit/runs/<run>.json`, `payload`) and match on file, symbol and title. `last-run.json` holds
only the latest audit, whichever it was. If you cannot find
the prose, the agent still has file, line, symbol, category and title, which is enough to
locate and re-derive the issue — say so in the dispatch prompt rather than inventing detail.

**KIND.** Mark every finding `bug` or `cleanup`; the two have opposite proofs, and a bug judged as a
cleanup gets thrown away for saving no lines. `cleanup`: the entry's `source` is
`debug-code-maintenance` or it has `lines_saved`, or a pasted finding claims only that code can go or
shrink with the same behaviour. Everything else, and any doubt: `bug`. A missing `reproduction` says
nothing, the prose may just be lost.

**Empty result is a valid outcome.** If the selector returns nothing, say "No findings
match `<selector>`" plus the current `<LEDGER> stats`, and stop. Do not fall back to scanning.

### Pasted findings (fallback path)

If the argument is free text, split it into **discrete findings**. Handle any shape:
numbered lists, `Finding N:` headers, markdown sections from a `/audit:bugs` or
`/audit:clean` report, bullets, blocks separated by `---`, or a JSON array.

Keep each finding's full text verbatim (paths, line numbers, claimed behavior, severity).
If you genuinely cannot tell where one finding ends and the next begins, treat the whole
input as a single finding rather than guessing a bad split.

**Paste fallback**: only when the argument is empty AND the ledger has no pending entries,
ask via AskUserQuestion: "Paste the findings to validate and fix (include file paths, line
numbers, and issue descriptions where available)."

Pasted findings have no fingerprint yet. Validate them normally; Phase 6 records them as a
fresh run so their verdicts still persist.

---

## PHASE 1b: Check the checkout against the findings

**The checkout must hold the audited code.** A worktree from main lacks what was audited on a branch
or before a commit, and an agent there finds nothing. For each finding, in
the audited checkout:
`git diff --quiet <worktree base> -- <its files>`, and none of them untracked. If they differ:
- by commits of the current branch: base the worktree on that branch;
- by uncommitted edits the user asked to audit (`/audit:bugs diff`, `/audit:clean diff`) and no other
  session is active: fix those findings in that checkout, one agent at a time, and commit nothing
  there, the edits are not yours;
- otherwise hold the finding back and list it. It keeps its state.

`<ROOT>` below is the absolute path of the checkout you chose. `<BASE>` is its state before any fix:
`git rev-parse HEAD`, or with uncommitted edits in it, the commit that `git stash create` prints. That
command changes nothing in the checkout; it lets reviews and the "was it red before?" check tell the
user's edits from the fixes. It leaves out untracked files: note which exist now.

---

## PHASE 2: Group by file (conflict avoidance)

Before dispatching, build the **full** file set each finding touches:

- its `file`, plus
- every path in its `related_files`, plus
- any additional path named in the finding's prose ("Also: `x.ts:33`"), plus
- for a `bug`, the existing test file its test would go into.

This set is what the agent may edit: `<OWNED>`.

Using `file` alone is not enough and will corrupt edits. A DRY finding's identity anchors
on one path, but its fix edits every duplicate site. Two findings whose primary files
differ can still both edit the same helper, and if they land in parallel agents they
overwrite each other.

Then:
- File sets **disjoint** → each finding gets its **own parallel agent**.
- File sets **intersect at all** → one shared agent processing them **sequentially**
  (validate A, fix if confirmed, then validate B against the now-updated files).
  Intersection is transitive: if A shares a file with B and B with C, all three go to one
  agent even when A and C are disjoint.
- A finding with no determinable path still gets its own agent (it will locate the code).

State the grouping in one line before dispatching (e.g. "7 findings → 5 agents;
`a1b2c3d4`+`ff00aa11` share cache_service.ts"). If a batch collapses into one large
sequential agent, say so — the user may prefer to split the run rather than serialise
everything.

---

## PHASE 3: Dispatch validator-fixer agents (parallel)

Dispatch the assignments in parallel in a single response, at most 8 at a time (one `Agent` call per
assignment), `subagent_type: "general-purpose"`, `model: "opus"`, `effort: "medium"`, for every assignment. Never `sonnet`.

Substitute into the prompt below:
- `{{ROOT}}` → `<ROOT>`; `{{OWNED_FILES}}` → `<OWNED>` for this agent's findings
- `{{STACK}}` → `<PROFILE>.stack` (or "this codebase" if no profile)
- `{{CONSTRAINTS}}` → `<PROFILE>.constraints` + `<PROFILE>.neverFlag`, or "See CLAUDE.md."
- `{{GENERATED}}` → `<PROFILE>.generatedGlobs`, or "any file with a generated-code header"
- `{{FINDINGS}}` → the verbatim text of the findings assigned to this agent. **Prefix each
  with its ledger id and KIND** (`[a1b2c3d4] KIND: bug`), and require the agent to echo it
  back — Phase 6 needs it to write the verdict to the right entry.
- `{{SHARED_FILE_NOTE}}` → when the agent owns multiple findings on the same file: "These
  findings touch the same file(s). Process them strictly in order: fully validate-and-fix
  finding 1 before reading/validating finding 2, so each later finding sees the updated
  file." Otherwise empty.

```
You are an independent finding validator and fixer for this codebase: {{STACK}}.
You handle the finding(s) below and nothing else. {{SHARED_FILE_NOTE}}

CHECKOUT: {{ROOT}}
Read, edit and run commands only under this path (`cd` there first, absolute paths in tools). The
same file may exist in another checkout: never open or edit it there.
FILES YOU MAY EDIT: {{OWNED_FILES}}, and new test files you create. Other agents are editing other
files right now. If the fix needs a file that is not yours, change nothing for that finding and
report it under "Needs other files". Never run git stash, checkout, restore, reset or commit.

PROJECT CONSTRAINTS (a fix that violates one of these is not a fix):
{{CONSTRAINTS}}
Also read CLAUDE.md and .claude/CLAUDE.md if they exist before changing anything.

FINDING(S) TO PROCESS:
{{FINDINGS}}

Run this methodology PER FINDING. Do not touch code for any other finding or unrelated cleanup.

## Step A: Parse & locate
Extract: file paths and line numbers, function/class names, issue type, and the claimed
behavior. Read all referenced files in full. If no path is given, use Glob/Grep to locate
the code by symbol or pattern.

## Step B: Validate existence
1. Read the code at the exact referenced location.
2. Follow the call chain — trace callers and callees for full context.
3. Check for guards: validation, early returns, lifecycle checks, locks, capacity caps, or
   other protections that may already mitigate the issue.
4. Check git history (`git log -L`, `git blame`, `git log -p` on the region) — the code may
   already have been fixed.
5. Check the finding against the project's documented intentional behaviour. A finding that
   contradicts a stated design decision is a FALSE POSITIVE, however plausible it looks.

Assign exactly one status:
- CONFIRMED — the issue exists exactly as described.
- PARTIALLY VALID — it exists but with caveats (e.g. mitigated on some paths).
- ALREADY FIXED — the code changed and the issue no longer exists. Name the commit or the guard.
- NOT FOUND — the code the finding describes is not in this checkout. Say what you searched and
  what git history shows. Code that is there but that you cannot judge is UNSURE, not NOT FOUND.
- FALSE POSITIVE — you can point at what disproves it: a guard, an unreachable path, a documented
  design (path:line). "I could not reproduce it" is not a disproof: that is UNSURE.
- UNSURE — you cannot settle it with confidence (see "When in doubt" below).

## When in doubt (applies to Steps B, D and E)
You are in doubt when any of these is true:
- the evidence fits two statuses and you cannot rule one out (e.g. a guard *might*
  mitigate the issue, but only on paths you cannot fully trace);
- you cannot tell whether the behaviour is a bug or an intentional design decision;
- the fix has two plausible strategies with different trade-offs and the code does not
  say which one is right;
- the fix touches concurrency, lifecycle, persistence, auth or money, and you cannot
  convince yourself it has no collateral effect;
- you would pick "manual fix required" only because you are unsure, not because the fix
  needs a broad refactor.

Then do NOT guess and do NOT edit code for that finding. Stop working on it, report
status `UNSURE`, and fill the "Senior review" block in your report. Ask one precise
question, not "is this right?". If you own other findings, continue with them; a later
finding on the same file must not depend on an edit you held back. You will receive a
ruling from a senior reviewer and continue from it, so keep your notes concrete.
Senior review is scarce: before reporting UNSURE, spend the effort yourself (trace one
more caller, read the tests, check git history). UNSURE is for doubt that remains after that.

## Step C: Risk re-assessment (only if CONFIRMED or PARTIALLY VALID)
Severity: 🔴 HIGH (crash, data loss, security) / 🟡 MEDIUM (specific conditions, limited
impact) / 🟢 LOW (minimal, defense-in-depth). Impact type: 🔒 security · 💥 crash · 🐛
user-visible bug · 💾 leak · ⚡ race · 🔄 state · 🐌 performance. Plus the trigger condition.

## Step D: Derive the fix (only if CONFIRMED or PARTIALLY VALID)
Root cause, the correct strategy (the right fix, not a band-aid), the concrete change,
side effects, and how to verify.

## Step D2: Pin it with a test first (KIND: bug)
Follow the repo's own rule on tests for fixes if CLAUDE.md has one. Otherwise: turn the reproduction
into an automated test, run that test alone and see it fail for the reason the finding gives, then
fix, then see it pass. A test that already passes means your understanding or the finding is wrong:
back to Step B. If no host test can reproduce it (native, device-only, no test setup), say "Not
pinned: <reason>". A failure in a file another agent is editing is not yours: wait a moment, run again.

## Step E: Apply the fix — GATED
Apply ONLY when the status is CONFIRMED or PARTIALLY VALID.
- ALREADY FIXED / NOT FOUND / FALSE POSITIVE → make ZERO code changes. Report only.
- Before editing, re-read the target file so your edit matches current content exactly.
- Make the MINIMAL, targeted change that resolves the root cause. Match surrounding style,
  naming, and idioms. Do not reformat unrelated lines, do not add back-compat shims, do not
  refactor beyond the fix.
- NEVER hand-edit generated files ({{GENERATED}}). If the fix needs one, edit its source and
  note that codegen must be re-run.
- SAFETY VALVE: if you confirmed the issue but there is no clean, low-risk fix you can apply
  without a broad refactor or guesswork, do NOT guess-patch. Report "CONFIRMED — manual fix
  required" and explain precisely what should change instead.
- For PARTIALLY VALID, fix only the paths where the issue genuinely exists; do not over-reach.
  Report every site you left alone and why under "Left alone": the ledger keeps it.
- For KIND: cleanup only: check EVERY claimed site before you edit the first one.
  Count net lines, helper and imports included. If the change saves nothing net and removes
  no concept, or only moves code, the status is FALSE POSITIVE.

## Step F: Self-check
For any file you modified, re-read the changed region and confirm the edit is syntactically
coherent and complete. Run only your own pinning test. Do NOT run the project's analyzer or its
whole suite (the orchestrator does, once). List every file:line you changed and every file you created.

## Your report (return exactly this, once per finding)
### Finding: [ledger id if given] [one-line restatement]
- Status: [CONFIRMED | PARTIALLY VALID | ALREADY FIXED | NOT FOUND | FALSE POSITIVE | UNSURE]
- Evidence: files examined (path:line) and the traced code path
- Verdict: why this status, with specific code references
- Risk (if confirmed): severity + impact + trigger
- Action taken: [FIX APPLIED | NO CHANGE — not confirmed | NO CHANGE — manual fix required | NO CHANGE — awaiting senior review]
- Changes: for each modified file, `path:line` with a one-line before→after summary (or "none")
- Test: "Pinned by <file>: failed before, passes after" or "Not pinned: <reason>" (KIND: bug)
- Needs other files: path and why (or "none")
- Left alone: each claimed site you did not change, `path:line` and the reason (or "none")
- Net lines: deleted minus added (cleanups only)
- Verification: how a human should confirm the fix
- Senior review (only if UNSURE):
  - Stage: [validation | fix]
  - Question: the one decision you could not make
  - Options: each candidate status or fix strategy, with the evidence for and against
  - Leaning: which option you would pick and your confidence
  - Files to read: path:line ranges the reviewer needs
```

---

## PHASE 3a: Fixes that need a file of another agent

When every agent has returned, resume those with a "Needs other files" entry one at a time
(`SendMessage`): "The others are done. You may now also edit <files>. Re-read them, then continue from
Step D." One at a time, because their file sets now overlap.

## PHASE 3b: Escalate UNSURE findings (opus first, Fable last)

When all Phase 3 agents have returned, collect every finding reported `UNSURE`. If there
are none, skip to Phase 4.

**Step 1, triage yourself (free).** Read the agent's question and the files it names. If
the answer is plainly in the code or in CLAUDE.md / the profile (a guard it missed, a
documented design decision), resume the agent with that answer and stop there for this
finding.

**Step 2, opus second opinion.** For the rest, state the count in one line ("3 unsure →
3 opus reviews") and dispatch one reviewer per finding, all in one response,
`subagent_type: "general-purpose"`, `model: "opus"`, with the prompt below.

**Step 3, Fable, only if all of these hold:**
- the opus reviewer returned confidence **low**;
- the finding is CRITICAL or HIGH, or its fix touches concurrency, auth, persistence or
  money;
- fewer than 2 Fable calls have been made this run (Phase 5 counts too).

Otherwise the finding stays unresolved (no code change, ledger per Phase 6). If more
findings qualify than the cap allows, pick the most severe and say which ones were not
sent. Before each Fable call, say it in one line ("Fable 1/2: [id], opus unsure about X").
Send Fable the same prompt, plus the opus reviewer's reasoning, so it starts from where
opus stopped instead of re-reading everything. Ask it for a short answer: the ruling
fields below, no preamble.

Reviewer prompt (opus and Fable):

```
You are a senior reviewer for this codebase: {{STACK}}. Another agent validating a
finding got stuck and needs your ruling. Do NOT edit any file: you rule, the original
agent applies. Read only what the question needs. CHECKOUT: {{ROOT}}, read only there.

PROJECT CONSTRAINTS:
{{CONSTRAINTS}}
Read CLAUDE.md and .claude/CLAUDE.md if they exist.

FINDING:
{{FINDING}}

THE AGENT'S REPORT (evidence, options, leaning):
{{UNSURE_REPORT}}

Read the files it names, and anything else you need. Answer its question, then return:
- Ruling: the status (CONFIRMED | PARTIALLY VALID | ALREADY FIXED | NOT FOUND |
  FALSE POSITIVE), or for a fix-stage question the chosen strategy
- Reasoning: the decisive evidence, with path:line references
- Fix guidance (if the finding is real): the concrete change, what must not change,
  and the trap the agent should avoid
- Confidence: high | low. Say low if you are still unsure: an honest "unsure" is
  better than a confident guess.
```

Then hand each ruling back to the **original** agent with `SendMessage` (its context is
intact, so it does not re-read everything): "Senior review ruling for [id]: <ruling>.
Continue from Step C for this finding, including the test of Step D2, apply the ruling, and return the standard report."
Dispatch all these resumes in one response. Gates still apply: a ruling of ALREADY FIXED /
NOT FOUND / FALSE POSITIVE means zero code changes.

Resume only on a **high**-confidence ruling (from you, opus or Fable). If the last
reviewer reached was still low, do not resume the agent: the finding stays unresolved.
One review per level per finding, no second rounds.

---

## PHASE 4: Aggregate

Collect the reports (for UNSURE findings, the resumed agent's final report, or the
last low-confidence ruling). Do not re-validate or re-edit; trust the agents' per-finding
work. Note which findings went through opus or Fable review: Phase 7 marks them.

---

## PHASE 4b: Independent review of the diff

The agent that validated a finding also fixed it, and tests miss what they do not cover. So
someone else reads the result. Dispatch reviewers in one message (`opus`, `effort: "medium"`),
one per group of up to 6 fixes in neighbouring files, for every fix that is not a plain
deletion of unreferenced code. Skip this phase when all of them are, unless the profile has no
`verify.test`: with no tests this review is the only proof, so every fix gets one. A new file is not in
`git diff`: list the ones the reports name.

```
Read-only review for this codebase: {{STACK}}. Another agent applied the fixes below. You get
the findings and the diff, not its reasoning. PROJECT CONSTRAINTS: {{CONSTRAINTS}}
FINDINGS: {{FINDINGS}}
DIFF: run `git -C <ROOT> diff <BASE> -- <files>`. New files, not in the diff: <list>. Read the
changed and new files in full. Edit nothing.
For KIND: bug: is the root cause gone on every path, what else changed, and does the new test fail
without the fix?
For KIND: cleanup: behaviour must be identical. Compare old and new branch by branch: awaits and
their order, null and error cases, dispose and mounted checks, logs a test asserts, defaults,
platform guards, public API used by native code or tests.
Per finding: {id, verdict: ok | behaviour-change | incomplete | overreach, file:line, what
input or state shows it}. An empty list of problems is a valid answer.
```

Send each problem back to the agent that made the fix (`SendMessage`), once. If it still
disagrees, have it **undo its own fix**: edit its own hunks back, delete only files it created, then
`git diff <BASE>` on its files shows none of its changes. Never `git checkout`, `restore` or `stash`: the
same file can hold another finding's fix or the user's work. The finding becomes `confirmed`, with both
views in the note.

---

## PHASE 5: Global verification

If any agent applied at least one fix, run the project's static check:

```bash
<PROFILE>.verify.analyze
```

Then the tests, whatever was fixed: an analyzer cannot see a behaviour change, and a bug fix can
break something else as easily as a cleanup.

```bash
<PROFILE>.verify.test
```

- Any cleanup among the fixes: the whole suite. Its entire claim is that behaviour did not change.
- Bug fixes only: the pinning tests, and the tests of the code that changed and of its callers. The
  whole suite when it takes a few minutes, or when the repo asks for it.
- The repo's or the user's rules on running tests (concurrency, one heavy job at a time) win.
- No tests in the repo: the type check and the build instead, and say so. Toolchain missing: say that
  behaviour was **not** verified and that the suite must run before a commit.

**When something is red**, find out whose it is before you blame a fix: run just the failing tests or
the failing check on `<BASE>`, in a temporary worktree (`git worktree add --detach <path> <BASE>`,
removed after). Red there too: it was red before, report it and
go on. Otherwise tie it to a fix, send it back to that agent once (`SendMessage`), and check again.
Still red: that agent undoes its own fix as in Phase 4b, the finding becomes `confirmed` with the
failure in the note, and you run the check again. Never leave the tree red without saying so, and
never weaken a test to get it green.

**In doubt here too?** If a failure cannot be clearly tied to one fix, or you are unsure
whether a fix is wrong or the test encoded the old buggy behaviour, dispatch one `opus`
agent with the failing output, the list of applied fixes (`path:line`, before→after) and
that exact question. It must not edit files. Only if opus answers with low confidence and
the Fable cap (2 per run) is not used up, ask `fable` the same question plus opus's
reasoning. Act on the answer (name the culprit fix, or say the test needs updating), and
report the ruling verbatim.

---

## PHASE 6: Write verdicts back to the ledger

This is what makes the next run cheaper. Map each agent's status to a ledger state:

| Agent status | Ledger state | Why |
|---|---|---|
| CONFIRMED + fix applied and verified, not on main yet | `fixed-pending` | Promoted by `land` once the change is on main. |
| CONFIRMED + fix applied and on main | `fixed --commit=<sha>` | A later reappearance is a genuine regression. The tool refuses a commit that is not on main. |
| PARTIALLY VALID + fix applied | as above, plus `--partial="<sites left alone, and why>"` | Seen again, it is shown with that reason, not as a regression. If the rest should still be fixed, use `confirmed` instead. |
| Fix undone (review or verification failed) | `confirmed` | Still real, still there. The note says what broke. |
| Fix applied, verification could not run | `fixed-pending` | Start the note with "NOT VERIFIED:". |
| CONFIRMED — manual fix required | `confirmed` | Stays open, but is no longer "new" next run. |
| ALREADY FIXED | `fixed` (`fixed-pending` if only on a branch) | Needs the commit or the guard that fixed it. Add `--commit=<sha>` when you know it. |
| FALSE POSITIVE | `dismissed` | Never surfaces again. |
| NOT FOUND | `new`, note "not found in <checkout> at <sha>" | Not finding the code is no proof there is no bug. If history shows main removed it: `fixed --commit=<sha>`. |
| UNSURE, last reviewer still low, finding looks real | `confirmed` | Open, needs a human decision. |
| UNSURE, last reviewer still low, existence undecided | `new` | Resurfaces next run; the note records the open question. |

A finding resolved via review maps by its final status like any other. Prefix its note
with `[opus]` or `[fable]` so a future reader knows a senior review decided it.

For each finding with a ledger id:

```bash
<LEDGER> set <id> --state=<state> --note="<agent's one-line verdict reason>" \
  [--commit=<sha>] [--branch=<name>] [--worktree=<path>] [--partial="<left alone, why>"]
```

The `--note` is not decoration: it is what a future scan is told about why this was
rejected, and what you will read in six months when you wonder why a finding stopped
appearing. Use the agent's actual reasoning, not "false positive".

**Findings validated from a paste** (no ledger id) get recorded as a run so their verdicts
persist. Write a JSON array of the validated findings — each with `file`, `line`, `symbol`,
`category`, `title`, `severity`, and `code_path` if the original had one — to
`.claude/audit/validated-run.json`, then:

```bash
<LEDGER> record .claude/audit/validated-run.json --source=debug-code-fix --scope=paste
```

then apply the state mapping above to the returned fingerprints.

**Auto-dismissal is deliberate but reversible.** A `dismissed` verdict means one agent's
judgement permanently hides that finding. That is the right trade (the alternative is
re-reviewing it forever), but it must be visible: list every state transition you wrote in
Phase 7, so the user can overrule any of them.

---

## PHASE 6b: Land it

A fix nobody merges is not a fix. When Phase 5 is green:

1. Follow the repo's and the user's rules on commits. If they allow a commit, commit the fixes
   on their branch and run `set` again with `--commit=<sha>` (it keeps the branch, worktree and
   partial note; `--partial=""` clears that note once nothing is left alone). If they do not, leave the changes
   and say exactly where they are.
2. If the user's rules allow merging this kind of change, bring the branch up to date with
   main, run analyze and the tests on the result, merge, then `<LEDGER> land`. After a rebase
   with conflicts, or a squash merge, the commit changed: `set` the new sha first, or the entry
   waits forever.
3. If main cannot take it now (another session has those files uncommitted), stop there. Never
   stash, commit or overwrite someone else's work to get your merge through.

End the report with one line: landed (sha), or **NOT on main**: branch, path, what it waits for.

---

## PHASE 7: Consolidated output

### Per-finding results
Status, action taken, and changed files (verbatim from the agent reports).

### Summary table

| ID | Finding | Status | Action | Severity | Files Changed | Ledger |
|----|---------|--------|--------|----------|---------------|--------|
| a1b2c3d4 | … | 🔴 CONFIRMED | ✅ Fixed | 🔴 HIGH | `path:line` | → `fixed-pending` |
| ff00aa11 | … | ✅ FALSE POSITIVE | ⚪ No change | ⚪ N/A | — | → `dismissed` |

Status: 🔴 CONFIRMED · 🟡 PARTIALLY VALID · 🟢 ALREADY FIXED · ✅ FALSE POSITIVE · ⚪ NOT FOUND · ❓ UNSURE.
Append `(opus)` or `(fable)` to the status of any finding decided by that review.
Action: ✅ Fixed · 🛠 Manual fix required · ⚪ No change.
Ledger: the state written in Phase 6. **Every row must have one.**

### Totals
- Findings processed: N
- Fixed automatically: N, of which partial: N (list what was left alone)
- On main: N · pending: N (branch or worktree)
- Diff review: N ok, N sent back, N reverted
- Confirmed but needs manual fix: N
- Not actionable (already fixed / false positive): N · not found, still open: N · held back: N (why)
- Pinned by a test: N · not pinned: N (reasons)
- Unsure findings: N (settled by you N, by opus N, by Fable N, still unsure N)
- Fable calls used: N / 2
- Analyze (`<cmd>`): clean / N new issues / not run
- Tests (`<cmd>`, whole suite or which part): passed / N failures, of which red before: N / **not run — behaviour unverified**
- Ledger updated: N → `fixed`, N → `fixed-pending`, N → `confirmed`, N → `new`, N → `dismissed`

### Overrule
```
Any verdict above can be reversed:
  <LEDGER> set <id> --state=new
```

Begin with Phase 0a.
